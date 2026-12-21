// ============================================================
// POST /api/v1/orders — upsert a Website order into WaCRM `orders`.
//
// Called server-to-server by TESOCO Website (`Tesoco-Website/server.ts`)
// using the existing `WACRM_API_KEY` (`messages:send` scope), so every
// Website order also appears in WaCRM `/orders` tagged `Website` and
// status changes stay mirrored.
// ============================================================

import { requireApiKey } from '@/lib/auth/api-context';
import { ok, fail, toApiErrorResponse } from '@/lib/api/v1/respond';
import { resolveConversationByPhone } from '@/lib/whatsapp/resolve-conversation';
import { mapWebsiteStatusToWacrm } from '@/lib/tesoco-website-sync';
import type { OrderItemSnapshot } from '@/types';

interface IncomingWebsiteItem {
  productId?: unknown;
  name?: unknown;
  unit?: unknown;
  priceInr?: unknown;
  qty?: unknown;
}

export async function POST(request: Request) {
  try {
    const ctx = await requireApiKey(request, 'messages:send');

    const body = (await request.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    if (!body || typeof body !== 'object') {
      return fail('bad_request', 'Request body must be a JSON object', 400);
    }

    const externalOrderId =
      typeof body.externalOrderId === 'string'
        ? body.externalOrderId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 128)
        : '';
    const orderNumber =
      typeof body.orderNumber === 'string'
        ? body.orderNumber.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32)
        : '';
    const customerPhone =
      typeof body.customerPhone === 'string' ? body.customerPhone.trim().slice(0, 32) : '';
    const customerName =
      typeof body.customerName === 'string'
        ? body.customerName.trim().slice(0, 100)
        : 'Customer';

    if (!externalOrderId || !orderNumber) {
      return fail(
        'bad_request',
        "'externalOrderId' and 'orderNumber' are required",
        400
      );
    }

    const rawStatus = typeof body.status === 'string' ? body.status.trim() : 'confirmed';
    const mappedStatus = mapWebsiteStatusToWacrm(rawStatus);
    const totalAmount = Number.isFinite(Number(body.totalInr))
      ? Math.max(0, Number(body.totalInr))
      : 0;

    const rawItems = Array.isArray(body.items) ? (body.items as IncomingWebsiteItem[]) : [];
    const items: OrderItemSnapshot[] = rawItems.slice(0, 30).map((item) => {
      const price = Number.isFinite(Number(item.priceInr)) ? Number(item.priceInr) : 0;
      const qty = Math.max(1, Math.round(Number(item.qty) || 1));
      const pid = typeof item.productId === 'string' ? item.productId.slice(0, 100) : 'item';
      const name = typeof item.name === 'string' ? item.name.slice(0, 160) : pid;
      return {
        product_retailer_id: pid,
        quantity: qty,
        item_price: price,
        currency: 'INR',
        line_total: price * qty,
        name,
        description: typeof item.unit === 'string' ? item.unit.slice(0, 40) : null,
        image_url: null,
        product_url: null,
        category: null,
        source: 'none',
      };
    });

    const wacrmOrderId =
      typeof body.wacrmOrderId === 'string' &&
      /^[0-9a-f-]{36}$/i.test(body.wacrmOrderId.trim())
        ? body.wacrmOrderId.trim()
        : null;

    // If this Website order originated from WhatsApp API, update its status
    // in place without overwriting `order_source` or creating a duplicate row.
    if (wacrmOrderId) {
      const { data: updated, error: updateErr } = await ctx.supabase
        .from('orders')
        .update({
          status: mappedStatus,
          external_order_id: externalOrderId,
          order_number: orderNumber,
          website_synced_at: new Date().toISOString(),
        })
        .eq('account_id', ctx.accountId)
        .eq('id', wacrmOrderId)
        .select('id, order_source, status')
        .maybeSingle();

      if (updateErr) {
        return fail('internal', updateErr.message, 500);
      }
      if (updated) {
        return ok({ id: updated.id, order_source: updated.order_source, status: updated.status });
      }
    }

    // Link to contact/conversation when a phone is supplied (best-effort).
    let contactId: string | null = null;
    let conversationId: string | null = null;
    if (customerPhone) {
      try {
        const resolved = await resolveConversationByPhone(
          ctx.supabase,
          ctx.accountId,
          customerPhone,
          customerName
        );
        contactId = resolved.contactId;
        conversationId = resolved.conversationId;
      } catch {
        // Keep ingesting the order even if contact lookup fails.
      }
    }

    const syntheticWaId = `website:${externalOrderId}`;
    const deliveryAddress =
      typeof body.deliveryAddress === 'string'
        ? body.deliveryAddress.trim().slice(0, 300)
        : null;
    const deliveryLandmark =
      typeof body.deliveryLandmark === 'string'
        ? body.deliveryLandmark.trim().slice(0, 150)
        : null;
    const deliveryLat =
      typeof body.deliveryLat === 'number' && Number.isFinite(body.deliveryLat)
        ? body.deliveryLat
        : null;
    const deliveryLng =
      typeof body.deliveryLng === 'number' && Number.isFinite(body.deliveryLng)
        ? body.deliveryLng
        : null;
    const deliverySlot =
      typeof body.deliverySlot === 'string'
        ? body.deliverySlot.trim().slice(0, 60)
        : null;
    const subtotalInr =
      typeof body.subtotalInr === 'number' && Number.isFinite(body.subtotalInr)
        ? body.subtotalInr
        : null;
    const deliveryFeeInr =
      typeof body.deliveryFeeInr === 'number' && Number.isFinite(body.deliveryFeeInr)
        ? body.deliveryFeeInr
        : null;
    const distanceKm =
      typeof body.distanceKm === 'number' && Number.isFinite(body.distanceKm)
        ? body.distanceKm
        : null;
    const etaMinutes =
      typeof body.etaMinutes === 'number' && Number.isFinite(body.etaMinutes)
        ? Math.round(body.etaMinutes)
        : null;
    const driverName =
      typeof body.driverName === 'string'
        ? body.driverName.trim().slice(0, 100)
        : null;
    const driverPhone =
      typeof body.driverPhone === 'string'
        ? body.driverPhone.trim().slice(0, 24)
        : null;
    const paymentMethod =
      typeof body.paymentMethod === 'string'
        ? body.paymentMethod.trim().slice(0, 24)
        : null;
    const paymentStatus =
      typeof body.paymentStatus === 'string'
        ? body.paymentStatus.trim().slice(0, 24)
        : null;
    const paymentRef =
      typeof body.paymentRef === 'string'
        ? body.paymentRef.trim().slice(0, 80)
        : null;

    // Check if an order with this external_order_id already exists (e.g. a
    // WhatsApp-synced order edited from Website Admin without wacrmOrderId).
    const { data: existingRow } = await ctx.supabase
      .from('orders')
      .select('id, order_source')
      .eq('account_id', ctx.accountId)
      .eq('external_order_id', externalOrderId)
      .maybeSingle();

    if (existingRow) {
      const { error: updateErr } = await ctx.supabase
        .from('orders')
        .update({
          status: mappedStatus,
          order_number: orderNumber,
          website_synced_at: new Date().toISOString(),
          ...(deliveryAddress ? { delivery_address: deliveryAddress } : {}),
          ...(deliverySlot ? { delivery_slot: deliverySlot } : {}),
          ...(paymentMethod ? { payment_method: paymentMethod } : {}),
          ...(paymentStatus ? { payment_status: paymentStatus } : {}),
        })
        .eq('account_id', ctx.accountId)
        .eq('id', existingRow.id);

      if (updateErr) {
        return fail('internal', updateErr.message, 500);
      }

      return ok({
        id: existingRow.id,
        order_source: existingRow.order_source,
        status: mappedStatus,
      });
    }

    const orderSource =
      body.orderSource === 'whatsapp_api' ? 'whatsapp_api' : 'website';

    const { data: upserted, error: upsertErr } = await ctx.supabase
      .from('orders')
      .upsert(
        {
          account_id: ctx.accountId,
          conversation_id: conversationId,
          contact_id: contactId,
          whatsapp_message_id: syntheticWaId,
          order_source: orderSource,
          order_number: orderNumber,
          external_order_id: externalOrderId,
          customer_name: customerName,
          customer_phone: customerPhone || null,
          delivery_address: deliveryAddress,
          delivery_landmark: deliveryLandmark,
          delivery_lat: deliveryLat,
          delivery_lng: deliveryLng,
          delivery_slot: deliverySlot,
          subtotal_amount: subtotalInr,
          delivery_fee: deliveryFeeInr,
          distance_km: distanceKm,
          eta_minutes: etaMinutes,
          driver_name: driverName,
          driver_phone: driverPhone,
          payment_method: paymentMethod,
          payment_status: paymentStatus,
          payment_ref: paymentRef,
          currency: 'INR',
          total_amount: totalAmount,
          items,
          status: mappedStatus,
          website_synced_at: new Date().toISOString(),
        },
        { onConflict: 'account_id,whatsapp_message_id' }
      )
      .select('id, order_source, status')
      .single();

    if (upsertErr) {
      return fail('internal', upsertErr.message, 500);
    }

    return ok(
      {
        id: upserted.id,
        order_source: upserted.order_source,
        status: upserted.status,
      },
      201
    );
  } catch (err) {
    return toApiErrorResponse(err);
  }
}
