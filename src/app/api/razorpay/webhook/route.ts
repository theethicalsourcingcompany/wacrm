import { NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/automations/admin-client';
import { verifyRazorpayWebhookSignature } from '@/lib/razorpay';
import {
  buildWaOrderNumber,
  syncOrderDetailsToWebsite,
} from '@/lib/tesoco-website-sync';
import { sendMessageToConversation } from '@/lib/whatsapp/send-message';
import type { OrderSource } from '@/types';

/**
 * Razorpay webhook for automatic payment confirmation.
 * Configure in Razorpay Dashboard → Settings → Webhooks:
 *   URL: https://wacrm--tesoco-wacrm.asia-southeast1.hosted.app/api/razorpay/webhook
 *   Events: payment_link.paid, qr_code.credited
 *   Secret: value stored in RAZORPAY_WEBHOOK_SECRET
 */
export async function POST(request: Request) {
  const secret = (process.env.RAZORPAY_WEBHOOK_SECRET || '').trim();
  if (!secret) {
    return NextResponse.json(
      { error: 'Webhook secret not configured' },
      { status: 503 }
    );
  }

  const rawBody = await request.text();
  const signature = request.headers.get('x-razorpay-signature');

  if (!verifyRazorpayWebhookSignature(rawBody, signature, secret)) {
    return NextResponse.json({ error: 'Invalid signature' }, { status: 401 });
  }

  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(rawBody) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
  }

  const event = String(payload.event || '');
  if (event !== 'payment_link.paid' && event !== 'qr_code.credited') {
    return NextResponse.json({ ok: true, ignored: event });
  }

  const nested = (payload.payload || {}) as Record<string, unknown>;
  const paymentLinkEntity = (
    (nested.payment_link as Record<string, unknown> | undefined)?.entity || {}
  ) as Record<string, unknown>;
  const qrCodeEntity = (
    (nested.qr_code as Record<string, unknown> | undefined)?.entity || {}
  ) as Record<string, unknown>;
  const paymentEntity = (
    (nested.payment as Record<string, unknown> | undefined)?.entity || {}
  ) as Record<string, unknown>;

  const paymentLinkId =
    typeof paymentLinkEntity.id === 'string' ? paymentLinkEntity.id : null;
  const qrCodeId = typeof qrCodeEntity.id === 'string' ? qrCodeEntity.id : null;
  const paymentRef =
    typeof paymentEntity.id === 'string' ? paymentEntity.id : '';
  const paymentMethod: 'UPI' | 'RAZORPAY' =
    event === 'qr_code.credited' || paymentEntity.method === 'upi'
      ? 'UPI'
      : 'RAZORPAY';

  const notes = (
    paymentLinkEntity.notes ||
    qrCodeEntity.notes ||
    paymentEntity.notes ||
    {}
  ) as Record<string, unknown>;
  const noteOrderId =
    typeof notes.wacrm_order_id === 'string' &&
    /^[0-9a-f-]{36}$/i.test(notes.wacrm_order_id)
      ? notes.wacrm_order_id
      : null;

  const db = supabaseAdmin();
  let order: Record<string, unknown> | null = null;

  if (noteOrderId) {
    const { data } = await db
      .from('orders')
      .select(
        'id, account_id, conversation_id, whatsapp_message_id, order_source, order_number, external_order_id, customer_name, total_amount, payment_status'
      )
      .eq('id', noteOrderId)
      .maybeSingle();
    order = data;
  }
  if (!order && paymentLinkId) {
    const { data } = await db
      .from('orders')
      .select(
        'id, account_id, conversation_id, whatsapp_message_id, order_source, order_number, external_order_id, customer_name, total_amount, payment_status'
      )
      .eq('payment_link_id', paymentLinkId)
      .maybeSingle();
    order = data;
  }
  if (!order && qrCodeId) {
    const { data } = await db
      .from('orders')
      .select(
        'id, account_id, conversation_id, whatsapp_message_id, order_source, order_number, external_order_id, customer_name, total_amount, payment_status'
      )
      .eq('qr_code_id', qrCodeId)
      .maybeSingle();
    order = data;
  }

  if (!order) {
    return NextResponse.json({ ok: true, matched: false });
  }

  if (order.payment_status === 'paid') {
    return NextResponse.json({ ok: true, alreadyPaid: true });
  }

  const orderId = String(order.id);
  const accountId = String(order.account_id);
  const orderNumber =
    (typeof order.order_number === 'string' && order.order_number.trim()) ||
    buildWaOrderNumber(String(order.whatsapp_message_id || orderId));
  const customerName =
    (typeof order.customer_name === 'string' && order.customer_name.trim()) ||
    'Customer';
  const totalAmount = Number(order.total_amount) || 0;

  await db
    .from('orders')
    .update({
      payment_status: 'paid',
      payment_method: paymentMethod,
      payment_ref: paymentRef.slice(0, 80),
      status: 'confirmed',
    })
    .eq('account_id', accountId)
    .eq('id', orderId);

  await syncOrderDetailsToWebsite({
    externalOrderId:
      typeof order.external_order_id === 'string' ? order.external_order_id : null,
    wacrmOrderId: orderId,
    orderSource: (order.order_source as OrderSource) ?? 'whatsapp_api',
    patch: {
      paymentStatus: 'paid',
      paymentMethod,
      paymentRef,
      status: 'confirmed',
    },
  });

  if (typeof order.conversation_id === 'string' && order.conversation_id) {
    const receipt = [
      `Thank you, ${customerName}! ✅`,
      `We received your payment of *₹${Math.round(totalAmount).toLocaleString('en-IN')}* for order *${orderNumber}*.`,
      paymentRef ? `Payment Ref: ${paymentRef}` : '',
      `Your order is now *Confirmed* and our Koyambedu dispatch team will keep you updated here!`,
    ]
      .filter(Boolean)
      .join('\n');

    await sendMessageToConversation(db, accountId, {
      conversationId: order.conversation_id,
      messageType: 'text',
      contentText: receipt,
    }).catch((err) => {
      console.warn(
        '[razorpay-webhook] WhatsApp receipt failed:',
        err instanceof Error ? err.message : err
      );
    });
  }

  return NextResponse.json({ ok: true, matched: true, orderId });
}
