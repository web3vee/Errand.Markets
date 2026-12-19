/**
 * E2E shortcut (the monthly timing is covered in invoicing.test.ts): issue a business's invoice now, as the
 * sweep would on the 1st of next month. LOCAL database only.
 *   tsx --conditions=react-server --env-file-if-exists=.env.local tests/e2e/issue-invoices.ts <business id>
 */
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as schema from '../../db/schema';
import { issueInvoices } from '../../src/modules/business/invoicing';

async function main() {
  const url = process.env.E2E_DATABASE_URL ?? 'postgres://errand:errand@localhost:5432/errand_dev';
  if (!/@(localhost|127\.0\.0\.1)[:/]/.test(url)) throw new Error('only on a local database');
  const businessId = process.argv[2] ?? '';
  if (!/^[0-9a-f-]{36}$/.test(businessId)) throw new Error('usage: issue-invoices.ts <business id>');
  const client = postgres(url, { max: 1 });
  try {
    const now = new Date();
    const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 2, 12));
    const issued = await issueInvoices(drizzle(client, { schema }) as never, next, [businessId]);
    process.stdout.write(JSON.stringify(issued.map((i) => i.invoiceId)));
  } finally {
    await client.end();
  }
}
main().catch((e) => { console.error(e); process.exit(1); });
