import Link from 'next/link';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { redirect } from 'next/navigation';
import { profileCompleteness } from '@/modules/identity/domain/completeness';
import { hasActiveRole } from '@/modules/identity/domain/policy';
import { listSkillOptions } from '@/modules/identity/profile';
import { listServiceAreas } from '@/modules/identity/service';
import { defaultDb, requireVerifiedPhone } from '@/server/context';
import { Notice } from '@/ui/forms/fields';
import { IconArrow } from '@/ui/icons';
import { Badge } from '@/ui/primitives/badge';
import { Container } from '@/ui/primitives/container';
import { CompletenessCard } from '@/ui/profile/completeness-card';
import { PhotoControl } from '@/ui/profile/photo-control';
import { removePhotoAction, setPhotoAction } from '../../account/photo-actions';
import { saveRunnerProfile } from '../actions';
import { RunnerProfileForm } from './form';
import { localized } from '@/lib/localized-text';

export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }) {
  const t = await getTranslations({ locale: (await params).locale });
  return { title: t('runnerOnboarding.profileTitle') };
}

export default async function RunnerProfile({ params, searchParams }: {
  params: Promise<{ locale: string; market: string }>; searchParams: Promise<{ saved?: string }>;
}) {
  const { locale, market: slug } = await params;
  setRequestLocale(locale);
  const { account, market } = await requireVerifiedPhone(locale, slug, `/${locale}/${slug}/runner/profile`);
  if (!hasActiveRole(account.roles, 'runner') || !account.runner) redirect(`/${locale}/${slug}/account`);
  const t = await getTranslations();
  const areas = (await listServiceAreas(defaultDb(), market.id)).map((a) => ({ id: a.id, name: localized(a.name, locale) }));
  const skills = (await listSkillOptions(defaultDb(), market.id)).map((c) => ({ id: c.id, name: t(c.nameKey as never) }));
  const r = account.runner;
  const approved = r.kycStatus === 'approved';
  const c = profileCompleteness({
    hasPhoto: !!account.avatarMediaId, bio: r.bio, areaCount: r.serviceAreaIds.length, skillCount: r.skillIds.length,
    emergencyContactName: r.emergencyContactName, emergencyContactPhone: r.emergencyContactPhone,
  });
  const saved = (await searchParams).saved === '1';
  return (
    <Container className="max-w-[64rem] py-10 sm:py-14">
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-h1">{t('runnerOnboarding.profileTitle')}</h1>
          <p className="mt-3 max-w-[38rem] text-body text-ink-2">{t('runnerOnboarding.profileLead')}</p>
        </div>
        <Badge tone={approved ? 'accent' : 'neutral'} className="mt-2">{t(`statuses.${r.kycStatus}` as never)}</Badge>
      </header>
      {approved ? (
        <p className="mt-2">
          <Link href={`/${locale}/${slug}/runners/${account.id}`} className="inline-flex min-h-11 items-center gap-2 text-small font-medium underline">
            {t('profile.seeOwn')}<IconArrow />
          </Link>
        </p>
      ) : null}
      {saved ? <div className="mt-6"><Notice tone="success">{t('runnerOnboarding.saved')}</Notice></div> : null}

      <div className="mt-8 grid gap-10 lg:grid-cols-[1fr_20rem] lg:items-start">
        <div className="flex min-w-0 flex-col gap-10">
          <section id="photo" aria-labelledby="photo-h" className="scroll-mt-24">
            <h2 id="photo-h" className="text-h3">{t('profilePhoto.label')}</h2>
            <div className="mt-4">
              <PhotoControl mediaId={account.avatarMediaId} name={account.displayName}
                setPhoto={setPhotoAction.bind(null, locale, slug)} removePhoto={removePhotoAction.bind(null, locale, slug)} />
            </div>
          </section>
          <RunnerProfileForm action={saveRunnerProfile.bind(null, locale, slug)} areas={areas} skills={skills} editing={approved}
            initial={{ bio: r.bio, vehicle: r.vehicle, areaIds: r.serviceAreaIds, skillIds: r.skillIds, emergencyName: r.emergencyContactName, emergencyPhone: r.emergencyContactPhone }} />
        </div>
        <aside className="order-first lg:order-none lg:sticky lg:top-6">
          <CompletenessCard c={c} />
        </aside>
      </div>
    </Container>
  );
}
