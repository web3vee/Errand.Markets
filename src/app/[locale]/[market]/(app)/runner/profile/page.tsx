import Link from 'next/link';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { redirect } from 'next/navigation';
import { hasActiveRole } from '@/modules/identity/domain/policy';
import { listServiceAreas } from '@/modules/identity/service';
import { defaultDb, requireVerifiedPhone } from '@/server/context';
import { Container } from '@/ui/primitives/container';
import { saveRunnerProfile } from '../actions';
import { RunnerProfileForm } from './form';
import { localized } from '@/lib/localized-text';

export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }) {
  const t = await getTranslations({ locale: (await params).locale });
  return { title: t('runnerOnboarding.profileTitle') };
}

export default async function RunnerProfile({ params }: { params: Promise<{ locale: string; market: string }> }) {
  const { locale, market: slug } = await params;
  setRequestLocale(locale);
  const { account, market } = await requireVerifiedPhone(locale, slug, `/${locale}/${slug}/runner/profile`);
  if (!hasActiveRole(account.roles, 'runner') || !account.runner) redirect(`/${locale}/${slug}/account`);
  const t = await getTranslations();
  const areas = (await listServiceAreas(defaultDb(), market.id)).map((a) => ({ id: a.id, name: localized(a.name, locale) }));
  const r = account.runner;
  return (
    <Container className="max-w-[40rem] py-14">
      <h1 className="text-h1">{t('runnerOnboarding.profileTitle')}</h1>
      <p className="mt-3 text-body text-ink-2">{t('runnerOnboarding.profileLead')}</p>
      {r.kycStatus === 'approved' ? <p className="mt-2"><Link href={`/${locale}/${slug}/runners/${account.id}`} className="inline-flex min-h-11 items-center text-small underline">{t('profile.seeOwn')}</Link></p> : null}
      <RunnerProfileForm action={saveRunnerProfile.bind(null, locale, slug)} areas={areas}
        initial={{ bio: r.bio, vehicle: r.vehicle, areaIds: r.serviceAreaIds, emergencyName: r.emergencyContactName, emergencyPhone: r.emergencyContactPhone }} />
    </Container>
  );
}
