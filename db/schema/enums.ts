import { pgEnum } from 'drizzle-orm/pg-core';

export const marketStatus = pgEnum('market_status', ['draft', 'active', 'paused']);
export const userStatus = pgEnum('user_status', ['active', 'suspended', 'banned', 'deleted']);
/** `driver` and `business_member` are reserved for Phase 2 (no code paths grant them yet). */
export const appRole = pgEnum('app_role', ['customer', 'runner', 'admin', 'driver', 'business_member']);
export const roleStatus = pgEnum('role_status', ['active', 'revoked']);
export const pricingControl = pgEnum('pricing_control', ['customer_fixed', 'runner_offers', 'both', 'platform_set']);
export const runnerKycStatus = pgEnum('runner_kyc_status', [
  'not_started', // no verification yet
  'pending', // with the provider
  'in_review', // provider finished; waiting for admin
  'resubmission_required',
  'approved',
  'rejected',
]);
export const kycVerificationStatus = pgEnum('kyc_verification_status', [
  'created',
  'submitted',
  'provider_approved',
  'provider_rejected',
  'needs_resubmission',
  'admin_approved',
  'admin_rejected',
  'cancelled',
]);
export const vehicleType = pgEnum('vehicle_type', ['none', 'bicycle', 'motorbike', 'car']);
export const availability = pgEnum('availability', ['offline', 'online']);
export const webhookStatus = pgEnum('webhook_status', ['received', 'processed', 'ignored', 'failed']);

// ── Stage 4: marketplace ─────────────────────────────────────────────────────
export const errandStatus = pgEnum('errand_status', [
  'draft', 'open', 'offer_accepted', 'funded', 'in_progress', 'completed_pending_confirmation', 'confirmed', 'paid_out',
  'cancelled', 'disputed', 'refunded', 'expired',
]);
export const errandReviewState = pgEnum('errand_review_state', ['none', 'pending_review', 'cleared', 'rejected']);
export const pricingMode = pgEnum('pricing_mode', ['fixed', 'offers']);
export const timeWindowKind = pgEnum('time_window_kind', ['asap', 'by_time']);
export const stopKind = pgEnum('stop_kind', ['pickup', 'purchase', 'collect', 'dropoff']);
export const pinSource = pgEnum('pin_source', ['area_center', 'device', 'map']);
export const offerKind = pgEnum('offer_kind', ['accept_price', 'counter_offer']);
export const offerStatus = pgEnum('offer_status', ['pending', 'accepted', 'withdrawn', 'declined', 'expired', 'superseded']);
export const actorType = pgEnum('actor_type', ['customer', 'runner', 'admin', 'system', 'provider']);
export const mediaKind = pgEnum('media_kind', ['errand_reference', 'message_photo', 'proof', 'receipt', 'avatar', 'message_audio']);
export const prohibitedAction = pgEnum('prohibited_action', ['block', 'review']);
export const conversationStatus = pgEnum('conversation_status', ['open', 'read_only']);
export const deliveryChannel = pgEnum('delivery_channel', ['push', 'sms', 'email']);
export const deliveryStatus = pgEnum('delivery_status', ['queued', 'sent', 'failed', 'skipped']);
export const reportStatus = pgEnum('report_status', ['open', 'actioned', 'dismissed']);
export const supportStatus = pgEnum('support_status', ['open', 'resolved']);
export const supportTopic = pgEnum('support_topic', ['errand', 'payment', 'payout', 'account', 'safety', 'other']);

// ── Stage 5: fulfilment ──────────────────────────────────────────────────────
export const disputeStatus = pgEnum('dispute_status', ['open', 'resolved']);
export const disputeOutcome = pgEnum('dispute_outcome', ['release_runner', 'refund_customer']);
export const partyRole = pgEnum('party_role', ['customer', 'runner']);

// ── Stage 6: payments + ledger ───────────────────────────────────────────────
export const paymentPurpose = pgEnum('payment_purpose', ['escrow_funding', 'topup', 'tip']);
export const paymentStatus = pgEnum('payment_status', ['created', 'pending', 'succeeded', 'failed', 'expired']);
export const refundStatus = pgEnum('refund_status', ['requested', 'pending', 'succeeded', 'failed', 'manual_required']);
export const ledgerAccountType = pgEnum('ledger_account_type', ['asset', 'liability', 'revenue', 'expense']);
export const ledgerSide = pgEnum('ledger_side', ['debit', 'credit']);
export const payoutStatus = pgEnum('payout_status', ['pending', 'in_batch', 'processing', 'paid', 'failed', 'reversed']);
export const payoutBatchStatus = pgEnum('payout_batch_status', ['draft', 'approved', 'exported', 'submitted', 'settled', 'partially_settled', 'cancelled']);
export const payoutAccountStatus = pgEnum('payout_account_status', ['active', 'replaced']);
export const topupStatus = pgEnum('topup_status', ['requested', 'approved', 'paid', 'declined', 'cancelled']);
/** `refunded`: a paid tip the customer's bank took back (a lost chargeback). */
export const tipStatus = pgEnum('tip_status', ['pending', 'paid', 'cancelled', 'refunded']);
export const chargebackStatus = pgEnum('chargeback_status', ['open', 'won', 'lost']);
export const reconIssueStatus = pgEnum('recon_issue_status', ['open', 'resolved']);

// ── Safety (docs/architecture/15) ────────────────────────────────────────────
export const safetyAlertKind = pgEnum('safety_alert_kind', ['sos', 'missed_check_in']);
export const safetyAlertStatus = pgEnum('safety_alert_status', ['open', 'acknowledged', 'resolved']);
export const businessRole = pgEnum('business_role', ['admin', 'poster', 'viewer']);
export const businessStatus = pgEnum('business_status', ['active', 'closed']);
export const invoiceStatus = pgEnum('invoice_status', ['open', 'paid']);
export const scheduleStatus = pgEnum('schedule_status', ['active', 'paused', 'ended']);
