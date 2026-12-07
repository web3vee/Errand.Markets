ALTER TABLE "refunds" ADD COLUMN "manual_reference" text;--> statement-breakpoint
-- A refund confirmed by hand must say how (bank transfer or provider-dashboard reference); nothing else sets it.
alter table public.refunds add constraint refunds_manual_reference_shape check (
  manual_reference is null or (status = 'succeeded' and length(btrim(manual_reference)) between 3 and 100)
);
