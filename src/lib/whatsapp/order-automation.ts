// ============================================================
// Option B WhatsApp Order Automation:
//   1. When customer shares a WhatsApp Location Pin (`type: location`),
//      calculate road distance & delivery fee from Koyambedu Market Hub
//      (matching Tesoco-Website), update Supabase + Website Firestore,
//      and send the Razorpay Payment Link + UPI QR if Online payment
//      is selected (skipping COD).
//   2. When the AI Agent emits the structured `Order Details Received:`
//      block, parse Name / Phone / Address / Landmark / Delivery Slot /
//      Payment Method, update Supabase + Website Firestore, and send
//      the Razorpay Payment Link + UPI QR if Location Pin + Online
//      payment are now both present.
//   3. Manual `sendOrderPaymentLinkAndQr` helper is also exposed for
//      staff clicking "Send Payment Link" on /orders.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';
import {
  KOYAMBEDU_HUB,
  MAX_DELIVERY_DISTANCE_KM,
  MIN_ORDER_SUBTOTAL_INR,
  calculateDeliveryFeeByDistance,
  createRazorpayPaymentLink,
  createRazorpayUpiQr,
  estimateRoadDistanceKm,
  parseOrderDetailsSummary,
} from '@/lib/razorpay';
import {
  buildWaOrderNumber,
  syncOrderDetailsToWebsite,
} from '@/lib/tesoco-website-sync';
import { sendMessageToConversation } from '@/lib/whatsapp/send-message';
import { resolveConversationByPhone } from '@/lib/whatsapp/resolve-conversation';
import type { OrderSource } from '@/types';

function formatInr(amount: number): string {
  return `₹${Math.round(amount).toLocaleString('en-IN')}`;
}

export async function sendOrderPaymentLinkAndQr(args: {
  db: SupabaseClient;
  accountId: string;
  orderId: string;
  force?: boolean;
  senderId?: string | null;
}): Promise<{
  sent: boolean;
  skipped?: boolean;
  reason?: string;
  paymentLinkUrl?: string;
  qrImageUrl?: string | null;
  error?: string;
}> {
  const { db, accountId, orderId, force = false, senderId = null } = args;

  const { data: order, error: fetchErr } = await db
    .from('orders')
    .select(
      'id, account_id, conversation_id, contact_id, whatsapp_message_id, order_source, order_number, external_order_id, customer_name, customer_phone, subtotal_amount, delivery_fee, total_amount, distance_km, payment_method, payment_status, payment_link_url, qr_image_url, payment_link_sent_at, contact:contacts(name, phone)'
    )
    .eq('account_id', accountId)
    .eq('id', orderId)
    .maybeSingle();

  if (fetchErr || !order) {
    return { sent: false, error: fetchErr?.message || 'Order not found.' };
  }

  if (order.payment_status === 'paid') {
    return { sent: false, skipped: true, reason: 'Order is already paid.' };
  }

  if (!force && order.payment_method === 'COD') {
    return { sent: false, skipped: true, reason: 'Order is Cash on Delivery (COD).' };
  }

  if (!force && order.payment_link_sent_at) {
    return { sent: false, skipped: true, reason: 'Payment link already sent.' };
  }

  const totalAmount = Number(order.total_amount) || 0;
  if (totalAmount < 1) {
    return { sent: false, error: 'Order total must be at least ₹1.' };
  }

  const contact = Array.isArray(order.contact) ? order.contact[0] : order.contact;
  const customerName =
    ((order.customer_name || contact?.name || '') as string).trim() ||
    'TESOCO Customer';
  const customerPhone =
    ((order.customer_phone || contact?.phone || '') as string).trim() || '';
  const orderNumber =
    ((order.order_number || '') as string).trim() ||
    buildWaOrderNumber(String(order.whatsapp_message_id || order.id));

  let conversationId = (order.conversation_id as string | null) ?? null;
  if (!conversationId && customerPhone) {
    const resolved = await resolveConversationByPhone(
      db,
      accountId,
      customerPhone,
      customerName
    );
    conversationId = resolved.conversationId;
  }
  if (!conversationId) {
    return { sent: false, error: 'No WhatsApp conversation linked to this order.' };
  }

  const subtotal =
    order.subtotal_amount !== null && order.subtotal_amount !== undefined
      ? Number(order.subtotal_amount)
      : null;
  const fee =
    order.delivery_fee !== null && order.delivery_fee !== undefined
      ? Number(order.delivery_fee)
      : null;
  const distanceKm =
    order.distance_km !== null && order.distance_km !== undefined
      ? Number(order.distance_km)
      : null;

  const description = `TESOCO Order ${orderNumber}`;

  const [linkRes, qrRes] = await Promise.all([
    createRazorpayPaymentLink({
      orderId: String(order.id),
      orderNumber,
      amountInr: totalAmount,
      customerName,
      customerPhone,
      description,
    }),
    createRazorpayUpiQr({
      orderId: String(order.id),
      orderNumber,
      amountInr: totalAmount,
      customerName,
      description,
    }),
  ]);

  if (!linkRes.ok || !linkRes.shortUrl) {
    return {
      sent: false,
      error: linkRes.error || 'Could not generate Razorpay payment link.',
    };
  }

  const nowIso = new Date().toISOString();
  await db
    .from('orders')
    .update({
      payment_link_id: linkRes.id ?? null,
      payment_link_url: linkRes.shortUrl,
      qr_code_id: qrRes.ok ? (qrRes.id ?? null) : null,
      qr_image_url: qrRes.ok ? (qrRes.imageUrl ?? null) : null,
      payment_link_sent_at: nowIso,
    })
    .eq('account_id', accountId)
    .eq('id', order.id);

  const lines = [
    `Hi ${customerName}, here is your secure payment link for *TESOCO* order *${orderNumber}*:`,
    '',
  ];
  if (subtotal !== null && fee !== null) {
    lines.push(`Subtotal: ${formatInr(subtotal)}`);
    lines.push(
      `Delivery Fee${distanceKm !== null ? ` (${distanceKm} km)` : ''}: ${formatInr(fee)}`
    );
  }
  lines.push(`*Total Payable: ${formatInr(totalAmount)}*`);
  lines.push('');
  lines.push(`Pay online (UPI / Card / NetBanking): ${linkRes.shortUrl}`);
  if (qrRes.ok && qrRes.imageUrl) {
    lines.push('Or scan the attached UPI QR code above.');
  }
  lines.push('');
  lines.push('This link & QR expire in 2 hours. Once paid, your order is automatically confirmed!');

  const caption = lines.join('\n');

  try {
    if (qrRes.ok && qrRes.imageUrl) {
      await sendMessageToConversation(db, accountId, {
        conversationId,
        messageType: 'image',
        mediaUrl: qrRes.imageUrl,
        contentText: caption,
        senderId,
      });
    } else {
      await sendMessageToConversation(db, accountId, {
        conversationId,
        messageType: 'text',
        contentText: caption,
        senderId,
      });
    }
  } catch (err) {
    return {
      sent: false,
      paymentLinkUrl: linkRes.shortUrl,
      qrImageUrl: qrRes.ok ? qrRes.imageUrl : null,
      error:
        err instanceof Error
          ? err.message
          : 'Created link, but failed to send WhatsApp message.',
    };
  }

  return {
    sent: true,
    paymentLinkUrl: linkRes.shortUrl,
    qrImageUrl: qrRes.ok ? qrRes.imageUrl : null,
  };
}

/**
 * Called by WhatsApp webhook when a customer sends a `location` pin message.
 * Updates the customer's latest open WhatsApp API order with exact GPS coords,
 * road distance, and Koyambedu distance-slab delivery fee in BOTH Supabase
 * and Website Firestore. Automatically triggers Option B Razorpay link + QR
 * when Online payment is already selected.
 */
export async function applyLocationPinToOpenOrder(args: {
  db: SupabaseClient;
  accountId: string;
  conversationId: string;
  latitude: number;
  longitude: number;
  name?: string;
  address?: string;
}): Promise<void> {
  try {
    const { db, accountId, conversationId, latitude, longitude, name, address } =
      args;

    if (
      !Number.isFinite(latitude) ||
      !Number.isFinite(longitude) ||
      latitude < -90 ||
      latitude > 90 ||
      longitude < -180 ||
      longitude > 180
    ) {
      return;
    }

    const { data: order } = await db
      .from('orders')
      .select(
        'id, whatsapp_message_id, order_source, order_number, external_order_id, customer_name, delivery_address, subtotal_amount, total_amount, payment_method, payment_status, payment_link_sent_at'
      )
      .eq('account_id', accountId)
      .eq('conversation_id', conversationId)
      .eq('order_source', 'whatsapp_api')
      .in('status', ['received', 'confirmed'])
      .neq('payment_status', 'paid')
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (!order) return;

    const distanceKm = estimateRoadDistanceKm(
      KOYAMBEDU_HUB.lat,
      KOYAMBEDU_HUB.lng,
      latitude,
      longitude
    );
    const feeCalc = calculateDeliveryFeeByDistance(distanceKm);

    const existingSubtotal =
      order.subtotal_amount !== null && order.subtotal_amount !== undefined
        ? Number(order.subtotal_amount)
        : Number(order.total_amount) || 0;

    const pinAddress = [name, address].filter(Boolean).join(', ').trim();
    const shouldUpdateAddress =
      pinAddress.length >= 5 &&
      (!order.delivery_address ||
        /pending confirmation/i.test(String(order.delivery_address)));

    const deliveryFee = feeCalc.deliverable ? (feeCalc.feeInr ?? 0) : 0;
    const updatedTotal = existingSubtotal + deliveryFee;
    const orderNumber =
      ((order.order_number || '') as string).trim() ||
      buildWaOrderNumber(String(order.whatsapp_message_id || order.id));

    await db
      .from('orders')
      .update({
        delivery_lat: Number(latitude.toFixed(6)),
        delivery_lng: Number(longitude.toFixed(6)),
        distance_km: distanceKm,
        subtotal_amount: existingSubtotal,
        delivery_fee: feeCalc.deliverable ? deliveryFee : null,
        total_amount: updatedTotal,
        ...(shouldUpdateAddress
          ? { delivery_address: pinAddress.slice(0, 300) }
          : {}),
      })
      .eq('account_id', accountId)
      .eq('id', order.id);

    await syncOrderDetailsToWebsite({
      externalOrderId: order.external_order_id,
      wacrmOrderId: String(order.id),
      orderSource: order.order_source as OrderSource,
      patch: {
        deliveryLat: latitude,
        deliveryLng: longitude,
        distanceKm,
        subtotalInr: existingSubtotal,
        ...(feeCalc.deliverable
          ? { deliveryFeeInr: deliveryFee, totalInr: updatedTotal }
          : {}),
        ...(shouldUpdateAddress ? { deliveryAddress: pinAddress } : {}),
      },
    });

    if (!feeCalc.deliverable) {
      await sendMessageToConversation(db, accountId, {
        conversationId,
        messageType: 'text',
        contentText: `Thanks for sharing your location for order *${orderNumber}*! It looks like your pin is ~${distanceKm} km from Koyambedu Hub, which is outside our standard ${MAX_DELIVERY_DISTANCE_KM} km delivery zone. Our team will check and get back to you shortly.`,
      }).catch(() => {});
      return;
    }

    if (existingSubtotal < MIN_ORDER_SUBTOTAL_INR) {
      await sendMessageToConversation(db, accountId, {
        conversationId,
        messageType: 'text',
        contentText: `Location received (~${distanceKm} km, delivery fee ${formatInr(deliveryFee)}). Note that TESOCO's minimum order subtotal is ${formatInr(MIN_ORDER_SUBTOTAL_INR)} (your current subtotal is ${formatInr(existingSubtotal)}). Please let us know if you'd like to add more items!`,
      }).catch(() => {});
      return;
    }

    const pm = String(order.payment_method || '').toUpperCase();
    const isOnline = pm === 'RAZORPAY' || pm === 'UPI' || pm === 'CARD';

    if (isOnline && !order.payment_link_sent_at) {
      await sendOrderPaymentLinkAndQr({
        db,
        accountId,
        orderId: String(order.id),
      });
    } else if (pm === 'COD') {
      await sendMessageToConversation(db, accountId, {
        conversationId,
        messageType: 'text',
        contentText: `Location received for order *${orderNumber}* (~${distanceKm} km from Koyambedu Hub).\nSubtotal: ${formatInr(existingSubtotal)}\nDelivery Fee: ${formatInr(deliveryFee)}\n*Total (COD): ${formatInr(updatedTotal)}*\nOur team will confirm your delivery slot shortly!`,
      }).catch(() => {});
    } else {
      await sendMessageToConversation(db, accountId, {
        conversationId,
        messageType: 'text',
        contentText: `Location received for order *${orderNumber}* (~${distanceKm} km from Koyambedu Hub).\nSubtotal: ${formatInr(existingSubtotal)}\nDelivery Fee: ${formatInr(deliveryFee)}\n*Updated Total: ${formatInr(updatedTotal)}*\nPlease share any remaining details (Name, Address, Landmark, Delivery Slot) and reply *Online* or *COD* to proceed!`,
      }).catch(() => {});
    }
  } catch (err) {
    console.error(
      '[order-automation] applyLocationPinToOpenOrder failed:',
      err instanceof Error ? err.message : err
    );
  }
}

/**
 * Called right after AI auto-reply sends a message. Parses the structured
 * `Order Details Received:` summary block, updates Supabase + Website
 * Firestore, and triggers Option B Razorpay Payment Link + UPI QR if
 * Location Pin + Online payment are now both ready.
 */
export async function applyOrderDetailsSummaryToOpenOrder(args: {
  db: SupabaseClient;
  accountId: string;
  conversationId: string;
  text: string;
}): Promise<void> {
  try {
    const parsed = parseOrderDetailsSummary(args.text);
    if (!parsed) return;

    const { db, accountId, conversationId } = args;

    const { data: order } = await db
      .from('orders')
      .select(
        'id, order_source, external_order_id, delivery_lat, delivery_lng, distance_km, subtotal_amount, total_amount, payment_status, payment_link_sent_at'
      )
      .eq('account_id', accountId)
      .eq('conversation_id', conversationId)
      .eq('order_source', 'whatsapp_api')
      .in('status', ['received', 'confirmed'])
      .neq('payment_status', 'paid')
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (!order) return;

    const dbUpdate: Record<string, unknown> = {};
    const webPatch: Parameters<typeof syncOrderDetailsToWebsite>[0]['patch'] = {};

    if (parsed.name) {
      dbUpdate.customer_name = parsed.name;
      webPatch.customerName = parsed.name;
    }
    if (parsed.phone) {
      dbUpdate.customer_phone = parsed.phone;
      webPatch.customerPhone = parsed.phone;
    }
    if (parsed.address) {
      dbUpdate.delivery_address = parsed.address;
      webPatch.deliveryAddress = parsed.address;
    }
    if (parsed.landmark) {
      dbUpdate.delivery_landmark = parsed.landmark;
      webPatch.deliveryLandmark = parsed.landmark;
    }
    if (parsed.deliverySlot) {
      dbUpdate.delivery_slot = parsed.deliverySlot;
      webPatch.deliverySlot = parsed.deliverySlot;
    }
    if (parsed.paymentMethod) {
      dbUpdate.payment_method = parsed.paymentMethod;
      webPatch.paymentMethod = parsed.paymentMethod;
      if (order.payment_status !== 'paid') {
        const nextPayStatus =
          parsed.paymentMethod === 'COD' ? 'pending_cod' : 'pending';
        dbUpdate.payment_status = nextPayStatus;
        webPatch.paymentStatus = 'pending_cod';
      }
    }

    if (Object.keys(dbUpdate).length === 0) return;

    await db
      .from('orders')
      .update(dbUpdate)
      .eq('account_id', accountId)
      .eq('id', order.id);

    await syncOrderDetailsToWebsite({
      externalOrderId: order.external_order_id,
      wacrmOrderId: String(order.id),
      orderSource: order.order_source as OrderSource,
      patch: webPatch,
    });

    // Option B trigger: once Online payment + Location Pin + valid radius & subtotal are set!
    const isOnline =
      parsed.paymentMethod === 'RAZORPAY' ||
      parsed.paymentMethod === 'UPI' ||
      parsed.paymentMethod === 'CARD';
    const hasLocation =
      typeof order.delivery_lat === 'number' &&
      typeof order.delivery_lng === 'number';
    const distanceOk =
      typeof order.distance_km === 'number' &&
      order.distance_km <= MAX_DELIVERY_DISTANCE_KM;
    const subtotal =
      order.subtotal_amount !== null && order.subtotal_amount !== undefined
        ? Number(order.subtotal_amount)
        : Number(order.total_amount) || 0;

    if (
      isOnline &&
      hasLocation &&
      distanceOk &&
      subtotal >= MIN_ORDER_SUBTOTAL_INR &&
      !order.payment_link_sent_at
    ) {
      await sendOrderPaymentLinkAndQr({
        db,
        accountId,
        orderId: String(order.id),
      });
    }
  } catch (err) {
    console.error(
      '[order-automation] applyOrderDetailsSummaryToOpenOrder failed:',
      err instanceof Error ? err.message : err
    );
  }
}
