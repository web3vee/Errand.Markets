import { eq, inArray } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { notificationDeliveries, notifications, users } from '../../db/schema';
import { cancelByCustomer } from '@/modules/errands/fulfilment';
import { notify, savePreferences } from '@/modules/notifications/service';
import { errandReceipt, receiptNumber, receiptsDue } from '@/modules/payments/receipts';
import { executeRefund } from '@/modules/payments/service';
import { SandboxPayments } from '@/providers/payments/sandbox';
import type { ProviderContext } from '@/providers/types';
import { acceptedErrand, approvedRunner, confirmedErrand, payFor } from './errand-helpers';
import { db, expectDbError, makeUser, market } from './helpers';

describe('receipts', () => {
  it('the customer’s receipt lists what they paid, line by line; only they and staff can open it', async () => {
    const c = await makeUser('NG', 'Cora Customer');
    const r = await approvedRunner('Rita Runner');
    const e = await confirmedErrand(c.id, r.id);
    const rec = await errandReceipt(db(), { viewerId: c.id, errandId: e, staff: false });
    expect(rec).toMatchObject({ customer: 'Cora Customer', runner: 'Rita', refundedMinor: 0n });
    const [p] = rec!.payments;
    expect(p!.number).toBe(receiptNumber(p!.id));
    expect(p!.lines[0]).toEqual({ key: 'price', amountMinor: 10000n });
    expect(p!.lines.reduce((s, l) => s + l.amountMinor, 0n)).toBe(p!.paidMinor);
    expect(rec!.netMinor).toBe(p!.paidMinor);
    expect(await errandReceipt(db(), { viewerId: r.id, errandId: e, staff: false })).toBeNull();
    expect(await errandReceipt(db(), { viewerId: r.id, errandId: e, staff: true })).not.toBeNull();
    // Nothing paid yet: no receipt.
    const unpaid = await acceptedErrand(c.id, r.id);
    expect(await errandReceipt(db(), { viewerId: c.id, errandId: unpaid, staff: false })).toBeNull();
  });

  it('each payment and refund gets one receipt notification', async () => {
    const m = await market('NG');
    const c = await makeUser('NG', 'Cora');
    const r = await approvedRunner();
    const e = await acceptedErrand(c.id, r.id);
    const intent = await payFor(c.id, e);
    const due = await receiptsDue(db());
    expect(due.filter((x) => x.errandId === e)).toEqual([expect.objectContaining({ kind: 'payment', id: intent.id, customerId: c.id, amountMinor: intent.amountMinor })]);
    expect((await receiptsDue(db())).filter((x) => x.errandId === e)).toEqual([]);
    const out = await cancelByCustomer(db(), c.id, e, null);
    const ctx: ProviderContext = { market: { id: m.id, code: 'NG', currency: m.currencyCode, minorUnit: m.currencyMinorUnit, timezone: m.timezone, locale: 'en' }, mode: 'sandbox' };
    const sandbox = new SandboxPayments({ secret: 's', checkoutUrl: (i) => `/pay/sandbox?i=${i}` });
    for (const id of out.refundIds ?? []) await executeRefund(db(), id, sandbox, ctx);
    const refunds = (await receiptsDue(db())).filter((x) => x.errandId === e);
    expect(refunds.map((x) => x.kind)).toEqual((out.refundIds ?? []).map(() => 'refund'));
    expect((await receiptsDue(db())).filter((x) => x.errandId === e)).toEqual([]);
    // Old money isn't receipted again when this ships.
    expect((await receiptsDue(db(), new Date(Date.now() + 2 * 86_400_000))).filter((x) => x.errandId === e)).toEqual([]);
  });
});

describe('email', () => {
  it('receipts go by email to people with an email address, unless they switched it off', async () => {
    const m = await market('NG');
    const withEmail = await makeUser('NG', 'Gita');
    await db().update(users).set({ email: `gita-${withEmail.id.slice(0, 8)}@example.com` }).where(eq(users.id, withEmail.id));
    const off = await makeUser('NG', 'Olu');
    await savePreferences(db(), off.id, { pushOff: [], smsOff: [], quietStart: null, quietEnd: null, jobsMode: 'instant', emailOff: ['money'] });
    await notify(db(), { userIds: [withEmail.id, off.id], marketId: m.id, type: 'payment_receipt', payload: { title: 'Parcel', number: 'R-1', amount: '₦1.00' } });
    const rows = await db().select({ userId: notifications.userId, channel: notificationDeliveries.channel }).from(notificationDeliveries)
      .innerJoin(notifications, eq(notifications.id, notificationDeliveries.notificationId)).where(inArray(notifications.userId, [withEmail.id, off.id]));
    expect(rows).toEqual([{ userId: withEmail.id, channel: 'email' }]);
    // Only receipts and invoices can be switched off for email, and other settings keep it.
    await expect(savePreferences(db(), off.id, { pushOff: [], smsOff: [], quietStart: null, quietEnd: null, jobsMode: 'instant', emailOff: ['errands'] })).rejects.toThrow('locked');
    await savePreferences(db(), off.id, { pushOff: ['errands'], smsOff: [], quietStart: null, quietEnd: null, jobsMode: 'instant' });
    const [p] = await db().execute(`select email_off from notification_preferences where user_id = '${off.id}'`) as unknown as { email_off: string[] }[];
    expect(p!.email_off).toEqual(['money']);
    await expectDbError(db().execute(`update notification_preferences set email_off = '{errands}' where user_id = '${off.id}'`), /notification_preferences_email/);
  });
});
