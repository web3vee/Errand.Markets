/**
 * The one place an errand's quote is assembled from market config + fee schedule. Pure, so it runs
 * on the server, in client components (live price summary) and inside payment transactions alike.
 */
import { quote, type FeeSchedule, type Quote, type RoundingMode, type TaxRule } from './quote';

export type PricingContext = { currency: string; minorUnit: number; rounding: RoundingMode };

/** Pricing context from a market record (currency + minor unit + rounding all come from config). */
export const pricingContextOf = (market: { currency: { code: string; minorUnit: number }; roundingMode: RoundingMode }): PricingContext => ({
  currency: market.currency.code, minorUnit: market.currency.minorUnit, rounding: market.roundingMode,
});

/**
 * Tax rules applied to quotes. Every launch market is at 0% and tax_rules rows are not loaded yet,
 * so this is empty; wiring per-market tax rules in later changes only this function's callers.
 */
export const LAUNCH_TAX_RULES: TaxRule[] = [];

export function quoteErrand(ctx: PricingContext, input: { priceMinor: bigint; itemEstimateMinor: bigint }, fees: FeeSchedule, taxRules: TaxRule[] = LAUNCH_TAX_RULES): Quote {
  return quote({ ...ctx, errandFeeMinor: input.priceMinor, itemEstimateMinor: input.itemEstimateMinor, fees, taxRules });
}

/** What the customer pays into escrow (errand price + service fee + item estimate). */
export const customerTotalMinor = (ctx: PricingContext, input: { priceMinor: bigint; itemEstimateMinor: bigint }, fees: FeeSchedule) =>
  quoteErrand(ctx, input, fees).customerTotalMinor;

/** What the Runner takes home for the errand itself (items are reimbursed separately). */
export const runnerTakeHomeMinor = (ctx: PricingContext, priceMinor: bigint, fees: FeeSchedule) =>
  quoteErrand(ctx, { priceMinor, itemEstimateMinor: 0n }, fees).runnerEarningsMinor;

/** Fee-schedule row (any source) → the shape the pricing domain expects. */
export const toFeeSchedule = (row: FeeSchedule & Record<string, unknown>): FeeSchedule => ({
  id: row.id, commissionBps: row.commissionBps, serviceFeeBps: row.serviceFeeBps, serviceFeeFixedMinor: row.serviceFeeFixedMinor,
  serviceFeeMinMinor: row.serviceFeeMinMinor, serviceFeeMaxMinor: row.serviceFeeMaxMinor,
});
