import { NextResponse } from 'next/server';
import { getMarket } from '@/server/context';
import { handlePaymentWebhook } from '@/server/payments';
import { handleKycWebhook } from '@/server/webhooks';
import { paymentWebhookKey } from '@/providers/registry';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Provider webhooks: /api/webhooks/{provider}/{market}. KYC (sandbox-kyc, dojah, sumsub) and payments (sandbox-pay, paystack). */
export async function POST(req: Request, { params }: { params: Promise<{ provider: string; market: string }> }) {
  const { provider, market } = await params;
  const rawBody = await req.text(); // raw body: signatures are computed over exact bytes
  const m = await getMarket(market);
  const r = m && paymentWebhookKey(m) === provider
    ? await handlePaymentWebhook(provider, market, rawBody, req.headers)
    : await handleKycWebhook(provider, market, rawBody, req.headers);
  return NextResponse.json(r.body, { status: r.status });
}
