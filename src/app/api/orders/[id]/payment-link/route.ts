import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { sendOrderPaymentLinkAndQr } from '@/lib/whatsapp/order-automation';

export async function POST(
  _request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { supabase, accountId, userId } = await requireRole('agent');

    const limit = checkRateLimit(`order-paylink:${userId}`, RATE_LIMITS.send);
    if (!limit.success) {
      return rateLimitResponse(limit);
    }

    const { id: orderId } = await context.params;
    const result = await sendOrderPaymentLinkAndQr({
      db: supabase,
      accountId,
      orderId,
      force: true,
      senderId: userId,
    });

    if (!result.sent) {
      return NextResponse.json(
        { error: result.error || result.reason || 'Could not send payment link.' },
        { status: result.skipped ? 409 : 502 }
      );
    }

    return NextResponse.json({
      ok: true,
      paymentLinkUrl: result.paymentLinkUrl,
      qrImageUrl: result.qrImageUrl ?? null,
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
      { error: error instanceof Error ? error.message : 'Payment link failed' },
      { status: 500 }
    );
  }
}
