import { customType } from 'drizzle-orm/pg-core';

/**
 * Drop-in for drizzle's `jsonb` that also reads JSON that was stored wrapped in a JSON string
 * (e.g. `"{\"en\":\"Wuse 2\"}"` instead of `{"en":"Wuse 2"}`). That has happened on a hosted
 * database (Supabase pooler) while the same seed wrote proper JSON locally; reading both shapes keeps
 * the app working, and `db/maintenance/unwrap-json-strings.sql` repairs the stored rows.
 */
export const jsonb = customType<{ data: unknown; driverData: unknown }>({
  dataType: () => 'jsonb',
  toDriver: (value) => JSON.stringify(value),
  fromDriver: (value) => decodeJson(value),
});

export function decodeJson(value: unknown): unknown {
  let v = value;
  for (let i = 0; i < 4 && typeof v === 'string'; i++) {
    const t = v.trim();
    if (!/^[[{"]/.test(t)) break;
    try { v = JSON.parse(t); } catch { break; }
  }
  return v;
}
