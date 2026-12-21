// ============================================================
// TESOCO Website (Firestore) two-way order sync helper.
//
// Reuses `firebase-admin` (already installed for push notifications)
// with a dedicated named Firebase app so it never conflicts with
// the default FCM app. Completely opt-in: when
// `TESOCO_WEBSITE_FIREBASE_SA` is unset, all sync calls safely
// no-op and return `{ synced: false, skipped: true }`.
//
// Env vars on TESOCO WaCRM (Firebase App Hosting):
//   - TESOCO_WEBSITE_FIREBASE_SA   (Secret: service account JSON
//     for project `tesoco-website-46e56`)
//   - TESOCO_WEBSITE_FIRESTORE_DB  (optional, defaults to
//     `ai-studio-freshcartdeliver-5842f8e5-16fc-4e5b-818b-a7e7fd1aa215`)
// ============================================================

import { initializeApp, getApps, getApp, cert, type App } from 'firebase-admin/app';
import { getFirestore, FieldValue, Timestamp } from 'firebase-admin/firestore';
import type { OrderItemSnapshot, OrderSource, OrderStatus } from '@/types';

const WEBSITE_APP_NAME = 'tesoco-website-sync';
const DEFAULT_WEBSITE_FIRESTORE_DB =
  'ai-studio-freshcartdeliver-5842f8e5-16fc-4e5b-818b-a7e7fd1aa215';

// Koyambedu Market Hub coordinates (matches Tesoco-Website defaults).
const KOYAMBEDU_LAT = 13.0694;
const KOYAMBEDU_LNG = 80.1948;

export type WebsiteOrderStatus =
  | 'confirmed'
  | 'picked'
  | 'out_for_delivery'
  | 'delivered'
  | 'cancelled';

export function mapWacrmStatusToWebsite(status: OrderStatus): WebsiteOrderStatus {
  switch (status) {
    case 'received':
    case 'confirmed':
      return 'confirmed';
    case 'dispatched':
      return 'out_for_delivery';
    case 'delivered':
      return 'delivered';
    case 'cancelled':
      return 'cancelled';
  }
}

export function mapWebsiteStatusToWacrm(status: string): OrderStatus {
  switch (status) {
    case 'confirmed':
    case 'picked':
      return 'confirmed';
    case 'out_for_delivery':
      return 'dispatched';
    case 'delivered':
      return 'delivered';
    case 'cancelled':
      return 'cancelled';
    default:
      return 'received';
  }
}

export function buildWaOrderNumber(seed: string): string {
  const cleaned = seed.replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
  const suffix = (cleaned.slice(-6) || String(Date.now()).slice(-6)).padStart(6, '0');
  return `WA-${suffix}`.slice(0, 32);
}

export function buildWebsiteCustomerId(phone: string | null | undefined, fallbackId: string): string {
  const digits = (phone || '').replace(/\D/g, '');
  if (digits.length >= 7) {
    return `wa_${digits}`.slice(0, 128);
  }
  const safeFallback = fallbackId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 120);
  return `wa_${safeFallback || 'customer'}`;
}

export function sanitizeWebsiteOrderDocId(wacrmOrderId: string): string {
  const safe = wacrmOrderId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 120);
  return `wa_${safe}`;
}

function getWebsiteFirestore() {
  const raw = (process.env.TESOCO_WEBSITE_FIREBASE_SA || '').trim();
  if (!raw) return null;

  let app: App;
  const existing = getApps().find((a) => a.name === WEBSITE_APP_NAME);
  if (existing) {
    app = getApp(WEBSITE_APP_NAME);
  } else {
    const serviceAccount = JSON.parse(raw);
    app = initializeApp({ credential: cert(serviceAccount) }, WEBSITE_APP_NAME);
  }

  const dbId =
    (process.env.TESOCO_WEBSITE_FIRESTORE_DB || '').trim() ||
    DEFAULT_WEBSITE_FIRESTORE_DB;
  return getFirestore(app, dbId);
}

export interface WebsiteSyncResult {
  synced: boolean;
  skipped?: boolean;
  firestoreDocId?: string;
  orderNumber?: string;
  error?: string;
}

export interface BuildWebsiteOrderInput {
  wacrmOrderId: string;
  orderNumber?: string | null;
  orderSource?: OrderSource;
  customerName?: string | null;
  customerPhone?: string | null;
  customerNote?: string | null;
  totalAmount: number;
  status: OrderStatus;
  items: OrderItemSnapshot[];
  createdAtIso?: string | null;
}

/**
 * Pure builder matching Tesoco-Website's `isValidOrder` Firestore rules
 * so admins can update status from the Website Admin Console without
 * hitting `permission-denied`.
 */
export function buildWebsiteOrderDocument(input: BuildWebsiteOrderInput) {
  const orderNumber =
    input.orderNumber && /^[A-Z0-9-]+$/.test(input.orderNumber)
      ? input.orderNumber.slice(0, 32)
      : buildWaOrderNumber(input.wacrmOrderId);

  const safePhoneRaw = (input.customerPhone || '').trim();
  const safePhone =
    safePhoneRaw.length >= 7 ? safePhoneRaw.slice(0, 24) : '+910000000000';

  const safeName = ((input.customerName || '').trim() || 'WhatsApp Customer').slice(
    0,
    100
  );

  const note = (input.customerNote || '').trim().slice(0, 500);
  const deliveryAddress = (
    note && note.length >= 5 ? note : 'Pending confirmation via WhatsApp'
  ).slice(0, 300);

  const items: Array<{
    productId: string;
    name: string;
    unit: string;
    priceInr: number;
    qty: number;
    imageUrl?: string;
  }> = (input.items || []).slice(0, 30).map((item) => ({
    productId: (item.product_retailer_id || 'wa-item').slice(0, 128),
    name: (item.name || item.product_retailer_id || 'WhatsApp Catalog Item').slice(
      0,
      160
    ),
    unit: '1 unit',
    priceInr: Number.isFinite(Number(item.item_price))
      ? Math.max(0, Number(item.item_price))
      : 0,
    qty: Math.max(1, Math.round(Number(item.quantity) || 1)),
    ...(item.image_url ? { imageUrl: item.image_url.slice(0, 300) } : {}),
  }));

  if (items.length === 0) {
    items.push({
      productId: 'wa-order',
      name: 'WhatsApp Catalog Order',
      unit: '1 order',
      priceInr: Math.max(1, Number(input.totalAmount) || 1),
      qty: 1,
    });
  }

  const computedTotal = Number.isFinite(Number(input.totalAmount))
    ? Math.max(1, Math.min(505000, Number(input.totalAmount)))
    : Math.max(
        1,
        items.reduce((sum, i) => sum + i.priceInr * i.qty, 0)
      );

  return {
    orderNumber,
    orderSource: input.orderSource ?? ('whatsapp_api' as const),
    wacrmOrderId: input.wacrmOrderId.slice(0, 128),
    ...(note ? { customerNote: note } : {}),
    customerId: buildWebsiteCustomerId(input.customerPhone, input.wacrmOrderId),
    customerName: safeName,
    customerPhone: safePhone,
    deliveryAddress,
    deliveryLandmark: '',
    deliveryLat: KOYAMBEDU_LAT,
    deliveryLng: KOYAMBEDU_LNG,
    deliverySlot: 'WhatsApp Order',
    items,
    subtotalInr: Math.min(500000, computedTotal),
    deliveryFeeInr: 0,
    totalInr: computedTotal,
    paymentMethod: 'COD' as const,
    paymentStatus: 'pending_cod' as const,
    paymentRef: '',
    status: mapWacrmStatusToWebsite(input.status),
    driverId: '',
    driverName: 'Assigning Koyambedu Rider',
    driverPhone: '',
    driverLat: KOYAMBEDU_LAT,
    driverLng: KOYAMBEDU_LNG,
    etaMinutes: 0,
    distanceKm: 0,
  };
}

/**
 * Create/update a WhatsApp API order inside Tesoco-Website's Firestore.
 * Best-effort: never throws so inbound webhook processing stays safe.
 */
export async function syncWhatsAppOrderToWebsite(
  input: BuildWebsiteOrderInput
): Promise<WebsiteSyncResult> {
  try {
    const db = getWebsiteFirestore();
    if (!db) {
      return { synced: false, skipped: true };
    }

    const docId = sanitizeWebsiteOrderDocId(input.wacrmOrderId);
    const orderDoc = buildWebsiteOrderDocument(input);
    const ref = db.collection('orders').doc(docId);

    const existing = await ref.get();
    if (existing.exists) {
      await ref.update({
        status: orderDoc.status,
        totalInr: orderDoc.totalInr,
        subtotalInr: orderDoc.subtotalInr,
        items: orderDoc.items,
        ...(orderDoc.customerNote ? { customerNote: orderDoc.customerNote } : {}),
        updatedAt: FieldValue.serverTimestamp(),
      });
    } else {
      const parsedCreated = input.createdAtIso ? new Date(input.createdAtIso) : null;
      const createdAtValue =
        parsedCreated && Number.isFinite(parsedCreated.getTime())
          ? Timestamp.fromDate(parsedCreated)
          : FieldValue.serverTimestamp();
      await ref.set({
        ...orderDoc,
        createdAt: createdAtValue,
        updatedAt: FieldValue.serverTimestamp(),
      });
    }

    return {
      synced: true,
      firestoreDocId: docId,
      orderNumber: orderDoc.orderNumber,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Firestore sync failed';
    console.error('[tesoco-website-sync] order sync failed:', message);
    return { synced: false, error: message.slice(0, 300) };
  }
}

/**
 * Push a status update from WaCRM `/orders` back into Tesoco-Website Firestore.
 * Best-effort: never throws.
 */
export async function syncOrderStatusToWebsite(params: {
  externalOrderId?: string | null;
  wacrmOrderId: string;
  orderSource?: OrderSource | null;
  status: OrderStatus;
}): Promise<WebsiteSyncResult> {
  try {
    const db = getWebsiteFirestore();
    if (!db) {
      return { synced: false, skipped: true };
    }

    const docId =
      params.externalOrderId && /^[a-zA-Z0-9_-]{1,128}$/.test(params.externalOrderId)
        ? params.externalOrderId
        : params.orderSource === 'whatsapp_api'
          ? sanitizeWebsiteOrderDocId(params.wacrmOrderId)
          : null;

    if (!docId) {
      return { synced: false, skipped: true };
    }

    const ref = db.collection('orders').doc(docId);
    const snap = await ref.get();
    if (!snap.exists) {
      return { synced: false, skipped: true };
    }

    await ref.update({
      status: mapWacrmStatusToWebsite(params.status),
      updatedAt: FieldValue.serverTimestamp(),
    });

    return { synced: true, firestoreDocId: docId };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Firestore status sync failed';
    console.error('[tesoco-website-sync] status sync failed:', message);
    return { synced: false, error: message.slice(0, 300) };
  }
}

export interface WebsiteOrderRecord {
  id: string;
  orderNumber: string;
  orderSource: OrderSource;
  wacrmOrderId: string | null;
  customerNote: string | null;
  customerName: string;
  customerPhone: string;
  deliveryAddress: string;
  deliverySlot: string;
  paymentMethod: string;
  paymentStatus: string;
  status: string;
  totalInr: number;
  createdAtIso: string;
  items: Array<{
    productId: string;
    name: string;
    unit: string | null;
    priceInr: number;
    qty: number;
    imageUrl: string | null;
  }>;
}

function toIsoString(val: unknown): string {
  if (val && typeof val === 'object') {
    if ('toDate' in val && typeof (val as { toDate?: unknown }).toDate === 'function') {
      return (val as { toDate: () => Date }).toDate().toISOString();
    }
    if ('seconds' in val && typeof (val as { seconds?: unknown }).seconds === 'number') {
      return new Date((val as { seconds: number }).seconds * 1000).toISOString();
    }
  }
  if (typeof val === 'string') {
    const parsed = new Date(val);
    if (Number.isFinite(parsed.getTime())) return parsed.toISOString();
  }
  return new Date().toISOString();
}

/**
 * Fetch orders from Tesoco-Website Firestore for manual two-way backfill.
 */
export async function fetchWebsiteOrdersFromFirestore(maxLimit = 200): Promise<{
  configured: boolean;
  orders: WebsiteOrderRecord[];
  error?: string;
}> {
  try {
    const db = getWebsiteFirestore();
    if (!db) {
      return { configured: false, orders: [] };
    }

    const snap = await db.collection('orders').limit(maxLimit).get();
    const orders: WebsiteOrderRecord[] = snap.docs.map((doc) => {
      const data = doc.data() as Record<string, unknown>;
      const rawItems = Array.isArray(data.items) ? data.items : [];
      const items = rawItems
        .slice(0, 30)
        .filter((i): i is Record<string, unknown> => Boolean(i && typeof i === 'object'))
        .map((i) => ({
          productId: String(i.productId || 'item').slice(0, 100),
          name: String(i.name || 'Item').slice(0, 160),
          unit: typeof i.unit === 'string' ? i.unit.slice(0, 40) : null,
          priceInr: Number.isFinite(Number(i.priceInr)) ? Number(i.priceInr) : 0,
          qty: Math.max(1, Math.round(Number(i.qty) || 1)),
          imageUrl: typeof i.imageUrl === 'string' ? i.imageUrl.slice(0, 300) : null,
        }));

      return {
        id: doc.id,
        orderNumber: String(data.orderNumber || doc.id).slice(0, 32),
        orderSource:
          data.orderSource === 'whatsapp_api' ? 'whatsapp_api' : 'website',
        wacrmOrderId:
          typeof data.wacrmOrderId === 'string' ? data.wacrmOrderId.slice(0, 128) : null,
        customerNote:
          typeof data.customerNote === 'string' ? data.customerNote.slice(0, 500) : null,
        customerName: String(data.customerName || 'Customer').slice(0, 100),
        customerPhone: String(data.customerPhone || '').slice(0, 32),
        deliveryAddress: String(data.deliveryAddress || '').slice(0, 300),
        deliverySlot: String(data.deliverySlot || '').slice(0, 60),
        paymentMethod: String(data.paymentMethod || '').slice(0, 24),
        paymentStatus: String(data.paymentStatus || '').slice(0, 24),
        status: String(data.status || 'confirmed'),
        totalInr: Number.isFinite(Number(data.totalInr)) ? Number(data.totalInr) : 0,
        createdAtIso: toIsoString(data.createdAt),
        items,
      };
    });

    return { configured: true, orders };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Failed to read Firestore orders';
    console.error('[tesoco-website-sync] fetch orders failed:', message);
    return { configured: true, orders: [], error: message.slice(0, 300) };
  }
}
