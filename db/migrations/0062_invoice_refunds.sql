ALTER TABLE "business_invoice_payments" ADD COLUMN "refund_sent_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "business_invoice_payments" ADD COLUMN "refund_provider_ref" text;--> statement-breakpoint
ALTER TABLE "business_invoice_payments" ADD COLUMN "refund_failure_reason" text;--> statement-breakpoint
ALTER TABLE "business_invoice_payments" ADD COLUMN "refunded_via" text;--> statement-breakpoint
CREATE INDEX "business_invoice_payments_refunds" ON "business_invoice_payments" USING btree ("status") WHERE status in ('refund_due', 'refund_pending', 'refund_failed');