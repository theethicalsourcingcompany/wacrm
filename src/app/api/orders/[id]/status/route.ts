import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { resolveConversationByPhone } from '@/lib/whatsapp/resolve-conversation';
import { sendMessageToConversation } from '@/lib/whatsapp/send-message';
import {
  buildWaOrderNumber,
  mapWacrmStatusToWebsite,
  syncOrderStatusToWebsite,
  type WebsiteOrderStatus,
} from '@/lib/tesoco-website-sync';
import type { OrderStatus } from '@/types';

const VALID_STATUSES = new Set<OrderStatus>([
  'received',
  'confirmed',
  'dispatched',
  'delivered',
  'cancelled',
]);

function getTemplateNameForWebsiteStatus(status: WebsiteOrderStatus): string | null {
  const envMap: Record<WebsiteOrderStatus, string | undefined> = {
    confirmed: process.env.WACRM_TEMPLATE_CONFIRMED,
    picked: process.env.WACRM_TEMPLATE_PICKED,
    out_for_delivery: process.env.WACRM_TEMPLATE_OUT_FOR_DELIVERY,
    delivered: process.env.WACRM_TEMPLATE_DELIVERED,
    cancelled: process.env.WACRM_TEMPLATE_CANCELLED,
  };
  const val = (envMap[status] || '').trim();
  return val || null;
}

function buildStatusFallbackText(params: {
  customerName: string;
  orderNumber: string;
  status: WebsiteOrderStatus;
  totalAmount: number;
  deliverySlot: string;
}): string {
  const total = `₹${Math.round(params.totalAmount).toLocaleString('en-IN')}`;
  switch (params.status) {
    case 'confirmed':
      return `Hi ${params.customerName}, your TESOCO order *${params.orderNumber}* (${total}) is confirmed! Delivery slot: ${params.deliverySlot}. Track anytime at www.tesoco.in`;
    case 'picked':
      return `Hi ${params.customerName}, your TESOCO order *${params.orderNumber}* has been freshly packed at Koyambedu Market Hub.`;
    case 'out_for_delivery':
      return `Hi ${params.customerName}, great news! Your TESOCO order *${params.orderNumber}* is now *Out for Delivery*. Track live at www.tesoco.in`;
    case 'delivered':
      return `Hi ${params.customerName}, your TESOCO order *${params.orderNumber}* has been *Delivered*! Enjoy your fresh fruits.`;
    case 'cancelled':
      return `Hi ${params.customerName}, your TESOCO order *${params.orderNumber}* has been *Cancelled*. Reply here if you need help.`;
  }
}

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { supabase, accountId, userId } = await requireRole('agent');

    const limit = checkRateLimit(`order-status:${userId}`, RATE_LIMITS.send);
    if (!limit.success) {
      return rateLimitResponse(limit);
    }

    const { id: orderId } = await context.params;
    const body = (await request.json().catch(() => null)) as {
      status?: unknown;
      notifyCustomer?: unknown;
    } | null;

    const nextStatus =
      typeof body?.status === 'string' ? (body.status.trim() as OrderStatus) : null;
    if (!nextStatus || !VALID_STATUSES.has(nextStatus)) {
      return NextResponse.json({ error: 'Invalid order status.' }, { status: 400 });
    }

    const notifyCustomer = body?.notifyCustomer !== false;

    const { data: order, error: fetchErr } = await supabase
      .from('orders')
      .select(
        'id, account_id, conversation_id, contact_id, whatsapp_message_id, order_source, order_number, external_order_id, customer_name, customer_phone, delivery_slot, total_amount, status, contact:contacts(id, name, phone)'
      )
      .eq('account_id', accountId)
      .eq('id', orderId)
      .maybeSingle();

    if (fetchErr) {
      return NextResponse.json({ error: fetchErr.message }, { status: 500 });
    }
    if (!order) {
      return NextResponse.json({ error: 'Order not found.' }, { status: 404 });
    }

    const { error: updateErr } = await supabase
      .from('orders')
      .update({ status: nextStatus })
      .eq('account_id', accountId)
      .eq('id', orderId);

    if (updateErr) {
      return NextResponse.json({ error: updateErr.message }, { status: 500 });
    }

    // Best-effort sync mapped status back to TESOCO Website Firestore.
    const websiteSync = await syncOrderStatusToWebsite({
      externalOrderId: order.external_order_id,
      wacrmOrderId: order.id,
      orderSource: order.order_source,
      status: nextStatus,
    });

    if (websiteSync.synced) {
      await supabase
        .from('orders')
        .update({
          website_synced_at: new Date().toISOString(),
          website_sync_error: null,
        })
        .eq('account_id', accountId)
        .eq('id', orderId);
    }

    // Best-effort WhatsApp notification to customer.
    let whatsappNotified = false;
    let whatsappError: string | null = null;
    if (notifyCustomer && nextStatus !== 'received') {
      try {
        const contact = Array.isArray(order.contact) ? order.contact[0] : order.contact;
        const phone = (contact?.phone || order.customer_phone || '').trim();
        const customerName =
          (contact?.name || order.customer_name || 'Customer').trim() || 'Customer';
        const orderNumber =
          (order.order_number || '').trim() || buildWaOrderNumber(order.id);
        const deliverySlot =
          (order.delivery_slot || '').trim() || 'Same-day Koyambedu Delivery';
        const websiteStatus = mapWacrmStatusToWebsite(nextStatus);

        let conversationId = order.conversation_id as string | null;
        if (!conversationId && phone) {
          const resolved = await resolveConversationByPhone(
            supabase,
            accountId,
            phone,
            customerName
          );
          conversationId = resolved.conversationId;
        }

        if (conversationId) {
          const templateName = getTemplateNameForWebsiteStatus(websiteStatus);
          const templateLanguage =
            (process.env.WACRM_TEMPLATE_LANGUAGE || 'en_US').trim() || 'en_US';
          const formattedTotal = `₹${Math.round(Number(order.total_amount) || 0).toLocaleString('en-IN')}`;

          if (templateName) {
            await sendMessageToConversation(supabase, accountId, {
              conversationId,
              messageType: 'template',
              templateName,
              templateLanguage,
              templateParams: [customerName, orderNumber, formattedTotal, deliverySlot],
              senderId: userId,
            });
          } else {
            await sendMessageToConversation(supabase, accountId, {
              conversationId,
              messageType: 'text',
              contentText: buildStatusFallbackText({
                customerName,
                orderNumber,
                status: websiteStatus,
                totalAmount: Number(order.total_amount) || 0,
                deliverySlot,
              }),
              senderId: userId,
            });
          }
          whatsappNotified = true;
        }
      } catch (err) {
        whatsappError =
          err instanceof Error ? err.message : 'WhatsApp notification failed';
      }
    }

    return NextResponse.json({
      ok: true,
      status: nextStatus,
      websiteSynced: websiteSync.synced,
      whatsappNotified,
      whatsappError,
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
      { error: error instanceof Error ? error.message : 'Status update failed' },
      { status: 500 }
    );
  }
}
