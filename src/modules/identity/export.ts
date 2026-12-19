import { sql, type SQL } from 'drizzle-orm';
import { asSystem, type Db, type Tx } from '../../../db/client';

/**
 * "Download my data" (docs/architecture/14): everything the platform holds about one person, as JSON.
 *
 * What's included is what is *about them or theirs*: their profile, the errands they posted (in full),
 * the errands they ran (without the customer's addresses or contact numbers, which are the customer's),
 * messages they sent, their support conversations, ratings they gave and the ones they received once
 * revealed (blind ratings stay blind), payments, refunds, payouts, bank details (last 4 digits only),
 * identity checks (status only), notifications, the files they uploaded (details, not the files), the
 * live locations they shared as a Runner and the safety alerts they raised (docs/architecture/15).
 * Staff notes and other people's personal details are left out. Money is in minor units, as text.
 */
export const EXPORT_FORMAT_VERSION = 1;

const rows = async (tx: Tx, q: SQL) => (await tx.execute(q)) as unknown as Record<string, unknown>[];

export async function exportAccountData(db: Db, userId: string, now = new Date()) {
  return asSystem(db, 'identity.exportAccountData (self-service, caller verified session)', async (tx) => {
    const [profile] = await rows(tx, sql`select u.id, m.code as market, u.phone_e164 as phone, u.email, u.display_name as name, u.avatar_media_id as profile_photo_upload_id, u.locale,
      u.status, u.created_at from users u join markets m on m.id = u.market_id where u.id = ${userId}`);
    if (!profile) return null;
    const uid = sql`${userId}::uuid`;
    return {
      format: 'errand.markets/account-export',
      version: EXPORT_FORMAT_VERSION,
      exportedAt: now.toISOString(),
      profile,
      roles: await rows(tx, sql`select role, status, granted_at from user_roles where user_id = ${uid} order by granted_at`),
      runnerProfile: (await rows(tx, sql`select kyc_status, kyc_approved_at, strikes, availability, vehicle, bio,
        emergency_contact_name, emergency_contact_phone, created_at,
        (select coalesce(json_agg(a.slug order by a.sort), '[]'::json) from runner_service_areas r join service_areas a on a.id = r.service_area_id where r.user_id = ${uid}) as service_areas,
        (select coalesce(json_agg(c.key order by c.sort), '[]'::json) from runner_skills k join errand_categories c on c.id = k.category_id where k.user_id = ${uid}) as skills
        from runner_profiles where user_id = ${uid}`))[0] ?? null,
      identityChecks: await rows(tx, sql`select id, provider, level, status, review_reason_code, submitted_at, reviewed_at, created_at
        from kyc_verifications where user_id = ${uid} order by created_at`),
      errandsPosted: await rows(tx, sql`select e.id, c.key as category, e.title, e.description, e.status, e.currency,
        e.price_minor::text, e.requires_purchase, e.item_estimate_minor::text, e.item_actual_minor::text,
        e.created_at, e.published_at, e.accepted_at, e.funded_at, e.completed_at, e.confirmed_at, e.cancelled_at, e.cancel_reason_code,
        (select coalesce(json_agg(json_build_object('name', i.name, 'qty', i.qty, 'estUnitPriceMinor', i.est_unit_price_minor::text, 'notes', i.notes)), '[]'::json)
          from errand_items i where i.errand_id = e.id) as items,
        (select coalesce(json_agg(json_build_object('seq', s.seq, 'kind', s.kind, 'landmark', p.landmark, 'address', p.address_text,
            'lat', p.lat, 'lng', p.lng, 'contactName', p.contact_name, 'contactPhone', p.contact_phone_e164, 'instructions', s.instructions) order by s.seq), '[]'::json)
          from errand_stops s join places p on p.id = s.place_id where s.errand_id = e.id) as stops
        from errands e join errand_categories c on c.id = e.category_id where e.customer_id = ${uid} order by e.created_at`),
      errandsRun: await rows(tx, sql`select e.id, c.key as category, e.title, e.status, e.currency, e.price_minor::text,
        e.item_actual_minor::text, e.accepted_at, e.started_at, e.completed_at, e.confirmed_at, e.cancelled_at
        from errands e join errand_categories c on c.id = e.category_id where e.runner_id = ${uid} order by e.accepted_at`),
      messagesSent: await rows(tx, sql`select m.id, c.errand_id, m.body, m.media_id, m.created_at
        from messages m join conversations c on c.id = m.conversation_id where m.sender_id = ${uid} order by m.created_at`),
      supportConversations: await rows(tx, sql`select t.id, t.topic, t.errand_id, t.status, t.created_at, t.resolved_at,
        (select coalesce(json_agg(json_build_object('fromStaff', s.from_staff, 'body', s.body, 'mediaId', s.media_id, 'at', s.created_at) order by s.created_at), '[]'::json)
          from support_messages s where s.thread_id = t.id) as messages
        from support_threads t where t.user_id = ${uid} order by t.created_at`),
      ratingsGiven: await rows(tx, sql`select errand_id, rater_role as your_role, stars, comment, created_at from ratings where rater_id = ${uid} order by created_at`),
      ratingsReceived: await rows(tx, sql`select errand_id, rater_role as from_role, stars, comment, created_at from ratings
        where ratee_id = ${uid} and app.rating_revealed(id) order by created_at`),
      disputesRaised: await rows(tx, sql`select errand_id, raised_role, reason_code, details, status, outcome, created_at, resolved_at
        from disputes where raised_by = ${uid} order by created_at`),
      safetyAlertsRaised: await rows(tx, sql`select errand_id, raised_role as your_role, note, lat, lng, status, created_at, acknowledged_at, resolved_at
        from safety_alerts where raised_by = ${uid} order by created_at`),
      locationsShared: await rows(tx, sql`select errand_id, lat, lng, accuracy_m, recorded_at from errand_locations where runner_id = ${uid} order by recorded_at`),
      savedRunners: await rows(tx, sql`select runner_id, created_at as saved_at from favourite_runners where customer_id = ${uid} order by created_at`),
      // Saved places (docs/architecture/31).
      savedPlaces: await rows(tx, sql`select sp.label, a.slug as area, sp.lat, sp.lng, sp.pin_source, sp.landmark, sp.contact_name, sp.contact_phone_e164,
        sp.created_at, sp.updated_at, sp.last_used_at from saved_places sp join service_areas a on a.id = sp.service_area_id where sp.user_id = ${uid} order by sp.created_at`),
      scheduledErrands: await rows(tx, sql`select id, title, kind, weekdays, local_time, until_date, first_run_at, next_run_at, status, runs, created_at
        from errand_schedules where customer_id = ${uid} order by created_at`),
      businessAccounts: await rows(tx, sql`select b.id, b.name, m.role, m.created_at as joined_at, b.status from business_members m
        join business_accounts b on b.id = m.business_id where m.user_id = ${uid} order by m.created_at`),
      reportsFiled: await rows(tx, sql`select subject_type, reason_code, details, status, created_at from reports where reporter_id = ${uid} order by created_at`),
      payments: await rows(tx, sql`select id, errand_id, purpose, provider, amount_minor::text, currency, status, created_at, succeeded_at
        from payment_intents where customer_id = ${uid} order by created_at`),
      refunds: await rows(tx, sql`select r.id, r.errand_id, r.amount_minor::text, r.currency, r.reason_code, r.status, r.created_at, r.settled_at
        from refunds r join errands e on e.id = r.errand_id where e.customer_id = ${uid} order by r.created_at`),
      tipsGiven: await rows(tx, sql`select errand_id, amount_minor::text, currency, note, status, created_at, paid_at from errand_tips where customer_id = ${uid} order by created_at`),
      tipsReceived: await rows(tx, sql`select errand_id, amount_minor::text, currency, note, paid_at from errand_tips where runner_id = ${uid} and status = 'paid' order by paid_at`),
      // Promo codes and invites (docs/architecture/25). Other people are referred to by id only.
      inviteCode: await rows(tx, sql`select code, created_at from referral_codes where user_id = ${uid}`),
      invitedBy: await rows(tx, sql`select referrer_id, created_at, customer_rewarded_at from referrals where referred_id = ${uid}`),
      invited: await rows(tx, sql`select referred_id, created_at, customer_rewarded_at, runner_rewarded_at from referrals where referrer_id = ${uid} order by created_at`),
      promoCodesUsed: await rows(tx, sql`select p.code, r.errand_id, r.amount_minor::text, r.created_at, r.released_at from promo_redemptions r join promo_codes p on p.id = r.promo_id where r.customer_id = ${uid} order by r.created_at`),
      credit: await rows(tx, sql`select a.currency, t.kind, e.side, e.amount_minor::text, t.created_at, t.errand_id from ledger_entries e
        join ledger_accounts a on a.id = e.account_id join ledger_transactions t on t.id = e.transaction_id
        where a.purpose = 'customer_credit' and a.owner_type = 'user' and a.owner_key = ${uid}::text order by t.created_at`),
      payouts: await rows(tx, sql`select id, amount_minor::text, currency, provider, status, created_at, paid_at from payouts where runner_id = ${uid} order by created_at`),
      bankAccounts: await rows(tx, sql`select bank_name, account_name, account_number_last4, status, created_at from payout_accounts where user_id = ${uid} order by created_at`),
      notifications: await rows(tx, sql`select type, payload, read_at, created_at from notifications where user_id = ${uid} order by created_at`),
      uploads: await rows(tx, sql`select id, kind, errand_id, content_type, bytes, created_at from media where owner_id = ${uid} order by created_at`),
      blockedPeople: (await rows(tx, sql`select count(*)::int as n from blocks where blocker_id = ${uid}`))[0]?.n ?? 0,
      notificationSettings: (await rows(tx, sql`select push_off, sms_off, email_off, email_on, summary_on, quiet_start, quiet_end, jobs_mode, updated_at from notification_preferences where user_id = ${uid}`))[0] ?? null,
      mutedErrands: await rows(tx, sql`select errand_id, created_at from errand_mutes where user_id = ${uid} order by created_at`),
      pushDevices: await rows(tx, sql`select user_agent, created_at, last_used_at from push_subscriptions where user_id = ${uid}`),
    };
  });
}

export type AccountExport = NonNullable<Awaited<ReturnType<typeof exportAccountData>>>;
