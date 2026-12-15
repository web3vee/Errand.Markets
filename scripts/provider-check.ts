/**
 * Setup check from the command line (docs/architecture/24): the same checks as /admin/setup.
 *
 *   pnpm providers:check            # reads .env.local if present, else the environment
 *   pnpm providers:check NG         # one market only
 *
 * Exit code 1 if anything needs fixing. Prints result text only, never a key.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CheckResult, CheckStatus } from '@/providers/checks';
import { providerReport } from '@/server/provider-check';

const en = JSON.parse(readFileSync(join(process.cwd(), 'messages/en.json'), 'utf8')).adminSetup;
const pick = (path: string) => path.split('.').reduce<unknown>((o, k) => (o as Record<string, unknown> | undefined)?.[k], en);
const text = (path: string, params: Record<string, string | number> = {}) => {
  const s = pick(path);
  return typeof s === 'string' ? s.replace(/\{(\w+)\}/g, (_, k: string) => String(params[k] ?? `{${k}}`)) : path;
};
const MARK: Record<CheckStatus, string> = { ok: '  ok ', info: ' note', warn: ' WARN', fail: ' FAIL' };
const line = (r: CheckResult) => `${MARK[r.status]}  ${text(`results.${r.code}`, r.params)}`;

async function main() {
  const only = process.argv.slice(2).map((c) => c.toUpperCase());
  const report = await providerReport(only.length ? only : null, { platform: !only.length });
  console.log(`${text('title')} · ${text('deploy', { env: text(report.production ? 'deployProduction' : 'deployOther') })}\n`);
  for (const g of report.platform) {
    console.log(text(`groups.${g.key}`));
    g.results.forEach((r) => console.log(line(r)));
  }
  for (const m of report.markets) {
    console.log(`\n${text('market', { code: m.code })}`);
    for (const g of m.groups) {
      console.log(text(`groups.${g.key}`, { provider: g.provider }));
      g.results.forEach((r) => console.log(line(r)));
    }
    if (m.webhooks.length) {
      console.log(text('webhooks'));
      m.webhooks.forEach((w) => console.log(`       ${text(`webhookKinds.${w.kind}`)}: ${w.url}`));
    }
  }
  console.log(`\n${text(`overall.${report.overall}`)}`);
  process.exit(report.overall === 'fail' ? 1 : 0);
}

main().catch((e) => {
  console.error('Setup check failed to run:', e instanceof Error ? e.message : e);
  process.exit(2);
});
