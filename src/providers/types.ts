/**
 * Provider adapter contracts (docs/architecture/05-adapters.md).
 * Domain modules depend on these types only — never on a concrete adapter.
 * Payment / payout / maps contracts are added in the stages that first use them.
 */
export type ProviderMode = 'live' | 'sandbox';

export interface ProviderContext {
  market: { id: string | null; code: string; currency: string; minorUnit: number; timezone: string; locale: string };
  mode: ProviderMode;
}

export type WebhookRequest = { rawBody: string; headers: Headers };
export type WebhookResult<E> =
  | { valid: true; eventId: string; eventType: string; events: E[] }
  | { valid: false; reason: string };

// ── SMS ──────────────────────────────────────────────────────────────────────
export interface SmsProvider {
  readonly key: string;
  readonly sandbox: boolean;
  send(ctx: ProviderContext, m: { toE164: string; body: string; purpose: 'otp' | 'transactional' }): Promise<{ providerRef: string }>;
}

// ── Email (docs/architecture/27) ──────────────────────────────────────────────
export interface EmailProvider {
  readonly key: string;
  readonly sandbox: boolean;
  send(m: { to: string; subject: string; text: string; html: string }): Promise<{ providerRef: string }>;
}

// ── KYC ──────────────────────────────────────────────────────────────────────
export type KycLaunch =
  | { kind: 'url'; url: string }
  | { kind: 'sumsub_sdk'; token: string }
  | { kind: 'dojah_widget'; config: { appId: string; publicKey: string; widgetId: string; referenceId: string } };

export type KycCheck = { kind: 'id_document' | 'id_number' | 'liveness' | 'face_match'; passed: boolean };
export type KycDocumentType = 'nin' | 'passport' | 'drivers_licence' | 'national_id' | 'other';

export type NormalizedKycResult = {
  status: 'submitted' | 'approved' | 'rejected' | 'needs_resubmission';
  checks: KycCheck[];
  documentType?: KycDocumentType;
  /** Hashed immediately by the KYC service; never persisted raw. */
  idNumber?: string;
  nameOnDocument?: string;
  /** ISO date (YYYY-MM-DD); used once to compute age, not stored. */
  dateOfBirth?: string;
  reasons?: string[];
};

export type KycEvent = {
  /** Our kyc_verifications.id when the provider echoes it back, else null. */
  verificationId: string | null;
  /** Our user id (Sumsub externalUserId) when available. */
  userId: string | null;
  providerRef: string | null;
  result: NormalizedKycResult;
};

export interface KycProvider {
  readonly key: string;
  readonly sandbox: boolean;
  startSession(ctx: ProviderContext, u: { verificationId: string; userId: string; phoneE164: string; level: string; locale: string; returnUrl: string }):
    Promise<{ providerRef: string | null; launch: KycLaunch }>;
  verifyWebhook(req: WebhookRequest): Promise<WebhookResult<KycEvent>>;
}

// ── Object storage (images: errand photos, chat photos, later proofs/receipts) ──
export interface ObjectStore {
  readonly key: string;
  readonly sandbox: boolean;
  put(path: string, bytes: Uint8Array, contentType: string): Promise<void>;
  get(path: string): Promise<{ bytes: Uint8Array; contentType: string } | null>;
  /** Delete an object. Deleting one that isn't there is not an error. */
  delete(path: string): Promise<void>;
  /** Short-lived URL for direct download, when the backend supports it. */
  signedUrl?(path: string, ttlSeconds: number): Promise<string | null>;
}

// ── Web push ──────────────────────────────────────────────────────────────────
export type PushTarget = { endpoint: string; p256dh: string; auth: string };
export interface PushProvider {
  readonly key: string;
  readonly sandbox: boolean;
  send(target: PushTarget, payload: { title: string; body: string; url: string; tag?: string }): Promise<{ ok: true } | { ok: false; gone: boolean; error: string }>;
}

// ── Payments (Stage 6) ───────────────────────────────────────────────────────
export type Money = { amountMinor: bigint; currency: string };

export interface PaymentCapabilities {
  checkout: 'redirect';
  /** Can we ask the provider for the true status of a payment (verify after a webhook or redirect)? */
  statusQuery: boolean;
  partialRefunds: boolean;
  /** false → refunds are done by an admin in the provider's back office (`manual_required`). */
  refundsViaApi: boolean;
}

export type NormalizedPayment = {
  intentId: string; providerRef: string; status: 'pending' | 'succeeded' | 'failed'; amount: Money; fee?: Money; reason?: string;
};

export type PaymentEvent =
  | { type: 'payment.succeeded'; intentId: string; providerRef: string; amount: Money; fee?: Money }
  | { type: 'payment.failed'; intentId: string; providerRef: string; reason?: string }
  | { type: 'refund.succeeded' | 'refund.failed'; refundId: string | null; paymentRef: string; providerRef: string; amount: Money; reason?: string }
  /** Automated payouts report back on the same webhook (Paystack Transfers). */
  | { type: 'payout.paid' | 'payout.failed' | 'payout.reversed'; payoutId: string; providerRef: string; reason?: string }
  /** The customer disputed the card payment with their bank. */
  | { type: 'chargeback.opened'; chargebackRef: string; paymentRef: string; amount: Money }
  | { type: 'ignored'; raw: string };

export interface PaymentProvider {
  readonly key: string;
  readonly sandbox: boolean;
  readonly capabilities: PaymentCapabilities;
  createCheckout(ctx: ProviderContext, input: {
    intentId: string; amount: Money; customer: { id: string; phoneE164: string; email: string | null }; returnUrl: string; description: string;
    /** Ways to pay offered at checkout, where the provider lets us choose (invoices: card or bank link). Absent: the provider's default. */
    methods?: ('card' | 'bank')[];
  }): Promise<{ providerRef: string; checkoutUrl: string }>;
  /** Provider truth. Only called when `capabilities.statusQuery`. */
  getPayment(ctx: ProviderContext, intentId: string): Promise<NormalizedPayment>;
  refund(ctx: ProviderContext, input: { paymentRef: string; refundId: string; amount: Money; reason: string }):
    Promise<{ status: 'pending' | 'succeeded' | 'manual_required'; providerRef: string | null }>;
  verifyWebhook(req: WebhookRequest): Promise<WebhookResult<PaymentEvent>>;
  /** Successful payments in a time range, for daily reconciliation. Absent when the provider can't list them. */
  listSettled?(ctx: ProviderContext, range: { from: Date; to: Date }): Promise<{ intentId: string; amount: Money }[]>;
}

// ── Payouts (Stage 6, milestone 2) ───────────────────────────────────────────
export type BatchItem = { payoutId: string; beneficiaryName: string; bankName: string; bankCode: string | null; branchCode: string | null; accountNumber: string; amount: Money };

export interface PayoutProvider {
  readonly key: string;
  readonly sandbox: boolean;
  /** automated: we send each transfer by API (NG). batch_file: an admin uploads a bank file (VC). */
  readonly mode: 'automated' | 'batch_file';
  /** Banks to pick from; [] means the Runner types the bank name. */
  listBanks(ctx: ProviderContext): Promise<{ code: string; name: string }[]>;
  /** Account-name enquiry (NG). Absent when the rail has none. */
  resolveAccount?(ctx: ProviderContext, a: { bankCode: string; accountNumber: string }): Promise<{ accountName: string }>;
  registerRecipient?(ctx: ProviderContext, a: { name: string; bankCode: string; accountNumber: string }): Promise<{ recipientRef: string }>;
  initiate?(ctx: ProviderContext, p: { payoutId: string; recipientRef: string; amount: Money; narration: string }):
    Promise<{ providerRef: string | null; status: 'processing' | 'paid' | 'failed'; reason?: string }>;
  buildBatchFile?(ctx: ProviderContext, b: { batchId: string; items: BatchItem[] }): Promise<{ filename: string; contentType: string; bytes: Uint8Array }>;
}
