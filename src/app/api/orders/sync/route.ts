import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { supabaseAdmin } from '@/lib/automations/admin-client';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { resolveConversationByPhone } from '@/lib/whatsapp/resolve-conversation';
import {
  buildWaOrderNumber,
  fetchWebsiteOrdersFromFirestore,
  mapWebsiteStatusToWacrm,
  syncWhatsAppOrderToWebsite,
} from '@/lib/tesoco-website-sync';
import type { OrderItemSnapshot, OrderStatus } from '@/types';

/**
 * Manual two-way backfill between WaCRM `orders` and TESOCO Website Firestore.
 * Safe & idempotent: NEVER sends any WhatsApp messages to customers.
 */
export async function POST() {
  try {
    const { accountId, userId } = await requireRole('agent');

    const limit = checkRateLimit(`orders-sync:${userId}`, RATE_LIMITS.whatsappAdmin);
    if (!limit.success) {
      return rateLimitResponse(limit);
    }

    const db = supabaseAdmin();
    const errors: string[] = [];
    let pushedToWebsite = 0;
    let pulledFromWebsite = 0;

    // 1. WaCRM -> Website: push unsynced WhatsApp API orders to Firestore.
    const { data: unsyncedWaOrders, error: waFetchErr } = await db
      .from('orders')
      .select(
        'id, whatsapp_message_id, order_number, external_order_id, customer_name, customer_phone, customer_note, total_amount, status, items, created_at, website_synced_at, contact:contacts(name, phone)'
      )
      .eq('account_id', accountId)
      .eq('order_source', 'whatsapp_api')
      .or('external_order_id.is.null,website_synced_at.is.null')
      .order('created_at', { ascending: false })
      .limit(100);

    if (waFetchErr) {
      errors.push(`Read WaCRM orders failed: ${waFetchErr.message}`);
    } else {
      for (const row of unsyncedWaOrders ?? []) {
        const contact = Array.isArray(row.contact) ? row.contact[0] : row.contact;
        const customerName = (row.customer_name || contact?.name || null) as string | null;
        const customerPhone = (row.customer_phone || contact?.phone || null) as string | null;
        const orderNumber =
          (row.order_number as string | null) ||
          buildWaOrderNumber(String(row.whatsapp_message_id || row.id));

        const res = await syncWhatsAppOrderToWebsite({
          wacrmOrderId: String(row.id),
          orderNumber,
          orderSource: 'whatsapp_api',
          customerName,
          customerPhone,
          customerNote: (row.customer_note as string | null) ?? null,
          totalAmount: Number(row.total_amount) || 0,
          status: (row.status as OrderStatus) || 'received',
          items: Array.isArray(row.items) ? (row.items as OrderItemSnapshot[]) : [],
          createdAtIso: (row.created_at as string | null) ?? null,
        });

        if (res.skipped) {
          return NextResponse.json(
            { error: 'TESOCO_WEBSITE_FIREBASE_SA is not configured on this server.' },
            { status: 503 }
          );
        }

        if (res.synced) {
          pushedToWebsite += 1;
          await db
            .from('orders')
            .update({
              order_number: orderNumber,
              external_order_id: res.firestoreDocId ?? null,
              customer_name: customerName,
              customer_phone: customerPhone,
              website_synced_at: new Date().toISOString(),
              website_sync_error: null,
            })
            .eq('account_id', accountId)
            .eq('id', row.id);
        } else if (res.error) {
          errors.push(`Push ${orderNumber}: ${res.error}`);
          await db
            .from('orders')
            .update({ website_sync_error: res.error })
            .eq('account_id', accountId)
            .eq('id', row.id);
        }
      }
    }

    // 2. Website -> WaCRM: pull missing Website orders from Firestore into Supabase.
    const websiteFetch = await fetchWebsiteOrdersFromFirestore(200);
    if (!websiteFetch.configured) {
      return NextResponse.json(
        { error: 'TESOCO_WEBSITE_FIREBASE_SA is not configured on this server.' },
        { status: 503 }
      );
    }
    if (websiteFetch.error) {
      errors.push(`Read Website orders failed: ${websiteFetch.error}`);
    } else {
      for (const webOrder of websiteFetch.orders) {
        // Skip docs that already exist in WaCRM (either by external_order_id or wacrmOrderId).
        const { data: byExt } = await db
          .from('orders')
          .select('id')
          .eq('account_id', accountId)
          .eq('external_order_id', webOrder.id)
          .maybeSingle();

        if (byExt) {
          // Backfill full detail parity fields onto previously-synced Website orders
          await db
            .from('orders')
            .update({
              delivery_address: webOrder.deliveryAddress || null,
              delivery_landmark: webOrder.deliveryLandmark || null,
              delivery_lat: webOrder.deliveryLat,
              delivery_lng: webOrder.deliveryLng,
              delivery_slot: webOrder.deliverySlot || null,
              subtotal_amount: webOrder.subtotalInr,
              delivery_fee: webOrder.deliveryFeeInr,
              distance_km: webOrder.distanceKm,
              eta_minutes: webOrder.etaMinutes,
              driver_name: webOrder.driverName || null,
              driver_phone: webOrder.driverPhone || null,
              payment_method: webOrder.paymentMethod || null,
              payment_status: webOrder.paymentStatus || null,
              payment_ref: webOrder.paymentRef || null,
              website_synced_at: new Date().toISOString(),
            })
            .eq('account_id', accountId)
            .eq('id', byExt.id);
          continue;
        }

        if (
          webOrder.wacrmOrderId &&
          /^[0-9a-f-]{36}$/i.test(webOrder.wacrmOrderId)
        ) {
          const { data: byId } = await db
            .from('orders')
            .select('id')
            .eq('account_id', accountId)
            .eq('id', webOrder.wacrmOrderId)
            .maybeSingle();
          if (byId) continue;
        }

        // Best-effort contact/conversation link so "Open chat" works immediately.
        let contactId: string | null = null;
        let conversationId: string | null = null;
        if (webOrder.customerPhone) {
          try {
            const resolved = await resolveConversationByPhone(
              db,
              accountId,
              webOrder.customerPhone,
              webOrder.customerName
            );
            contactId = resolved.contactId;
            conversationId = resolved.conversationId;
          } catch {
            // Still import the order even if phone formatting cannot create a contact.
          }
        }

        const items: OrderItemSnapshot[] = webOrder.items.map((item) => ({
          product_retailer_id: item.productId,
          quantity: item.qty,
          item_price: item.priceInr,
          currency: 'INR',
          line_total: item.priceInr * item.qty,
          name: item.name,
          description: item.unit,
          image_url: item.imageUrl,
          product_url: null,
          category: null,
          source: 'none',
        }));

        const { error: upsertErr } = await db.from('orders').upsert(
          {
            account_id: accountId,
            conversation_id: conversationId,
            contact_id: contactId,
            whatsapp_message_id: `website:${webOrder.id}`,
            order_source: webOrder.orderSource,
            order_number: webOrder.orderNumber,
            external_order_id: webOrder.id,
            customer_name: webOrder.customerName,
            customer_phone: webOrder.customerPhone || null,
            customer_note: webOrder.customerNote,
            delivery_address: webOrder.deliveryAddress || null,
            delivery_landmark: webOrder.deliveryLandmark || null,
            delivery_lat: webOrder.deliveryLat,
            delivery_lng: webOrder.deliveryLng,
            delivery_slot: webOrder.deliverySlot || null,
            subtotal_amount: webOrder.subtotalInr,
            delivery_fee: webOrder.deliveryFeeInr,
            distance_km: webOrder.distanceKm,
            eta_minutes: webOrder.etaMinutes,
            driver_name: webOrder.driverName || null,
            driver_phone: webOrder.driverPhone || null,
            payment_method: webOrder.paymentMethod || null,
            payment_status: webOrder.paymentStatus || null,
            payment_ref: webOrder.paymentRef || null,
            currency: 'INR',
            total_amount: webOrder.totalInr,
            items,
            status: mapWebsiteStatusToWacrm(webOrder.status),
            created_at: webOrder.createdAtIso,
            website_synced_at: new Date().toISOString(),
          },
          { onConflict: 'account_id,whatsapp_message_id', ignoreDuplicates: true }
        );

        if (upsertErr) {
          errors.push(`Pull ${webOrder.orderNumber}: ${upsertErr.message}`);
        } else {
          pulledFromWebsite += 1;
        }
      }
    }

    return NextResponse.json({
      ok: true,
      pushedToWebsite,
      pulledFromWebsite,
      errors,
    });
  } catch (error) {
    if (
      error &&
      typeof error === 'object' &&
      'name' in error &&
      (error.name === 'UnauthorizedError' || error.name === 'ForbiddenError')
    ) {
      return toErrorResponse(error);
    }
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Order sync failed' },
      { status: 502 }
    );
  }
}
