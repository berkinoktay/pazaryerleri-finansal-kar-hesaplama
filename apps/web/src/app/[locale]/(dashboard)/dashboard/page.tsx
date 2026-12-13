import type { Metadata } from 'next';
import { hasLocale } from 'next-intl';
import { getTranslations } from 'next-intl/server';
import { redirect } from 'next/navigation';

import { EmptyState } from '@/components/patterns/empty-state';
import { PageHeader } from '@/components/patterns/page-header';
import { QuickAccessPanel } from '@/features/dashboard/components/quick-access-panel';
import { DashboardSyncControl } from '@/features/sync/components/dashboard-sync-control';
import type { Organization } from '@/features/organization/api/organizations.api';
import { routing } from '@/i18n/routing';
import { resolveActiveOrgId } from '@/lib/active-org';
import { getServerApiClient } from '@/lib/api-client/server';

export async function generateMetadata({
  params,
}: {
  params: Promise<{ locale: string }>;
}): Promise<Metadata> {
  const { locale } = await params;
  const effectiveLocale = hasLocale(routing.locales, locale) ? locale : routing.defaultLocale;
  const t = await getTranslations({ locale: effectiveLocale, namespace: 'dashboardPage' });
  return { title: t('title') };
}

export default async function DashboardPage({
  params,
}: {
  params: Promise<{ locale: string }>;
}): Promise<React.ReactElement> {
  const { locale } = await params;
  const effectiveLocale = hasLocale(routing.locales, locale) ? locale : routing.defaultLocale;
  const t = await getTranslations({ locale: effectiveLocale, namespace: 'dashboardPage' });
  // Server-side onboarding guard: a freshly-signed-up user with zero
  // orgs lands on /dashboard by default (see `/auth/verified`). Send
  // them to the create-org flow before they see an empty shell.
  //
  // If the API answers with an error (network blip, backend down), we
  // let the page render — better to show the shell with an error panel
  // than to bounce an authenticated user back to onboarding every time.
  // When the server session cannot be refreshed (a retryable auth
  // failure), the request is not sent: `api.GET` rejects with
  // AUTH_UNAVAILABLE and the throw reaches the error boundary.
  const api = await getServerApiClient();
  const orgsResult = await api.GET('/v1/organizations', {});

  const orgs: Organization[] = orgsResult.data?.data ?? [];
  if (orgsResult.data !== undefined && orgs.length === 0) {
    redirect('/onboarding/create-organization');
  }

  const activeOrgId = await resolveActiveOrgId(orgs);
  const activeOrg = orgs.find((o) => o.id === activeOrgId) ?? orgs[0];

  return (
    <>
      <PageHeader title={t('title')} intent={activeOrg?.name} actions={<DashboardSyncControl />} />
      <QuickAccessPanel />
      <EmptyState title={t('empty.title')} description={t('empty.description')} />
    </>
  );
}
