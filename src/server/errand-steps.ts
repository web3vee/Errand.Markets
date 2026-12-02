import 'server-only';
import { acceptErrand, createErrand, publishDraft, type CreateErrandInput } from '@/modules/errands/service';
import {
  cancelByCustomer, completeErrand, confirmErrand, raiseDispute, rateErrand, resolveDispute, startErrand, withdrawByRunner, type DisputeOutcome,
} from '@/modules/errands/fulfilment';
import { declineTopup, requestTopup } from '@/modules/payments/service';
import { defaultDb } from './context';
import { sendRefunds } from './payments';
import { payRunnerIfAutomated } from './payouts';
import { namesOf, onAccepted, onDispute, onDisputeResolved, onErrandPublished, onFulfilment, onRated, onTopup } from './workflows';

/**
 * Errand use cases as the app calls them: one domain step (which commits its own transaction), then
 * what has to happen after commit, in order: refunds to the provider, notifications, automated payouts.
 * Route handlers and server actions validate input, call one of these, and map domain errors to UI.
 * Domain errors (ErrandError, PaymentError) propagate unchanged.
 */

// ── Posting ──────────────────────────────────────────────────────────────────
export async function postErrand(input: CreateErrandInput) {
  const outcome = await createErrand(defaultDb(), input);
  if (outcome.status === 'open') await onErrandPublished(outcome.errandId);
  return outcome;
}

export async function publishErrandDraft(customerId: string, errandId: string) {
  const r = await publishDraft(defaultDb(), customerId, errandId);
  if (!r.heldForReview) await onErrandPublished(errandId);
  return r;
}

// ── Matching ─────────────────────────────────────────────────────────────────
export async function acceptErrandAsRunner(runner: { id: string; displayName: string | null }, errandId: string, seenPriceMinor: bigint) {
  const result = await acceptErrand(defaultDb(), runner.id, errandId, seenPriceMinor);
  await onAccepted(result, runner.displayName ?? '');
  return result;
}

// ── Fulfilment ───────────────────────────────────────────────────────────────
export async function startErrandStep(runnerId: string, errandId: string) {
  const f = await startErrand(defaultDb(), runnerId, errandId);
  await onFulfilment('started', f, await namesOf(f));
}

export async function completeErrandStep(runnerId: string, errandId: string, input: Parameters<typeof completeErrand>[3]) {
  const f = await completeErrand(defaultDb(), runnerId, errandId, input);
  await onFulfilment('completed', f, await namesOf(f));
}

export async function confirmErrandStep(customerId: string, errandId: string) {
  const f = await confirmErrand(defaultDb(), customerId, errandId);
  await sendRefunds(f.refundIds);
  await onFulfilment('confirmed', f, await namesOf(f));
  await payRunnerIfAutomated(f.runnerId, f.marketId);
}

export async function cancelErrandStep(customerId: string, errandId: string) {
  const f = await cancelByCustomer(defaultDb(), customerId, errandId, null);
  await sendRefunds(f.refundIds);
  if (f.wasAccepted) await onFulfilment('cancelled', f, await namesOf(f));
  if (f.feeMinor > 0n) await payRunnerIfAutomated(f.runnerId, f.marketId); // cancellation fee owed to the Runner
}

export async function withdrawErrandStep(runnerId: string, errandId: string) {
  const f = await withdrawByRunner(defaultDb(), runnerId, errandId);
  await onFulfilment(f.afterPayment ? 'withdrew_paid' : 'withdrew', f, await namesOf(f));
}

// ── Disputes & ratings ───────────────────────────────────────────────────────
export async function raiseDisputeStep(userId: string, errandId: string, input: { reasonCode: string; details: string }) {
  await onDispute(await raiseDispute(defaultDb(), userId, errandId, input));
}

export async function resolveDisputeStep(input: { adminId: string; adminScope: 'all' | string[]; disputeId: string; outcome: DisputeOutcome; note: string }) {
  const r = await resolveDispute(defaultDb(), input);
  await sendRefunds(r.refundIds);
  await onDisputeResolved(r);
  if (r.outcome === 'release_runner') await payRunnerIfAutomated(r.runnerId, r.marketId);
}

export async function rateErrandStep(raterId: string, errandId: string, input: { stars: number; comment: string }) {
  await onRated(await rateErrand(defaultDb(), raterId, errandId, input));
}

// ── Item top-ups (Q17/Q18) ───────────────────────────────────────────────────
export async function requestTopupStep(runnerId: string, errandId: string, input: { amountMinor: bigint; note: string }) {
  const r = await requestTopup(defaultDb(), runnerId, errandId, input);
  await onTopup('requested', { ...r, amountMinor: input.amountMinor });
}

export async function declineTopupStep(customerId: string, topupId: string) {
  await onTopup('declined', await declineTopup(defaultDb(), customerId, topupId));
}
