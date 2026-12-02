import { getTranslations, setRequestLocale } from 'next-intl/server';
import { notFound } from 'next/navigation';
import { ownVerification } from '@/modules/kyc/service';
import { sandboxDocTypesFor } from '@/providers/kyc/sandbox';
import { providerMode } from '@/providers/registry';
import { defaultDb, requireAccount } from '@/server/context';
import { Notice } from '@/ui/forms/fields';
import { Container } from '@/ui/primitives/container';
import { completeSandboxKyc } from '../../actions';
import { SandboxKycForm } from './form';

/** SANDBOX ONLY — stands in for the Dojah / Sumsub hosted flow. 404 in live mode. */
export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }) {
  const t = await getTranslations({ locale: (await params).locale });
  return { title: t('sandbox.kycTitle') };
}

export default async function SandboxKyc({ params, searchParams }: { params: Promise<{ locale: string; market: string }>; searchParams: Promise<{ v?: string }> }) {
  const { locale, market: slug } = await params;
  setRequestLocale(locale);
  const { account, market } = await requireAccount(locale, slug, `/${locale}/${slug}/runner/verify`);
  if (providerMode(market.code) !== 'sandbox') notFound();
  const v = (await searchParams).v ?? '';
  const row = /^[0-9a-f-]{36}$/.test(v) ? await ownVerification(defaultDb(), account.id, v) : null;
  if (!row) notFound();
  const t = await getTranslations();
  const docTypes = sandboxDocTypesFor(market.providers.kyc);
  return (
    <Container className="max-w-[34rem] py-14">
      <h1 className="text-h1">{t('sandbox.kycTitle')}</h1>
      <div className="mt-4"><Notice tone="sandbox">{t('sandbox.kycLead')}</Notice></div>
      <SandboxKycForm action={completeSandboxKyc.bind(null, locale, slug)} verificationId={row.id} docTypes={docTypes} defaultName={account.displayName ?? ''} />
    </Container>
  );
}
