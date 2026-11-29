import { asSystem } from '../../db/client';
import { applyPaymentSucceeded, attachCheckout, beginFunding } from '@/modules/payments/service';
import { db } from './helpers';

/** Pay for an accepted errand the way a verified provider confirmation does (sandbox provider key). */
export async function fund(customerId: string, errandId: string) {
  const { intent } = await beginFunding(db(), { customerId, errandId, provider: 'sandbox-pay' });
  await attachCheckout(db(), intent.id, { providerRef: `sandbox-${intent.id}`, checkoutUrl: `/pay/sandbox?i=${intent.id}` });
  const r = await asSystem(db(), 'test fund', (tx) => applyPaymentSucceeded(tx, { intentId: intent.id, providerRef: `sandbox-${intent.id}`, amount: { amountMinor: intent.amountMinor, currency: intent.currency } }));
  return { intent, ...r };
}
