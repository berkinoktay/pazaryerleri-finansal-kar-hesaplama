import React from 'react';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { LoginForm } from '@/features/auth/components/login-form';
import trMessages from '../../../../messages/tr.json';

import { render, screen, waitFor } from '../../../helpers/render';

// The query string the form reads and the router it navigates with, per test.
const navigation = vi.hoisted(() => ({
  search: '',
  push: vi.fn(),
  refresh: vi.fn(),
}));

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(navigation.search),
  useRouter: () => ({ push: navigation.push, refresh: navigation.refresh }),
}));

vi.mock('@/i18n/navigation', () => ({
  Link: ({ href, children, ...props }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}));

vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({
    auth: {
      signInWithPassword: () => Promise.resolve({ data: {}, error: null }),
    },
  }),
}));

const LOGIN = trMessages.auth.login;

function renderForm() {
  return render(
    <NextIntlClientProvider messages={trMessages} locale="tr">
      <LoginForm />
    </NextIntlClientProvider>,
  );
}

async function signInWithRedirect(redirect: string): Promise<void> {
  navigation.search = new URLSearchParams({ redirect }).toString();
  const { user } = renderForm();

  await user.type(screen.getByRole('textbox', { name: LOGIN.email }), 'seller@example.com');
  await user.type(screen.getByLabelText(LOGIN.password), 'correct-password');
  await user.click(screen.getByRole('button', { name: LOGIN.submit }));
}

describe('<LoginForm>', () => {
  beforeEach(() => {
    navigation.search = '';
    navigation.push.mockClear();
    navigation.refresh.mockClear();
  });

  it('surfaces a callback error from ?error=otp_expired', () => {
    navigation.search = 'error=otp_expired';
    renderForm();

    expect(screen.getByText(trMessages.auth.callback.errors.otp_expired)).toBeInTheDocument();
  });

  it('follows a same-origin redirect parameter after signing in', async () => {
    await signInWithRedirect('/orders');

    await waitFor(() => expect(navigation.push).toHaveBeenCalledWith('/orders'));
  });

  it('sends the user to the dashboard when the redirect parameter points off-site', async () => {
    await signInWithRedirect('https://evil.example');

    await waitFor(() => expect(navigation.push).toHaveBeenCalledWith('/dashboard'));
    expect(navigation.push).not.toHaveBeenCalledWith('https://evil.example');
  });
});
