-- Receipts and email (docs/architecture/25): privileges and integrity. Server-only tables.
revoke all on public.receipts_sent, public.market_billing from anon, authenticated;
--> statement-breakpoint
alter table public.receipts_sent enable row level security;
--> statement-breakpoint
alter table public.market_billing enable row level security;
--> statement-breakpoint
alter table public.receipts_sent add constraint receipts_sent_kind check (kind in ('payment', 'refund'));
--> statement-breakpoint
create trigger receipts_sent_frozen before update or delete on public.receipts_sent for each row execute function app.forbid_change();
--> statement-breakpoint
alter table public.market_billing add constraint market_billing_text check (
  char_length(trim(payee_name)) between 2 and 100 and char_length(trim(bank_details)) between 5 and 500
);
--> statement-breakpoint
-- Only receipts and invoices ('money') are emailed, so that's all there is to switch off.
alter table public.notification_preferences add constraint notification_preferences_email check (email_off <@ array['money']::text[]);
