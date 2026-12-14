CREATE TYPE "public"."invoice_status" AS ENUM('open', 'paid');--> statement-breakpoint
CREATE TABLE "business_invoice_items" (
	"invoice_id" uuid NOT NULL,
	"ledger_transaction_id" uuid NOT NULL,
	"errand_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"amount_minor" bigint NOT NULL,
	"at" timestamp with time zone NOT NULL,
	CONSTRAINT "business_invoice_items_ledger_transaction_id_unique" UNIQUE("ledger_transaction_id")
);
--> statement-breakpoint
CREATE TABLE "business_invoices" (
	"id" uuid PRIMARY KEY NOT NULL,
	"business_id" uuid NOT NULL,
	"market_id" uuid NOT NULL,
	"number" text NOT NULL,
	"period" char(7) NOT NULL,
	"amount_minor" bigint NOT NULL,
	"currency" char(3) NOT NULL,
	"status" "invoice_status" DEFAULT 'open' NOT NULL,
	"issued_at" timestamp with time zone NOT NULL,
	"due_at" timestamp with time zone NOT NULL,
	"paid_at" timestamp with time zone,
	"paid_reference" text,
	"marked_paid_by" uuid,
	"overdue_notified_at" timestamp with time zone,
	CONSTRAINT "business_invoices_number_unique" UNIQUE("number")
);
--> statement-breakpoint
ALTER TABLE "business_accounts" ADD COLUMN "billing" text DEFAULT 'card' NOT NULL;--> statement-breakpoint
ALTER TABLE "business_accounts" ADD COLUMN "credit_limit_minor" bigint;--> statement-breakpoint
ALTER TABLE "business_accounts" ADD COLUMN "terms_days" smallint;--> statement-breakpoint
ALTER TABLE "business_accounts" ADD COLUMN "billing_set_by" uuid;--> statement-breakpoint
ALTER TABLE "business_accounts" ADD COLUMN "billing_set_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "business_invoice_items" ADD CONSTRAINT "business_invoice_items_invoice_id_business_invoices_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "public"."business_invoices"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "business_invoices" ADD CONSTRAINT "business_invoices_business_id_business_accounts_id_fk" FOREIGN KEY ("business_id") REFERENCES "public"."business_accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "business_invoices" ADD CONSTRAINT "business_invoices_market_id_markets_id_fk" FOREIGN KEY ("market_id") REFERENCES "public"."markets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "business_invoices" ADD CONSTRAINT "business_invoices_marked_paid_by_users_id_fk" FOREIGN KEY ("marked_paid_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "business_invoice_items_invoice" ON "business_invoice_items" USING btree ("invoice_id");--> statement-breakpoint
CREATE UNIQUE INDEX "business_invoices_period" ON "business_invoices" USING btree ("business_id","period");--> statement-breakpoint
CREATE INDEX "business_invoices_open" ON "business_invoices" USING btree ("status","due_at");--> statement-breakpoint
ALTER TABLE "business_accounts" ADD CONSTRAINT "business_accounts_billing_set_by_users_id_fk" FOREIGN KEY ("billing_set_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;