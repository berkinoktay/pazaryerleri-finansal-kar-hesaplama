import * as React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { NextIntlClientProvider } from 'next-intl';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/dashboard',
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock('@/i18n/navigation', () => ({
  useRouter: () => ({ replace: vi.fn() }),
  usePathname: () => '/dashboard',
  Link: ({
    href,
    children,
    ...rest
  }: {
    href: string;
    children: React.ReactNode;
    [k: string]: unknown;
  }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

vi.mock('@/features/auth/hooks/use-current-user', () => ({
  useCurrentUser: () => ({ data: { email: 'b@example.com' } }),
}));

vi.mock('@/features/auth/hooks/use-sign-out', () => ({
  useSignOut: () => ({ mutate: vi.fn(), isPending: false }),
}));

vi.mock('@/providers/theme-provider', () => ({
  useTheme: () => ({ theme: 'system', resolvedTheme: 'light', setTheme: vi.fn() }),
}));

import { AppShell } from '@/components/layout/app-shell';
import { type Organization, type Store } from '@/components/patterns/org-store-switcher';
import { useSwitcherPreviewStores } from '@/features/stores/hooks/use-switcher-preview-stores';
import { render, screen, waitFor } from '@/../tests/helpers/render';

const messages = {
  common: {
    roles: { owner: 'Owner', admin: 'Admin', member: 'Member', viewer: 'Viewer' },
  },
  nav: {
    dashboard: 'Pano',
    livePerformance: 'Canlı Performans',
    orders: 'Siparişler',
    products: 'Ürünler',
    costs: 'Maliyetler',
    profitability: 'Karlılık',
    reconciliation: 'Mutabakat',
    tools: 'Maliyet & Araçlar',
    expenses: 'Giderler',
    settings: 'Ayarlar',
    notifications: 'Bildirimler',
    support: 'Destek',
    whatsNew: 'Yenilikler',
    toggleSidebar: 'Kenar çubuğunu aç/kapat',
    groups: { overview: 'Özet', operations: 'Operasyon', financeTools: 'Finans' },
    help: { label: 'Yardım & Destek' },
  },
  navSections: {
    orders: {
      status: {
        title: 'Durum',
        all: 'Tümü',
        pending: 'Bekleyen',
        shipped: 'Kargoda',
        delivered: 'Teslim',
        returned: 'İade',
      },
    },
    products: {
      catalog: {
        title: 'Katalog',
        active: 'Aktif',
        draft: 'Taslak',
        noCost: 'Maliyetsiz',
        noDesi: 'Desisiz',
        lowStock: 'Düşük stok',
      },
      meta: { title: 'Ek bilgiler', costs: 'Maliyetler' },
    },
    profitability: {
      reports: {
        title: 'Raporlar',
        order: 'Sipariş',
        product: 'Ürün',
        category: 'Kategori',
        return: 'İade',
        campaign: 'Reklam',
      },
    },
    reconciliation: {
      status: {
        title: 'Durum',
        matched: 'Eşleşen',
        pending: 'Bekleyen',
        mismatch: 'Uyumsuz',
      },
    },
    expenses: {
      category: {
        title: 'Kategori',
        all: 'Tümü',
        product: 'Ürün',
        ad: 'Reklam',
        packaging: 'Paketleme',
        other: 'Diğer',
      },
    },
    settings: {
      sections: {
        title: 'Bölümler',
        profile: 'Profil',
        team: 'Ekip',
        billing: 'Fatura',
        stores: 'Mağazalar',
        notifications: 'Bildirimler',
      },
    },
    notifications: {
      filter: {
        title: 'Filtre',
        all: 'Tümü',
        unread: 'Okunmamış',
        sync: 'Senkron',
        orders: 'Sipariş',
        warning: 'Uyarı',
      },
    },
    tools: {
      tools: {
        title: 'Araçlar',
        commissionRates: 'Komisyon Oranları',
        commissionCalculator: 'Komisyon Hesaplama',
        plusCommissionRates: 'Plus Komisyon Tarifesi',
        productPricing: 'Ürün Fiyatlandırma',
      },
    },
  },
  orgStoreSwitcher: {
    sectionOrgs: 'Organizasyonlar',
    sectionStores: 'Mağazalar',
    connectStore: '+ Bağla',
    footerOrgSettings: 'Org ayarları',
    footerStoreManagement: 'Mağaza yönetimi',
    emptyTitle: 'Henüz bir organizasyona sahip değilsin',
    emptyDescription: 'Bir organizasyon oluştur ya da bir davete katıl.',
    emptyCreate: '+ Yeni Organizasyon Oluştur',
    emptyJoinInvite: 'Davet Kodum Var',
    openShortcut: '⌘O ile değiştir',
  },
  themeToggle: { label: 'Tema' },
  notificationBell: {
    label: 'Bildirimler',
    empty: 'Bildirim yok',
    seeAll: 'Hepsini gör',
  },
  userMenu: {
    open: 'Kullanıcı menüsünü aç',
    profile: 'Profil',
    settings: 'Ayarlar',
    theme: { heading: 'Tema', light: 'Açık', dark: 'Koyu', system: 'Sistem' },
    language: { heading: 'Dil' },
    help: { docs: 'Yardım', shortcuts: 'Kısayollar', feedback: 'Geri bildirim' },
  },
  auth: { userMenu: { signOut: 'Çıkış yap' } },
};

const mockOrgs: Organization[] = [
  {
    id: 'org-a',
    name: 'Acme A.Ş.',
    role: 'OWNER',
  },
];

const mockStores: Store[] = [
  {
    id: 'store-1',
    name: 'Trendyol Acme TR',
    platform: 'TRENDYOL',
  },
];

interface RenderProps {
  orgs?: Organization[];
  stores?: Store[];
  activeOrgId?: string | undefined;
  activeStoreId?: string | undefined;
  onSelectOrg?: (id: string) => void;
  onSelectStore?: (id: string) => void;
  onSelectScope?: (orgId: string, storeId: string, storeName: string) => void;
}

function renderShell(props: RenderProps = {}) {
  return render(
    <NextIntlClientProvider locale="tr" messages={messages}>
      <AppShell
        orgs={props.orgs ?? mockOrgs}
        stores={props.stores ?? mockStores}
        activeOrgId={props.activeOrgId ?? 'org-a'}
        activeStoreId={props.activeStoreId ?? 'store-1'}
        onSelectOrg={props.onSelectOrg ?? vi.fn()}
        onSelectStore={props.onSelectStore ?? vi.fn()}
        onSelectScope={props.onSelectScope ?? vi.fn()}
        usePreviewStores={useSwitcherPreviewStores}
      >
        <div data-testid="page-content">Hello dashboard</div>
      </AppShell>
    </NextIntlClientProvider>,
  );
}

describe('AppShell', () => {
  it('renders children inside the <main> landmark', () => {
    renderShell();
    const main = screen.getByRole('main');
    expect(main).toBeInTheDocument();
    expect(main).toContainElement(screen.getByTestId('page-content'));
  });

  it('renders at least one SidebarTrigger (localized accessible name)', () => {
    renderShell();
    // Both desktop (sidebar header) + mobile (inline header) triggers render to the DOM.
    // CSS controls which is visible by viewport.
    const triggers = screen.getAllByRole('button', { name: /kenar çubuğunu/i });
    expect(triggers.length).toBeGreaterThanOrEqual(1);
  });

  it('renders the OrgStoreSwitcher with the active org name', () => {
    renderShell();
    expect(screen.getByText('Acme A.Ş.')).toBeInTheDocument();
  });

  it('renders desktop and mobile triggers so CSS can pick which to show', () => {
    renderShell();
    // Desktop trigger lives inside the SidebarHeader; mobile trigger is in the
    // mobile-only inline header at the top of <SidebarInset>.  Both should
    // render to the DOM regardless of viewport — CSS handles visibility.
    const triggers = screen.getAllByRole('button', { name: /kenar çubuğunu/i });
    expect(triggers.length).toBeGreaterThanOrEqual(2);
  });

  it('renders top-level nav entries with translated labels', () => {
    renderShell();
    expect(screen.getByText('Pano')).toBeInTheDocument();
    expect(screen.getByText('Siparişler')).toBeInTheDocument();
    expect(screen.getByText('Ürünler')).toBeInTheDocument();
  });

  it('the notification bell shows no unread badge and an empty list', async () => {
    const { user } = renderShell();
    const { label, empty } = messages.notificationBell;
    // The mobile header bell and the desktop sidebar bell both render to the DOM; CSS picks
    // one per viewport, so each must be checked.
    const bells = screen.getAllByRole('button', { name: label });
    expect(bells).toHaveLength(2);

    for (const bell of bells) {
      expect(bell).not.toHaveTextContent(/\d/);
      await user.click(bell);
      expect(await screen.findByText(empty)).toBeInTheDocument();
      await user.keyboard('{Escape}');
      await waitFor(() => expect(screen.queryByText(empty)).not.toBeInTheDocument());
    }
  });
});
