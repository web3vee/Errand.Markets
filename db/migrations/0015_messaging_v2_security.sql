-- Messaging v2 security: help-desk (support) threads, voice notes, typing heartbeats.
-- Clients only read; every write goes through server use cases that check participation first.

-- ── Who can see a support thread: the user who opened it, or support staff for its market ───────
create or replace function app.can_see_support_thread(t uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from support_threads x where x.id = t
      and (x.user_id = auth.uid() or app.is_admin_for(x.market_id, 'support'))
  )
$$;
--> statement-breakpoint
grant execute on function app.can_see_support_thread(uuid) to authenticated;
--> statement-breakpoint

-- ── Privileges + RLS ──────────────────────────────────────────────────────────────────────────
revoke all on public.support_threads, public.support_messages from anon, authenticated;
--> statement-breakpoint
grant select on public.support_threads, public.support_messages to authenticated;
--> statement-breakpoint
alter table public.support_threads enable row level security;
--> statement-breakpoint
alter table public.support_messages enable row level security;
--> statement-breakpoint
create policy support_threads_read on public.support_threads for select to authenticated
  using (user_id = auth.uid() or app.is_admin_for(market_id, 'support'));
--> statement-breakpoint
create policy support_messages_read on public.support_messages for select to authenticated
  using (app.can_see_support_thread(thread_id));
--> statement-breakpoint

-- Media attached to a support thread is visible to the thread's user and support staff.
drop policy media_read on public.media;
--> statement-breakpoint
create policy media_read on public.media for select to authenticated using (
  owner_id = auth.uid()
  or (errand_id is not null and app.can_see_errand(errand_id))
  or (conversation_id is not null and app.is_conversation_participant(conversation_id))
  or (support_thread_id is not null and app.can_see_support_thread(support_thread_id))
);
--> statement-breakpoint

-- ── Integrity ─────────────────────────────────────────────────────────────────────────────────
create trigger support_messages_append_only before update or delete on public.support_messages for each row execute function app.forbid_change();
--> statement-breakpoint
alter table public.media add constraint media_audio_duration check (
  (kind::text = 'message_audio') = (duration_ms is not null) and (duration_ms is null or duration_ms between 1 and 180000)
);
--> statement-breakpoint
alter table public.media add constraint media_single_parent check (num_nonnulls(errand_id, conversation_id, support_thread_id) <= 1);
--> statement-breakpoint
alter table public.support_messages add constraint support_messages_fk_media foreign key (media_id) references public.media(id);
