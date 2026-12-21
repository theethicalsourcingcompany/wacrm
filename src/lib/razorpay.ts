// ============================================================
// TESOCO Razorpay Payment Link + UPI QR + Delivery Fee helper.
//
// Zero external dependencies (uses built-in `fetch` and `node:crypto`).
// Distance fee slabs match `Tesoco-Website/src/data/seedCatalog.ts`
// verbatim so WhatsApp and Website totals always agree to the rupee.
//
// Env vars on TESOCO WaCRM (Firebase App Hosting secrets):
//   - RAZORPAY_KEY_ID
//   - RAZORPAY_KEY_SECRET
//   - RAZORPAY_WEBHOOK_SECRET
// ============================================================

import crypto from 'node:crypto';

export const KOYAMBEDU_HUB = {
  lat: 13.0694,
  lng: 80.1948,
};

export const MIN_ORDER_SUBTOTAL_INR = 700;
export const MAX_DELIVERY_DISTANCE_KM = 25;

export const DELIVERY_FEE_SLABS: ReadonlyArray<{
  maxKm: number;
  label: string;
  feeInr: number;
}> = [
  { maxKm: 5, label: '1–5 km', feeInr: 60 },
  { maxKm: 7, label: '5–7 km', feeInr: 70 },
  { maxKm: 9, label: '7–9 km', feeInr: 95 },
  { maxKm: 11, label: '9–11 km', feeInr: 110 },
  { maxKm: 13, label: '11–13 km', feeInr: 125 },
  { maxKm: 15, label: '13–15 km', feeInr: 150 },
  { maxKm: 17, label: '15–17 km', feeInr: 170 },
  { maxKm: 19, label: '17–19 km', feeInr: 190 },
  { maxKm: 21, label: '19–21 km', feeInr: 210 },
  { maxKm: 23, label: '21–23 km', feeInr: 230 },
  { maxKm: 25, label: '23–25 km', feeInr: 250 },
];

export interface DeliveryFeeCalculation {
  distanceKm: number;
  feeInr: number | null;
  slabLabel: string;
  deliverable: boolean;
}

export function estimateRoadDistanceKm(
  fromLat: number,
  fromLng: number,
  toLat: number,
  toLng: number
): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const earthRadiusKm = 6371;
  const dLat = toRad(toLat - fromLat);
  const dLng = toRad(toLng - fromLng);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(fromLat)) *
      Math.cos(toRad(toLat)) *
      Math.sin(dLng / 2) *
      Math.sin(dLng / 2);
  const straightKm =
    earthRadiusKm * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  // Matches Tesoco-Website Chennai urban road factor (1.25x)
  return Math.round(straightKm * 1.25 * 10) / 10;
}

export function calculateDeliveryFeeByDistance(
  distanceKm: number
): DeliveryFeeCalculation {
  const safeKm = Math.max(0, Math.round(distanceKm * 10) / 10);
  for (const slab of DELIVERY_FEE_SLABS) {
    if (safeKm <= slab.maxKm) {
      return {
        distanceKm: safeKm,
        feeInr: slab.feeInr,
        slabLabel: slab.label,
        deliverable: true,
      };
    }
  }
  return {
    distanceKm: safeKm,
    feeInr: null,
    slabLabel: `>${MAX_DELIVERY_DISTANCE_KM} km`,
    deliverable: false,
  };
}

export interface ParsedOrderDetails {
  name?: string;
  phone?: string;
  address?: string;
  landmark?: string;
  deliverySlot?: string;
  paymentMethod?: 'RAZORPAY' | 'UPI' | 'CARD' | 'COD';
}

function normalizeSlot(raw: string): string {
  const lower = raw.toLowerCase();
  if (lower.includes('morning')) return 'Morning (7:00 AM - 10:00 AM)';
  if (lower.includes('midday') || lower.includes('afternoon')) {
    return 'Midday (11:00 AM - 2:00 PM)';
  }
  if (lower.includes('evening')) return 'Evening (4:00 PM - 7:00 PM)';
  return raw.trim().slice(0, 40);
}

function normalizePaymentMethod(
  raw: string
): 'RAZORPAY' | 'UPI' | 'CARD' | 'COD' | undefined {
  const lower = raw.toLowerCase();
  if (lower.includes('cod') || lower.includes('cash')) return 'COD';
  if (lower.includes('card')) return 'CARD';
  if (lower.includes('upi')) return 'UPI';
  if (lower.includes('razorpay') || lower.includes('online')) return 'RAZORPAY';
  return undefined;
}

/**
 * Parse the structured confirmation block produced by TESOCO's AI Agent:
 *   Order Details Received:
 *   Name: ...
 *   Phone: ...
 *   Address: ...
 *   Landmark: ...
 *   Delivery Slot: ...
 *   Payment: ...
 */
export function parseOrderDetailsSummary(text: string): ParsedOrderDetails | null {
  if (!text || !/order\s+details\s+received/i.test(text)) {
    return null;
  }

  const pick = (label: string): string | undefined => {
    const re = new RegExp(`^\\s*(?:[-*]\\s*)?${label}\\s*:\\s*(.+)$`, 'im');
    const match = text.match(re);
    if (!match) return undefined;
    const val = match[1].trim().replace(/^<|>$/g, '');
    if (!val || /^(n\/?a|none|pending|-|\.+)$/i.test(val)) return undefined;
    return val;
  };

  const name = pick('Name')?.slice(0, 100);
  const phone = pick('Phone')?.slice(0, 24);
  const address = pick('Address')?.slice(0, 300);
  const landmark = pick('Landmark')?.slice(0, 150);
  const rawSlot = pick('Delivery\\s+Slot');
  const rawPayment = pick('Payment(?:\\s+Method)?');

  const parsed: ParsedOrderDetails = {
    ...(name ? { name } : {}),
    ...(phone ? { phone } : {}),
    ...(address ? { address } : {}),
    ...(landmark ? { landmark } : {}),
    ...(rawSlot ? { deliverySlot: normalizeSlot(rawSlot) } : {}),
    ...(rawPayment ? { paymentMethod: normalizePaymentMethod(rawPayment) } : {}),
  };

  return Object.keys(parsed).length > 0 ? parsed : null;
}

export function getRazorpayCredentials(): {
  keyId: string;
  keySecret: string;
} | null {
  const keyId = (process.env.RAZORPAY_KEY_ID || '').trim();
  const keySecret = (process.env.RAZORPAY_KEY_SECRET || '').trim();
  if (!keyId || !keySecret) return null;
  return { keyId, keySecret };
}

function authHeader(keyId: string, keySecret: string): string {
  return `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString('base64')}`;
}

export interface RazorpayPaymentLinkResult {
  ok: boolean;
  id?: string;
  shortUrl?: string;
  error?: string;
}

export async function createRazorpayPaymentLink(params: {
  orderId: string;
  orderNumber: string;
  amountInr: number;
  customerName?: string | null;
  customerPhone?: string | null;
  description?: string;
}): Promise<RazorpayPaymentLinkResult> {
  const creds = getRazorpayCredentials();
  if (!creds) {
    return { ok: false, error: 'Razorpay credentials are not configured.' };
  }

  const amountPaise = Math.round(Number(params.amountInr) * 100);
  if (!Number.isFinite(amountPaise) || amountPaise < 100) {
    return { ok: false, error: 'Order amount must be at least ₹1.' };
  }

  const digits = (params.customerPhone || '').replace(/\D/g, '');
  const contact = digits.length >= 10 ? `+${digits}` : undefined;

  const expireBy = Math.floor(Date.now() / 1000) + 2 * 60 * 60; // 2 hours
  const referenceId = `${params.orderNumber}-${Date.now().toString(36)}`.slice(0, 40);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    const resp = await fetch('https://api.razorpay.com/v1/payment_links', {
      method: 'POST',
      headers: {
        Authorization: authHeader(creds.keyId, creds.keySecret),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        amount: amountPaise,
        currency: 'INR',
        accept_partial: false,
        expire_by: expireBy,
        reference_id: referenceId,
        description: (params.description || `TESOCO Order ${params.orderNumber}`).slice(
          0,
          255
        ),
        customer: {
          name: (params.customerName || 'TESOCO Customer').slice(0, 100),
          ...(contact ? { contact } : {}),
        },
        notify: { sms: false, email: false },
        reminder_enable: false,
        notes: {
          wacrm_order_id: params.orderId,
          order_number: params.orderNumber,
          source: 'whatsapp_api',
        },
      }),
      signal: controller.signal,
    });

    const data = (await resp.json().catch(() => ({}))) as {
      id?: string;
      short_url?: string;
      error?: { description?: string };
    };

    if (!resp.ok || !data.id || !data.short_url) {
      return {
        ok: false,
        error:
          data.error?.description || `Razorpay payment link failed (HTTP ${resp.status})`,
      };
    }

    return { ok: true, id: data.id, shortUrl: data.short_url };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Razorpay request failed',
    };
  } finally {
    clearTimeout(timer);
  }
}

export interface RazorpayQrResult {
  ok: boolean;
  id?: string;
  imageUrl?: string;
  error?: string;
}

export async function createRazorpayUpiQr(params: {
  orderId: string;
  orderNumber: string;
  amountInr: number;
  customerName?: string | null;
  description?: string;
}): Promise<RazorpayQrResult> {
  const creds = getRazorpayCredentials();
  if (!creds) {
    return { ok: false, error: 'Razorpay credentials are not configured.' };
  }

  const amountPaise = Math.round(Number(params.amountInr) * 100);
  if (!Number.isFinite(amountPaise) || amountPaise < 100) {
    return { ok: false, error: 'Order amount must be at least ₹1.' };
  }

  const closeBy = Math.floor(Date.now() / 1000) + 2 * 60 * 60; // 2 hours

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    const resp = await fetch('https://api.razorpay.com/v1/payments/qr_codes', {
      method: 'POST',
      headers: {
        Authorization: authHeader(creds.keyId, creds.keySecret),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        type: 'upi_qr',
        name: `TESOCO ${params.orderNumber}`.slice(0, 60),
        usage: 'single_use',
        fixed_amount: true,
        payment_amount: amountPaise,
        description: (params.description || `TESOCO Order ${params.orderNumber}`).slice(
          0,
          255
        ),
        close_by: closeBy,
        notes: {
          wacrm_order_id: params.orderId,
          order_number: params.orderNumber,
          customer_name: (params.customerName || 'Customer').slice(0, 80),
          source: 'whatsapp_api',
        },
      }),
      signal: controller.signal,
    });

    const data = (await resp.json().catch(() => ({}))) as {
      id?: string;
      image_url?: string;
      error?: { description?: string };
    };

    if (!resp.ok || !data.id || !data.image_url) {
      return {
        ok: false,
        error: data.error?.description || `Razorpay QR failed (HTTP ${resp.status})`,
      };
    }

    return { ok: true, id: data.id, imageUrl: data.image_url };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Razorpay QR request failed',
    };
  } finally {
    clearTimeout(timer);
  }
}

export function verifyRazorpayWebhookSignature(
  rawBody: string,
  signatureHeader: string | null,
  secret: string
): boolean {
  if (!signatureHeader || !secret) return false;
  const expected = crypto
    .createHmac('sha256', secret)
    .update(rawBody, 'utf8')
    .digest('hex');

  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(signatureHeader.trim(), 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}
