// ============================================================
// Option B WhatsApp Button-Guided Order Automation (NO QR code):
//   1. When a catalog order arrives (`case 'order'`), send a native
//      WhatsApp `Send Location` button (`location_request_message`).
//   2. When customer shares a GPS pin (`case 'location'`), compute
//      road distance & delivery fee from Koyambedu Hub, update
//      Supabase + Website Firestore, and send Delivery Slot buttons.
//   3. When customer taps a Delivery Slot button (`order_slot_*`),
//      update Supabase + Website Firestore and send Payment Method
//      buttons (`Online (UPI/Card)` / `Cash on Delivery`).
//   4. When customer taps `Online` (`order_pay_online`), create a
//      2-hour Razorpay Payment Link (which includes UPI QR inside)
//      and send it as a tappable `Pay Now ₹XXX` `cta_url` button!
//      When customer taps `COD` (`order_pay_cod`), confirm COD and
//      ask for Name, Flat/House No. & Landmark.
//   5. AI Agent's `Order Details Received:` summary continues to
//      capture Name, Full Address & Landmark and sync to Website.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';
import {
  KOYAMBEDU_HUB,
  MAX_DELIVERY_DISTANCE_KM,
  MIN_ORDER_SUBTOTAL_INR,
  calculateDeliveryFeeByDistance,
  createRazorpayPaymentLink,
  estimateRoadDistanceKm,
  parseOrderDetailsSummary,
} from '@/lib/razorpay';
import {
  buildWaOrderNumber,
  syncOrderDetailsToWebsite,
} from '@/lib/tesoco-website-sync';
import { sendMessageToConversation } from '@/lib/whatsapp/send-message';
import { resolveConversationByPhone } from '@/lib/whatsapp/resolve-conversation';
import {
  sendInteractiveCtaUrl,
  sendLocationRequestMessage,
} from '@/lib/whatsapp/meta-api';
import { loadAccountMetaCredentials } from '@/lib/flows/meta-send';
import { resolveContactSendTarget } from '@/lib/whatsapp/wa-identity';
import type { OrderSource } from '@/types';

const SLOT_BY_REPLY_ID: Record<string, string> = {
  order_slot_morning: 'Morning (7:00 AM - 10:00 AM)',
  order_slot_midday: 'Midday (11:00 AM - 2:00 PM)',
  order_slot_evening: 'Evening (4:00 PM - 7:00 PM)',
};

function formatInr(amount: number): string {
  return `₹${Math.round(amount).toLocaleString('en-IN')}`;
}

async function resolveSendTarget(
  db: SupabaseClient,
  accountId: string,
  conversationId: string
): Promise<{
  phoneNumberId: string;
  accessToken: string;
  to: string;
  contactId: string;
} | null> {
  const { data: conv } = await db
    .from('conversations')
    .select('contact_id, contact:contacts(id, phone, wa_user_id)')
    .eq('account_id', accountId)
    .eq('id', conversationId)
    .maybeSingle();

  const contact = Array.isArray(conv?.contact) ? conv.contact[0] : conv?.contact;
  if (!contact) return null;

  const resolved = resolveContactSendTarget({
    phone: (contact.phone as string | null) ?? null,
    wa_user_id: (contact.wa_user_id as string | null) ?? null,
  });
  if (!resolved) return null;

  const { phoneNumberId, accessToken } = await loadAccountMetaCredentials(
    db,
    accountId
  );

  return { phoneNumberId, accessToken, to: resolved.target, contactId: String(contact.id) };
}

async function persistOutboundLog(
  db: SupabaseClient,
  conversationId: string,
  messageId: string,
  contentText: string,
  senderId: string | null = null
): Promise<void> {
  await db
    .from('messages')
    .insert({
      conversation_id: conversationId,
      sender_type: 'agent',
      sender_id: senderId,
      content_type: 'text',
      content_text: contentText,
      message_id: messageId,
      status: 'sent',
    })
    .then(() => undefined, () => undefined);
  await db
    .from('conversations')
    .update({
      last_message_text: contentText.slice(0, 200),
      last_message_at: new Date().toISOString(),
    })
    .eq('id', conversationId)
    .then(() => undefined, () => undefined);
}

/**
 * Step 1: Send native WhatsApp "Send Location" button right after a
 * catalog order arrives.
 */
export async function sendOrderLocationRequest(args: {
  db: SupabaseClient;
  accountId: string;
  conversationId: string;
  orderNumber: string;
  totalAmount: number;
}): Promise<void> {
  try {
    const { db, accountId, conversationId, orderNumber, totalAmount } = args;
    if (totalAmount < MIN_ORDER_SUBTOTAL_INR) {
      await sendMessageToConversation(db, accountId, {
        conversationId,
        messageType: 'text',
        contentText: `Thank you for ordering from *TESOCO* (${orderNumber})! Note that our minimum order subtotal is ${formatInr(MIN_ORDER_SUBTOTAL_INR)} (your current cart is ${formatInr(totalAmount)}). Please add a few more items or reply here if you'd like help!`,
      }).catch(() => {});
      return;
    }

    const target = await resolveSendTarget(db, accountId, conversationId);
    if (!target) return;

    const bodyText = `Thank you for your *TESOCO* order *${orderNumber}* (${formatInr(totalAmount)})! 🍎\n\nTap *Send Location* below so we can calculate the exact delivery fee from Koyambedu Hub and proceed to checkout.`;

    const sent = await sendLocationRequestMessage({
      phoneNumberId: target.phoneNumberId,
      accessToken: target.accessToken,
      to: target.to,
      bodyText,
    });
    await persistOutboundLog(db, conversationId, sent.messageId, bodyText);
  } catch (err) {
    console.warn(
      '[order-automation] sendOrderLocationRequest failed:',
      err instanceof Error ? err.message : err
    );
  }
}

async function sendDeliverySlotButtons(args: {
  db: SupabaseClient;
  accountId: string;
  conversationId: string;
  orderNumber: string;
  distanceKm: number;
  subtotal: number;
  deliveryFee: number;
  total: number;
}): Promise<void> {
  const { db, accountId, conversationId, orderNumber, distanceKm, subtotal, deliveryFee, total } =
    args;

  const bodyText = [
    `Location received for order *${orderNumber}* (~${distanceKm} km from Koyambedu Hub).`,
    `Subtotal: ${formatInr(subtotal)}`,
    `Delivery Fee: ${formatInr(deliveryFee)}`,
    `*Total Payable: ${formatInr(total)}*`,
    '',
    'Please tap your preferred *Delivery Slot*:',
  ].join('\n');

  await sendMessageToConversation(db, accountId, {
    conversationId,
    messageType: 'interactive',
    interactivePayload: {
      kind: 'buttons',
      body: bodyText,
      buttons: [
        { id: 'order_slot_morning', title: 'Morning 7-10 AM' },
        { id: 'order_slot_midday', title: 'Midday 11-2 PM' },
        { id: 'order_slot_evening', title: 'Evening 4-7 PM' },
      ],
    },
  });
}

async function sendPaymentMethodButtons(args: {
  db: SupabaseClient;
  accountId: string;
  conversationId: string;
  orderNumber: string;
  slot: string;
  total: number;
}): Promise<void> {
  const { db, accountId, conversationId, orderNumber, slot, total } = args;

  const bodyText = [
    `Delivery Slot saved: *${slot}*`,
    `Order *${orderNumber}* · Total: *${formatInr(total)}*`,
    '',
    'How would you like to pay?',
  ].join('\n');

  await sendMessageToConversation(db, accountId, {
    conversationId,
    messageType: 'interactive',
    interactivePayload: {
      kind: 'buttons',
      body: bodyText,
      buttons: [
        { id: 'order_pay_online', title: 'Online (UPI / Card)' },
        { id: 'order_pay_cod', title: 'Cash on Delivery' },
      ],
    },
  });
}

/**
 * Send Razorpay Payment Link as a native WhatsApp `cta_url` button
 * (no standalone QR image — Razorpay's checkout page includes UPI QR).
 */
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
      'id, account_id, conversation_id, contact_id, whatsapp_message_id, order_source, order_number, external_order_id, customer_name, customer_phone, subtotal_amount, delivery_fee, total_amount, distance_km, payment_method, payment_status, payment_link_url, payment_link_sent_at, contact:contacts(name, phone)'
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

  const linkRes = await createRazorpayPaymentLink({
    orderId: String(order.id),
    orderNumber,
    amountInr: totalAmount,
    customerName,
    customerPhone,
    description: `TESOCO Order ${orderNumber}`,
  });

  if (!linkRes.ok || !linkRes.shortUrl) {
    return {
      sent: false,
      error: linkRes.error || 'Could not generate Razorpay payment link.',
    };
  }

  await db
    .from('orders')
    .update({
      payment_link_id: linkRes.id ?? null,
      payment_link_url: linkRes.shortUrl,
      qr_code_id: null,
      qr_image_url: null,
      payment_link_sent_at: new Date().toISOString(),
    })
    .eq('account_id', accountId)
    .eq('id', order.id);

  const lines = [`Order *${orderNumber}* is ready for payment!`];
  if (subtotal !== null && fee !== null) {
    lines.push(`Subtotal: ${formatInr(subtotal)}`);
    lines.push(
      `Delivery Fee${distanceKm !== null ? ` (${distanceKm} km)` : ''}: ${formatInr(fee)}`
    );
  }
  lines.push(`*Total Payable: ${formatInr(totalAmount)}*`);
  lines.push('');
  lines.push('Tap *Pay Now* below for UPI QR, GPay, PhonePe, Cards, or NetBanking.');
  lines.push('Please also reply with your *Name, Flat/House No. & Landmark* for the rider.');
  const bodyText = lines.join('\n');

  try {
    const target = await resolveSendTarget(db, accountId, conversationId);
    if (target) {
      const sent = await sendInteractiveCtaUrl({
        phoneNumberId: target.phoneNumberId,
        accessToken: target.accessToken,
        to: target.to,
        headerText: 'TESOCO Secure Checkout',
        bodyText,
        footerText: 'Link expires in 2 hours · Powered by Razorpay',
        buttonText: `Pay ${formatInr(totalAmount)}`,
        url: linkRes.shortUrl,
      });
      await persistOutboundLog(
        db,
        conversationId,
        sent.messageId,
        `${bodyText}\n${linkRes.shortUrl}`,
        senderId
      );
    } else {
      throw new Error('Could not resolve WhatsApp target');
    }
  } catch {
    // Graceful fallback to plain text link if cta_url is rejected.
    await sendMessageToConversation(db, accountId, {
      conversationId,
      messageType: 'text',
      contentText: `${bodyText}\n\n${linkRes.shortUrl}`,
      senderId,
    });
  }

  return {
    sent: true,
    paymentLinkUrl: linkRes.shortUrl,
    qrImageUrl: null,
  };
}

/**
 * Step 2: Called by webhook on inbound `type: 'location'`.
 * Updates GPS coords, distance, delivery fee & total in both Supabase
 * and Website Firestore, then sends interactive Delivery Slot buttons.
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
        'id, whatsapp_message_id, order_source, order_number, external_order_id, delivery_address, subtotal_amount, total_amount, payment_status'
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
        contentText: `Location received (~${distanceKm} km, delivery fee ${formatInr(deliveryFee)}). Our minimum order subtotal is ${formatInr(MIN_ORDER_SUBTOTAL_INR)} (current subtotal: ${formatInr(existingSubtotal)}). Please let us know if you'd like to add more items!`,
      }).catch(() => {});
      return;
    }

    await sendDeliverySlotButtons({
      db,
      accountId,
      conversationId,
      orderNumber,
      distanceKm,
      subtotal: existingSubtotal,
      deliveryFee,
      total: updatedTotal,
    });
  } catch (err) {
    console.error(
      '[order-automation] applyLocationPinToOpenOrder failed:',
      err instanceof Error ? err.message : err
    );
  }
}

/**
 * Steps 3 & 4: Handle taps on our Delivery Slot and Payment Method buttons.
 * Returns `true` if the tap was consumed so AI auto-reply won't double-text.
 */
export async function handleOrderInteractiveReply(args: {
  db: SupabaseClient;
  accountId: string;
  conversationId: string;
  replyId: string;
}): Promise<boolean> {
  const { db, accountId, conversationId, replyId } = args;

  const isSlotReply = replyId in SLOT_BY_REPLY_ID;
  const isPayReply = replyId === 'order_pay_online' || replyId === 'order_pay_cod';
  if (!isSlotReply && !isPayReply) return false;

  try {
    const { data: order } = await db
      .from('orders')
      .select(
        'id, whatsapp_message_id, order_source, order_number, external_order_id, total_amount, payment_status'
      )
      .eq('account_id', accountId)
      .eq('conversation_id', conversationId)
      .eq('order_source', 'whatsapp_api')
      .in('status', ['received', 'confirmed'])
      .neq('payment_status', 'paid')
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (!order) return false;

    const orderNumber =
      ((order.order_number || '') as string).trim() ||
      buildWaOrderNumber(String(order.whatsapp_message_id || order.id));
    const total = Number(order.total_amount) || 0;

    if (isSlotReply) {
      const slot = SLOT_BY_REPLY_ID[replyId];
      await db
        .from('orders')
        .update({ delivery_slot: slot })
        .eq('account_id', accountId)
        .eq('id', order.id);

      await syncOrderDetailsToWebsite({
        externalOrderId: order.external_order_id,
        wacrmOrderId: String(order.id),
        orderSource: order.order_source as OrderSource,
        patch: { deliverySlot: slot },
      });

      await sendPaymentMethodButtons({
        db,
        accountId,
        conversationId,
        orderNumber,
        slot,
        total,
      });
      return true;
    }

    if (replyId === 'order_pay_online') {
      await db
        .from('orders')
        .update({ payment_method: 'RAZORPAY', payment_status: 'pending' })
        .eq('account_id', accountId)
        .eq('id', order.id);

      await syncOrderDetailsToWebsite({
        externalOrderId: order.external_order_id,
        wacrmOrderId: String(order.id),
        orderSource: order.order_source as OrderSource,
        patch: { paymentMethod: 'RAZORPAY', paymentStatus: 'pending_cod' },
      });

      await sendOrderPaymentLinkAndQr({
        db,
        accountId,
        orderId: String(order.id),
        force: true,
      });
      return true;
    }

    // Cash on Delivery
    await db
      .from('orders')
      .update({ payment_method: 'COD', payment_status: 'pending_cod' })
      .eq('account_id', accountId)
      .eq('id', order.id);

    await syncOrderDetailsToWebsite({
      externalOrderId: order.external_order_id,
      wacrmOrderId: String(order.id),
      orderSource: order.order_source as OrderSource,
      patch: { paymentMethod: 'COD', paymentStatus: 'pending_cod' },
    });

    await sendMessageToConversation(db, accountId, {
      conversationId,
      messageType: 'text',
      contentText: `Cash on Delivery selected for order *${orderNumber}* (*${formatInr(total)}*)! ✅\n\nPlease reply with your *Full Name, Flat/House No. & Landmark* so our Koyambedu dispatch team can confirm your order.`,
    });
    return true;
  } catch (err) {
    console.error(
      '[order-automation] handleOrderInteractiveReply failed:',
      err instanceof Error ? err.message : err
    );
    return true;
  }
}

/**
 * Called right after AI auto-reply sends a message. Parses the structured
 * `Order Details Received:` summary block and syncs Name / Phone / Address /
 * Landmark / Delivery Slot / Payment Method to Supabase + Website Firestore.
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
      .select('id, order_source, external_order_id, payment_status')
      .eq('account_id', accountId)
      .eq('conversation_id', conversationId)
      .eq('order_source', 'whatsapp_api')
      .in('status', ['received', 'confirmed'])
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
    if (parsed.paymentMethod && order.payment_status !== 'paid') {
      dbUpdate.payment_method = parsed.paymentMethod;
      webPatch.paymentMethod = parsed.paymentMethod;
      dbUpdate.payment_status =
        parsed.paymentMethod === 'COD' ? 'pending_cod' : 'pending';
      webPatch.paymentStatus = 'pending_cod';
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
  } catch (err) {
    console.error(
      '[order-automation] applyOrderDetailsSummaryToOpenOrder failed:',
      err instanceof Error ? err.message : err
    );
  }
}
