CREATE TABLE "business_invoice_payments" (
	"id" uuid PRIMARY KEY NOT NULL,
	"invoice_id" uuid NOT NULL,
	"business_id" uuid NOT NULL,
	"market_id" uuid NOT NULL,
	"payer_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"provider_ref" text,
	"amount_minor" bigint NOT NULL,
	"currency" char(3) NOT NULL,
	"status" text DEFAULT 'created' NOT NULL,
	"checkout_url" text,
	"provider_fee_minor" bigint,
	"received_minor" bigint,
	"failure_reason" text,
	"succeeded_at" timestamp with time zone,
	"refund_reference" text,
	"refunded_by" uuid,
	"refunded_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "business_invoices" ADD COLUMN "paid_via" text;--> statement-breakpoint
ALTER TABLE "business_invoices" ADD COLUMN "payment_id" uuid;--> statement-breakpoint
ALTER TABLE "business_invoice_payments" ADD CONSTRAINT "business_invoice_payments_invoice_id_business_invoices_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "public"."business_invoices"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "business_invoice_payments" ADD CONSTRAINT "business_invoice_payments_business_id_business_accounts_id_fk" FOREIGN KEY ("business_id") REFERENCES "public"."business_accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "business_invoice_payments" ADD CONSTRAINT "business_invoice_payments_market_id_markets_id_fk" FOREIGN KEY ("market_id") REFERENCES "public"."markets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "business_invoice_payments" ADD CONSTRAINT "business_invoice_payments_payer_id_users_id_fk" FOREIGN KEY ("payer_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "business_invoice_payments" ADD CONSTRAINT "business_invoice_payments_refunded_by_users_id_fk" FOREIGN KEY ("refunded_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "business_invoice_payments_invoice" ON "business_invoice_payments" USING btree ("invoice_id");--> statement-breakpoint
CREATE UNIQUE INDEX "business_invoice_payments_one_live" ON "business_invoice_payments" USING btree ("invoice_id") WHERE status in ('created', 'pending', 'succeeded');