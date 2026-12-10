'use client';

import { useMutation } from '@tanstack/react-query';
import { useRouter } from 'next/navigation';

import { DEFAULT_REDIRECT_PATH, safeRedirectPath } from '@/lib/safe-redirect';
import { createClient } from '@/lib/supabase/client';

export interface SignInInput {
  email: string;
  password: string;
  /**
   * Where to send the user after a successful sign-in (the `?redirect=` query
   * parameter). Followed only as a same-origin relative path; missing or
   * anything else goes to `DEFAULT_REDIRECT_PATH`.
   */
  redirect?: string;
}

/**
 * Sign in with email + password via Supabase Auth. On success, pushes
 * the user to `redirect` (validated by `safeRedirectPath`, else
 * `DEFAULT_REDIRECT_PATH`) and calls `router.refresh()`
 * so Server Components and the proxy see the fresh session cookie.
 *
 * Uses a browser Supabase client — the cookie side-effect is handled
 * by `@supabase/ssr`. No Server Action needed for the thin MVP.
 */
export function useSignIn() {
  const router = useRouter();
  const supabase = createClient();

  return useMutation({
    mutationFn: async ({ email, password }: SignInInput) => {
      const { data, error } = await supabase.auth.signInWithPassword({ email, password });
      if (error !== null) throw error;
      return data;
    },
    onSuccess: (_data, variables) => {
      router.push(safeRedirectPath(variables.redirect, DEFAULT_REDIRECT_PATH));
      router.refresh();
    },
  });
}
