import * as React from 'react';

import { DashboardStoreLauncher } from '@/features/stores/components/dashboard-store-launcher';
import { StoreAccessGate } from '@/features/stores/components/store-access-gate';
import { MarginColoringProvider } from '@/features/account/components/margin-coloring-provider';
import { NewOrderNotifierProvider } from '@/features/live-performance/providers/new-order-notifier-provider';
import { SyncFailureToaster } from '@/features/sync/components/sync-failure-toaster';
import { OrgSyncsProvider } from '@/features/sync/providers/org-syncs-provider';
import { loadDashboardScope } from '@/lib/dashboard-scope';
import { CurrentScopeProvider } from '@/providers/current-scope';

/**
 * Dashboard shell — single-sidebar AppShell wrapped around every
 * authenticated route. Server fetches orgs + stores once per request
 * so the sidebar can paint the active store on first byte; the client
 * launcher keeps that state fresh via React Query and persists the
 * user's selection through `last_org_id` / `last_store_id` cookies.
 *
 * A failed organizations or stores request throws (see `loadDashboardScope`)
 * and reaches the error boundary above this layout (`[locale]/error.tsx`);
 * it is never read as "no organizations" or "no stores". The layout does not
 * gate its pages: layout and page render in parallel, and a client navigation
 * does not re-render the layout. A page's own throw lands on
 * `(dashboard)/error.tsx`, inside the shell.
 */
export default async function DashboardLayout({
  children,
}: {
  children: React.ReactNode;
}): Promise<React.ReactElement> {
  const { orgs, activeOrg, stores, activeStore, activeStoreId } = await loadDashboardScope();

  return (
    <div className="h-screen">
      <OrgSyncsProvider orgId={activeOrg.id}>
        <MarginColoringProvider>
          <CurrentScopeProvider org={activeOrg} store={activeStore} accessibleStores={stores}>
            {/* Render-less: destructive toast when the active store's flow fails. */}
            <SyncFailureToaster />
            <NewOrderNotifierProvider>
              {/* key={activeOrg.id} remounts the launcher on an org switch so its
                  internal activeStoreId useState resets — otherwise the previous
                  org's store id lingers and the switcher chip disagrees with the
                  server-resolved store the pages actually render. */}
              <DashboardStoreLauncher
                key={activeOrg.id}
                orgs={orgs}
                activeOrgId={activeOrg.id}
                initialStores={stores}
                initialActiveStoreId={activeStoreId}
              >
                <StoreAccessGate>{children}</StoreAccessGate>
              </DashboardStoreLauncher>
            </NewOrderNotifierProvider>
          </CurrentScopeProvider>
        </MarginColoringProvider>
      </OrgSyncsProvider>
    </div>
  );
}
