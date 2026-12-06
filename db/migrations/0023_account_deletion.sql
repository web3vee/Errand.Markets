ALTER TABLE "users" DROP CONSTRAINT "users_phone_or_email";--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "deleted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "auth_erased_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_phone_or_email" CHECK ("users"."phone_e164" is not null or "users"."email" is not null or "users"."status" = 'deleted');--> statement-breakpoint
-- A deleted account stays deleted: its status and personal details can't be set again (by any role,
-- including a session that was still open when the account was deleted). Only the identity-erasure
-- marker may still be recorded.
create or replace function app.deleted_user_frozen() returns trigger language plpgsql as $$
begin
  if old.status = 'deleted' and (
       new.status is distinct from old.status or new.phone_e164 is not null or new.email is not null
       or new.display_name is not null or new.deleted_at is distinct from old.deleted_at
       or new.market_id is distinct from old.market_id) then
    raise exception 'account is deleted' using errcode = 'insufficient_privilege';
  end if;
  if new.status = 'deleted' and old.status <> 'deleted' and (new.phone_e164 is not null or new.email is not null or new.display_name is not null or new.deleted_at is null) then
    raise exception 'a deleted account must have its personal details cleared' using errcode = 'check_violation';
  end if;
  return new;
end $$;
--> statement-breakpoint
create trigger users_deleted_frozen before update on public.users for each row execute function app.deleted_user_frozen();
