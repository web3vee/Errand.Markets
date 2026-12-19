import { and, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import { asSystem, type Db, type Tx } from '../../../db/client';
import {
  blocks, errandLocations, errandMutes, favouriteRunners, notificationDeliveries, notificationPreferences, notifications, payoutAccounts, places, pushSubscriptions, runnerProfiles, runnerServiceAreas, runnerSkills, sandboxOutbox,
  errandTips, savedPlaces, userRoles, users,
} from '../../../db/schema';
import { ACTIVE_RUNNER_STATUSES } from '@/modules/errands/domain/state-machine';
import { leaveAllBusinesses } from '@/modules/business/service';
import { endSchedulesFor } from '@/modules/schedules/service';
import { scheduleOwnerMediaRemoval } from '@/modules/media/removal';

/**
 * Self-service account deletion (docs/architecture/14).
 *
 * Deleting an account clears the person's details at once and closes the account for good. It doesn't
 * delete rows: the ledger, errand history, messages, ratings, disputes, KYC checks and payout records
 * are evidence that money, safety and the law depend on (several tables are append-only by trigger).
 * Those records stay, without a name or contact details on the account they point to.
 *
 * Deletion is refused while anything is still in motion for the person (see `DeletionBlocker`):
 * they finish or cancel it first, so nobody is left owed money or waiting on someone who has gone.
 */
export const DELETION_BLOCKERS = [
  'open_errands', // errands they posted that aren't finished, cancelled or expired
  'active_jobs', // errands they're running
  'refunds_pending', // a refund to them is still on its way (or needs staff to send it by hand)
  'chargebacks_open', // a card dispute on one of their errands is open
  'payout_in_flight', // a payout to them is being sent
  'earnings_unpaid', // their Runner balance isn't zero (owed to them, or by them after a chargeback)
  'admin_access', // staff accounts: another admin removes their access first
] as const;
export type DeletionBlocker = (typeof DELETION_BLOCKERS)[number];

/** Errand statuses in which the customer has nothing left to do or wait for. */
const CUSTOMER_DONE = ['confirmed', 'paid_out', 'cancelled', 'refunded', 'expired'] as const;

const statusList = (list: readonly string[]) => sql.join(list.map((s) => sql`${s}::errand_status`), sql`, `);
const exists = async (tx: Tx | Db, q: ReturnType<typeof sql>) => ((await tx.execute(sql`select exists (${q}) as x`)) as unknown as [{ x: boolean }])[0].x;

/** What stops this person deleting their account right now (empty = they can). */
export async function deletionBlockers(tx: Tx | Db, userId: string): Promise<DeletionBlocker[]> {
  const out: DeletionBlocker[] = [];
  if (await exists(tx, sql`select 1 from errands where customer_id = ${userId} and status not in (${statusList(CUSTOMER_DONE)})`)) out.push('open_errands');
  if (await exists(tx, sql`select 1 from errands where runner_id = ${userId} and status in (${statusList(ACTIVE_RUNNER_STATUSES)})`)) out.push('active_jobs');
  if (await exists(tx, sql`select 1 from refunds r join errands e on e.id = r.errand_id
      where e.customer_id = ${userId} and r.status in ('requested', 'pending', 'manual_required')`)) out.push('refunds_pending');
  if (await exists(tx, sql`select 1 from chargebacks c join errands e on e.id = c.errand_id
      where c.status = 'open' and (e.customer_id = ${userId} or e.runner_id = ${userId})`)) out.push('chargebacks_open');
  if (await exists(tx, sql`select 1 from payouts where runner_id = ${userId} and status in ('pending', 'in_batch', 'processing')`)) out.push('payout_in_flight');
  if (await exists(tx, sql`select 1 from ledger_balances b join ledger_accounts a on a.id = b.account_id
      where a.purpose = 'runner_payable' and a.owner_type = 'user' and a.owner_key = ${userId} and b.balance <> 0`)) out.push('earnings_unpaid');
  if (await exists(tx, sql`select 1 from admin_grants g join user_roles r on r.user_id = g.user_id and r.role = 'admin' and r.status = 'active'
      where g.user_id = ${userId} and g.revoked_at is null`)) out.push('admin_access');
  return out;
}

export type DeletionResult = { ok: true } | { ok: false; blockers: DeletionBlocker[] } | { ok: false; reason: 'not_active' };

/**
 * Deletes the account in one transaction, after checking the blockers under a lock on the user's row.
 * Posting an errand and accepting one take a share lock on the same row, so neither can slip in
 * between the check and the deletion. The sign-in identity is erased separately (`eraseIdentity`),
 * because erasing it can mean a call to Firebase (Google sign-ins), which can fail and be retried.
 */
export async function deleteAccount(db: Db, userId: string, now = new Date()): Promise<DeletionResult> {
  return asSystem(db, 'identity.deleteAccount (self-service, caller verified session)', async (tx) => {
    const [u] = await tx.select({ status: users.status, phone: users.phoneE164 }).from(users).where(eq(users.id, userId)).for('update');
    if (!u || u.status !== 'active') return { ok: false as const, reason: 'not_active' as const };
    const blockers = await deletionBlockers(tx, userId);
    if (blockers.length) return { ok: false as const, blockers };
    // Business accounts (docs/architecture/18): off every team (before the number is cleared: invitations to it end too).
    await leaveAllBusinesses(tx, userId, now);
    // Scheduled errands (docs/architecture/19): nothing more is posted, and the templates (stop contacts) are cleared.
    await endSchedulesFor(tx, userId);

    await tx.update(users).set({ phoneE164: null, email: null, displayName: null, avatarMediaId: null, status: 'deleted', deletedAt: now, updatedAt: now }).where(eq(users.id, userId));
    await tx.update(userRoles).set({ status: 'revoked' }).where(eq(userRoles.userId, userId));
    await tx.update(runnerProfiles).set({ bio: null, emergencyContactName: null, emergencyContactPhone: null, availability: 'offline' })
      .where(eq(runnerProfiles.userId, userId));
    await tx.delete(runnerServiceAreas).where(eq(runnerServiceAreas.userId, userId));
    await tx.delete(runnerSkills).where(eq(runnerSkills.userId, userId));
    // Live locations they shared as a Runner (docs/architecture/15). Safety alerts stay, as evidence.
    await tx.delete(errandLocations).where(eq(errandLocations.runnerId, userId));
    // Saved Runners (docs/architecture/17): their own list, and their place on other customers' lists.
    await tx.delete(favouriteRunners).where(or(eq(favouriteRunners.customerId, userId), eq(favouriteRunners.runnerId, userId)));
    // Saved places (docs/architecture/31): theirs alone and not part of any errand, so they go entirely.
    await tx.delete(savedPlaces).where(eq(savedPlaces.userId, userId));
    // Their addresses: contact details and notes go; the pin is coarsened to about 1 km.
    await tx.update(places).set({
      contactName: null, contactPhoneE164: null, addressText: null, landmark: '',
      lat: sql`round(${places.lat}, 2)`, lng: sql`round(${places.lng}, 2)`,
    }).where(eq(places.ownerId, userId));
    // Bank details: the payout records stay (with the last 4 digits); the full number goes.
    await tx.update(payoutAccounts).set({ status: 'replaced', accountNumberEnc: '', recipientRef: null }).where(eq(payoutAccounts.userId, userId));
    // Tips (docs/architecture/20): the money records stay; notes they wrote go.
    await tx.update(errandTips).set({ note: null }).where(eq(errandTips.customerId, userId));
    await tx.delete(pushSubscriptions).where(eq(pushSubscriptions.userId, userId));
    await tx.delete(notificationPreferences).where(eq(notificationPreferences.userId, userId));
    await tx.delete(errandMutes).where(eq(errandMutes.userId, userId));
    const mine = tx.select({ id: notifications.id }).from(notifications).where(eq(notifications.userId, userId));
    await tx.delete(notificationDeliveries).where(inArray(notificationDeliveries.notificationId, mine));
    await tx.delete(notifications).where(eq(notifications.userId, userId));
    await tx.delete(blocks).where(eq(blocks.blockerId, userId));
    // Uploaded files (photos, voice notes): see media/removal.ts for what goes now and what is kept a while as evidence.
    await scheduleOwnerMediaRemoval(tx, userId, now);
    if (u.phone) await tx.delete(sandboxOutbox).where(eq(sandboxOutbox.toAddress, u.phone)); // sandbox only; empty in live mode
    return { ok: true as const };
  });
}

/** Whether this sign-in identity belongs to a deleted account (its sessions count as signed out). */
export async function isDeletedAccount(db: Db, userId: string): Promise<boolean> {
  const [u] = await asSystem(db, 'identity.isDeletedAccount (session check)', (tx) =>
    tx.select({ status: users.status }).from(users).where(eq(users.id, userId)));
  return u?.status === 'deleted';
}

/** Deleted accounts whose sign-in identity hasn't been erased yet (the sweep retries these). */
export async function identitiesToErase(db: Db, limit = 50): Promise<string[]> {
  const rows = await asSystem(db, 'identity.identitiesToErase (sweep)', (tx) =>
    tx.select({ id: users.id }).from(users).where(and(eq(users.status, 'deleted'), isNull(users.authErasedAt))).limit(limit));
  return rows.map((r) => r.id);
}

export async function markIdentityErased(db: Db, userId: string, now = new Date()) {
  await asSystem(db, 'identity.markIdentityErased', (tx) =>
    tx.update(users).set({ authErasedAt: now }).where(and(eq(users.id, userId), eq(users.status, 'deleted'))));
}
