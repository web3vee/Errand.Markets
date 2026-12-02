/**
 * The one way an errand changes status. Every per-row status write goes through `moveErrand`, which
 * checks the state machine (domain/state-machine.ts) before writing and bumps the optimistic-lock
 * version. The Postgres trigger app.errand_transition_allowed enforces the same table underneath.
 * Callers hold the row lock (SELECT … FOR UPDATE) and record what happened with `recordEvent`.
 */
import { eq } from 'drizzle-orm';
import type { Tx } from '../../../db/client';
import { errandEvents, errands } from '../../../db/schema';
import { assertTransition, type ErrandStatus } from './domain/state-machine';

type ErrandPatch = Partial<Omit<typeof errands.$inferInsert, 'id' | 'status' | 'version'>>;
export type ActorType = 'customer' | 'runner' | 'admin' | 'system' | 'provider';

export async function moveErrand(tx: Tx, e: { id: string; status: ErrandStatus; version: number }, to: ErrandStatus, patch: ErrandPatch = {},
  opts: { bumpVersion?: boolean } = {}) {
  assertTransition(e.status, to);
  const version = opts.bumpVersion === false ? {} : { version: e.version + 1 };
  await tx.update(errands).set({ ...patch, status: to, ...version }).where(eq(errands.id, e.id));
}

/** Append to the errand's timeline (status changes and notable non-status events). */
export async function recordEvent(tx: Tx, errandId: string, from: ErrandStatus | null, to: ErrandStatus, name: string,
  actorType: ActorType, actorId: string | null, data: Record<string, unknown> = {}) {
  await tx.insert(errandEvents).values({ errandId, fromStatus: from, toStatus: to, event: name, actorType, actorId, data });
}
