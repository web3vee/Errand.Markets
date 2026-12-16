import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { defaultDb, type JwtClaims } from '../../db/client';
import { adminGrants, markets, serviceAreas, userRoles } from '../../db/schema';
import { ensureUser } from '@/modules/identity/service';
import { getExampleNumber, parsePhoneNumberFromString, type CountryCode } from 'libphonenumber-js/max';
import mobileExamples from 'libphonenumber-js/mobile/examples';
import { marketConfig } from '../fixtures/markets';

export const db = () => defaultDb();
export const claimsFor = (id: string, phone = '+1'): JwtClaims => ({ sub: id, role: 'authenticated', phone });

export async function market(code: string) {
  const [m] = await db().select().from(markets).where(eq(markets.code, code));
  return m!;
}
export async function areas(code: string) {
  const m = await market(code);
  return db().select().from(serviceAreas).where(eq(serviceAreas.marketId, m.id));
}

/**
 * A random valid mobile number for a phone region: libphonenumber's example number with its last
 * digits randomised until the result is still a valid mobile number there. No hardcoded prefixes.
 */
const issued = new Set<string>();
export function randomMobile(region: string): string {
  const example = getExampleNumber(region as CountryCode, mobileExamples);
  if (!example) throw new Error(`No example mobile number for ${region}`);
  // Randomise the last 6 digits (and never hand out the same number twice in a run).
  const base = example.number.slice(0, -6);
  for (let i = 0; i < 500; i++) {
    const candidate = `${base}${Math.floor(Math.random() * 1_000_000).toString().padStart(6, '0')}`;
    const p = parsePhoneNumberFromString(candidate);
    if (p?.isValid() && p.country === region && ['MOBILE', 'FIXED_LINE_OR_MOBILE'].includes(p.getType() ?? '') && !issued.has(p.number)) {
      issued.add(p.number);
      return p.number;
    }
  }
  throw new Error(`Could not generate a mobile number for ${region}`);
}

/**
 * A random mobile number nobody in the database has yet. The test database keeps users between runs
 * and test files run in parallel workers, so the in-process `issued` set alone can't rule out a clash.
 */
export async function unusedMobile(region: string): Promise<string> {
  for (let i = 0; i < 50; i++) {
    const phone = randomMobile(region);
    const taken = await db().execute(sql`select 1 from auth_identities where phone_e164 = ${phone}
      union all select 1 from users where phone_e164 = ${phone} limit 1`);
    if (taken.length === 0) return phone;
  }
  throw new Error(`Could not find an unused mobile number for ${region}`);
}

/** Creates a sign-in identity + app user (as a verified sign-in would). Phone comes from one of the market's phone countries. */
export async function makeUser(code: string, name = 'Test User') {
  const m = await market(code);
  const id = randomUUID();
  const regions = marketConfig(code).phoneRegions;
  // Test files run in parallel against one database, and `randomMobile` only avoids repeats within a
  // file: if another file already took the number, draw another.
  let phone = '';
  for (let i = 0; !phone; i++) {
    if (i === 20) throw new Error('no free test phone number after 20 tries');
    const candidate = randomMobile(regions[Math.floor(Math.random() * regions.length)]!);
    const taken = (await db().execute(sql`insert into auth_identities (id, phone_e164) values (${id}, ${candidate}) on conflict (phone_e164) do nothing returning id`)) as unknown as unknown[];
    if (taken.length) phone = candidate;
  }
  await ensureUser(db(), { authUserId: id, phoneE164: phone, marketId: m.id, locale: 'en' });
  await db().execute(sql`update users set display_name = ${name} where id = ${id}`);
  return { id, phone, marketId: m.id, claims: claimsFor(id, phone) };
}

export async function makeAdmin(code: string | 'ALL', perms = ['ops']) {
  const u = await makeUser(code === 'ALL' ? 'NG' : code, 'Admin');
  await db().insert(userRoles).values({ userId: u.id, role: 'admin' });
  await db().insert(adminGrants).values({ userId: u.id, marketId: code === 'ALL' ? null : (await market(code)).id, permissions: perms });
  return u;
}

/** Drizzle wraps driver errors ("Failed query: …"); the Postgres message is on `cause`. */
export async function expectDbError(p: Promise<unknown>, re: RegExp) {
  try {
    await p;
  } catch (e) {
    const err = e as Error & { cause?: Error };
    const text = `${err.message} ${err.cause?.message ?? ''}`;
    if (!re.test(text)) throw new Error(`expected ${re} but got: ${text.slice(0, 300)}`);
    return;
  }
  throw new Error(`expected ${re} but the query succeeded`);
}
