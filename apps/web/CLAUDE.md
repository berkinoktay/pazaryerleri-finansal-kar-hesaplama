# CLAUDE.md — PazarSync Frontend

Read `docs/SECURITY.md` before working on auth, store management, credentials or any screen that displays tenant data. The frontend rules that follow from it:

- The client is never trusted. A role check in the UI (hiding a delete button from a VIEWER) is UX only: the backend enforces every permission, and an attacker can call the API directly.
- Store credentials are write-only from the UI; never request them back for display, not even masked.
- Never log orders, customer data or credentials: browser logs persist and leak through support screenshots.
- Do not reveal whether a resource exists in another tenant. The backend answers 404 for unauthorized access; show "not found", not "no permission".
- Every API call goes through the typed client (below), never raw `fetch()`.

## State and components

- Server Components by default; `'use client'` only where interactivity needs it. Effects only sync with external systems; derive state during render. `/vercel-react-best-practices` holds the general React and Next.js rules.
- URL state (filters, pagination, tab, store selection) lives in `nuqs`, server state in React Query, local UI state in `useState`. No Zustand unless there is a concrete reason that none of these fits.
- Next.js 16: `params` and `searchParams` are async, request interception is `proxy.ts`, parallel routes need explicit `default.tsx`, every page exports `metadata`. Forms use React Hook Form with the Zod resolver.
- Every UI is mobile responsive from the start, not as a follow-up.
- `React.memo` only after profiling. Lists past about 50 rows use `@tanstack/react-virtual`, images use `next/image` with dimensions, and heavy client libraries (charts, editors) are loaded with a dynamic import.

## Auth (Supabase SSR)

There are three Supabase clients, one per execution context, because each context reads and writes cookies differently. Mixing them desyncs the session silently.

| Use from                                     | Import                                              |
| -------------------------------------------- | --------------------------------------------------- |
| Client Components                            | `createClient` from `@/lib/supabase/client`         |
| Server Components / Actions / Route Handlers | `createClient` from `@/lib/supabase/server` (async) |
| `proxy.ts`                                   | `updateSession` from `@/lib/supabase/middleware`    |

- `proxy.ts` runs before every server render. `updateSession()` rotates near-expiry tokens and classifies the session as `authenticated`, `anonymous` or `unavailable`, then the proxy applies `decideRouteAccessForPaths()` from `@/lib/route-access` (pure and unit-tested; the route lists and the decision live there). The proxy's check is a routing decision, not an identity: the API verifies the token on every request.
- A new protected route is added to `API_GATED_ROUTES` when every page under it reads user-specific data only through the API, or to `SELF_RENDERED_PROTECTED_ROUTES` when it renders without an API call; a guest-only route goes to `GUEST_ONLY_ROUTES`. A unit test fails when a `(dashboard)` route folder is missing from `API_GATED_ROUTES`. The decision covers every decoded form of the path and fails closed on paths it cannot normalize, so an encoded path cannot skip it.
- When Supabase Auth cannot be reached (auth-js `AuthRetryableFetchError` only), API-gated pages continue and the API decides; `/design` and `/auth/verified` redirect to `/login`. A GoTrue 500 or 429, a missing session and a rejected token all count as anonymous. `/reset-password` is deliberately not guest-only, because a recovery-session user must reach it.
- Every Supabase Auth operation goes through the hooks in `@/features/auth/hooks/*` (`useSignIn`, `useSignUp`, `useSignOut`, `useForgotPassword`, `useResetPassword`, `useCurrentUser`), never `supabase.auth.*` in a component: the hooks run `router.refresh()` so the proxy re-evaluates the session, and they clear the query cache.
- Sign-in's `?redirect=` and the email callback's `?next=` go through `safeRedirectPath` (`@/lib/safe-redirect`), which follows only a same-origin relative path.
- `/auth/callback` is a Route Handler outside the `[locale]` group, so its URL stays stable across locales (the Supabase dashboard config depends on it).
- `SessionExpiredHandler` (in `[locale]/layout.tsx`) reacts to the `AUTH_SESSION_EXPIRED` event the API client dispatches on a 401: sign out, clear cache, toast, redirect to `/login`, guarded so parallel 401s run it once. A 503 `AUTH_UNAVAILABLE` never signs the user out.
- Every auth form is `<form method="post" noValidate onSubmit={form.handleSubmit(onSubmit)}>`. `method="post"` keeps credentials out of URLs, history and logs if JS fails to hydrate; `noValidate` leaves the Zod `FormMessage` as the only field-error UI.
- `supabase/config.toml` `site_url` and `additional_redirect_urls` list every host:port the app is served on (both `localhost:3000` and `127.0.0.1:3000`). A mismatch silently falls back to `site_url`, and the confirmation link opens the landing page instead of `/auth/callback`. Supabase needs `supabase stop && supabase start` after the edit.

## API calls and React Query

- Client Components use `apiClient` from `@/lib/api-client/browser`; its middleware attaches the bearer token on every request. When a session refresh fails for a retryable reason, `readAccessToken` throws an `AUTH_UNAVAILABLE` `ApiError` and no request is sent. Server code calls `getServerApiClient()` from `@/lib/api-client/server` per request, never at module scope, because cookies are request-scoped and a shared client would leak sessions across requests.
- The client is typed by `paths` and `components` from `@pazarsync/api-client`; response types come from `components['schemas'][…]`. Path keys are `/v1/...`, so `baseUrl` does not include `/v1`. After a backend route change, `pnpm api:sync` refreshes the types and TypeScript surfaces the breakage.
- API functions live in `src/features/<feature>/api/<feature>.api.ts` and always throw with `throwApiError`, never `new Error(JSON.stringify(error))`, because the helper keeps `status`, `code` and `problem.errors[]` for hooks and forms to branch on:

```typescript
export async function listOrganizations(): Promise<Organization[]> {
  const { data, error, response } = await apiClient.GET('/v1/organizations', {});
  if (error !== undefined) throwApiError(error, response);
  return data.data;
}
```

- React Query hooks wrap those functions in `src/features/<feature>/hooks/`, and every feature has a query key factory (`orderKeys.all / lists() / list(filters) / details() / detail(id)`) so invalidation stays precise. Components never call `useQuery` with inline keys or raw fetches.

## Error handling

- `ApiError` (`@/lib/api-error`) carries `status`, `code`, `detail` and `problem`. `supabaseAuthErrorKey(err)` maps a Supabase `AuthApiError.code` to an `auth.errors.supabase.*` key for every auth form.
- `src/providers/query-provider.tsx` registers `QueryCache`/`MutationCache` `onError`, which toasts `common.errors.<code>` for any unhandled `ApiError`. It silences `UNAUTHENTICATED` (session-expired flow), `VALIDATION_ERROR` (forms show inline errors) and `NETWORK_ERROR` while offline (`NetworkStatusBanner` handles it). `AUTH_UNAVAILABLE` and online `NETWORK_ERROR` toast with fixed ids, so many failing queries show one toast. A request that never reaches the API becomes a `NETWORK_ERROR` `ApiError` with the fetch error as `cause`; an aborted request keeps its abort error. Retries stop at once on 4xx and retry 5xx/network once.
- `QueryProvider` calls `useTranslations`, so it is mounted below `NextIntlClientProvider`, in `[locale]/layout.tsx`, never in the root `app/layout.tsx` (it failed at runtime during SSR when inverted). Any new provider that needs i18n mounts there too.
- Hooks do not hand-roll generic toasts on top of the global one. A hook that renders its own error UI sets `meta: { silent: true }`, as do display-only queries whose failure is cosmetic (`useCurrentUser`, `useMe`).
- Mutations that post validated payloads show backend field errors inline: on `VALIDATION_ERROR` the form feeds each `error.problem.errors[]` issue into `form.setError(issue.field, { type: 'server', message: issue.code })`, and the same i18n key as the client-side Zod error renders it (`create-organization-form.tsx` is the example).
- Campaign workbook uploads show their refusals inline in `WorkbookUploadDialog`: a 422 on `file`, a 413 and 409 `UPLOAD_QUOTA_EXCEEDED` through `useWorkbookErrorMessage`, other field issues through `UploadUnplacedIssues`. Each workbook file code maps to a message bucket in `features/campaigns/lib/workbook-error-bucket.ts` (a complete `Record`, so a new code fails to compile until it has one); a page overrides a bucket only with a typed full message key in `WORKBOOK_VERTICALS`. Other workbook 409s toast through `KNOWN_CODES`.
- A new error code (backend class, translations, `KNOWN_CODES`, Supabase `CODE_MAP`) follows the `add-api-route` skill.
- Every route segment that can throw during render has an `error.tsx` that renders the shared `ErrorFallback` and passes `retry` through: `retry` re-fetches the segment from the server, while `reset` re-renders the client payload and a Server Component error throws again. Do not fork `ErrorFallback`; extend the `errorBoundary.*` namespace and a `variant` prop. The dashboard layout (`loadDashboardScope`) throws on failed organization or store requests, which `[locale]/error.tsx` catches above the shell, while `(dashboard)/error.tsx` catches page throws inside it. `ErrorFallback` shows a copyable support id (Destek kimliği) from `ApiError.requestId` or Next's `digest`. The localized 404 is `[locale]/not-found.tsx` with copy under `notFound.*`.

## Styling and design system

- Tailwind v4, token first. Tokens live in `src/app/tokens/*.css` and `globals.css` wires them through `@theme inline`. A missing value extends the tokens; component code has no arbitrary values (ESLint blocks `bg-[#…]`, `p-[13px]`). Conditional classes use `cn()`.
- Inline `style={}` only for truly runtime-dynamic values (progress width, drag offset), each marked `// runtime-dynamic: <reason>` so review can tell them apart.
- `--spacing-*` drives both spacing and sizing in Tailwind v4, and our semantic scale (`--space-xs` … `--space-5xl`) makes `max-w-md` resolve to 16px instead of 28rem. ESLint blocks the old `max-w-(xs…7xl)` names; use the role tokens in `src/app/tokens/spacing.css` (`max-w-form`, `max-w-modal`, `max-w-sheet`, `max-w-input`, `max-w-content-max`, …) and add a new `--size-<role>` there when a role is missing.
- Alpha shortcuts (`bg-muted/50`, `border-white/10`) usually mean a palette step is missing, and they turn into flat mud in dark mode. Add a named surface token instead; keep alpha for genuinely dynamic backdrops such as a scrim over scrolling content. Writing `/<number>` twice in one component means a token is needed.
- Breakpoints go where the content breaks (usually `sm`, `md`, `lg` are enough). Touch targets grow under `pointer-coarse:` (44px), and hover-only affordances are guarded with `(hover: hover)`, independent of viewport width.
- Dark mode is its own design, not an inversion. Raised surfaces need the outer shadow plus the inset top highlight already in the `--shadow-*` tokens, so never hand-roll shadows. Semantic tones pair `text-<tone>` with `bg-<tone>-surface`, and solid `bg-<tone>` with `text-<tone>-foreground` (on a surface the foreground is near-invisible). `text-<tone>` must reach 4.5:1 on `bg-background`, `bg-card` and its own surface in both modes, and the four tones (`success`, `warning`, `destructive`, `info`) change together. Chart series read `var(--color-<key>)` through the `ChartContainer` config, never raw `var(--chart-N)`, so the dark palette applies.
- The aesthetic is locked in the tokens (OKLCH palette tinted toward hue 265, Host Grotesk, the `--space-*` 4pt scale, dual-mode shadows), and marketing, auth and onboarding use the same system. A genuinely new visual direction goes through `/ui-design-system`.

## UI workflow

Before writing UI, look in this order: `src/components/patterns/` (PazarSync composites), `src/components/ui/` (installed shadcn primitives), the shadcn registry (`pnpm dlx shadcn@latest add <name>`), and only then a custom component composed from `ui/` and `patterns/`. A forked primitive drifts from the tokens, so style changes go to the token layer or a `patterns/` wrapper. Invoke `/ui-ux-pro-max` at the start of any UI task and `/ui-design-system` when extending tokens, primitives or patterns. The live showcase is under `/design/*` (tokens, primitives, patterns, data, layout demo, manifest and checklist) behind the auth gate.

| `src/components/` folder | Purpose                                                                    |
| ------------------------ | -------------------------------------------------------------------------- |
| `ui/`                    | Raw shadcn/ui primitives                                                   |
| `patterns/`              | PazarSync composites on `ui/` (currency cells, stat cards, charts, tables) |
| `layout/`                | App shell, rails, navigation config                                        |
| `brand/`                 | Logo, wordmark, brand marks                                                |
| `common/`                | Cross-feature UI utilities not tied to one feature                         |
| `showcase/`              | Design-system demo components, rendered only under `(showcase)` routes     |

A new top-level folder there needs a row in this table. Feature components stay in `src/features/<feature>/components/` until a second feature needs them.

## SSR safety

The root `<html>` has `suppressHydrationWarning` only because the theme provider's head script (`THEME_INIT_SCRIPT`) sets `class` and `color-scheme` before hydration. Everywhere else, server and client render identical markup. Five mismatches have already shipped and been reverted:

1. Reading `theme` during render: render both icons and let the `dark:` variant swap them; when CSS cannot (Sonner's `theme` prop), gate with `useIsMounted()` or `<ClientOnly>`.
2. `new Date()` / `Date.now()` / `Math.random()` in the render path or at module scope of a client file: compute time-dependent labels after mount, with a deterministic fallback. Showcase mock dates are hard-coded ISO strings.
3. A `<button>` inside a `<button>`, typically an addon inside a Radix trigger: use `<span role="button" tabIndex={0}>` with Enter/Space handling.
4. A next-intl format preset that is not registered falls back to platform-dependent output: all presets live in `src/i18n/formats.ts` and are used by name.
5. `useIsFetching`, `useIsMutating` or `queryClient.isFetching()` driving markup: gate the value on `useIsMounted()` while the hooks stay unconditional (`const isFetching = mounted && liveFetchCount > 0`), because a layout-level provider may already be fetching when the page hydrates. Per-query `useQuery` flags are safe.

The shared toolkit is `useIsMounted()` (`@/lib/use-is-mounted`), `<ClientOnly>` (`@/components/common/client-only`) and `FORMATS` (`@/i18n/formats`).

## Testing

The file extension picks the environment (`vitest.config.ts`):

| Project     | Files                         | Environment | Setup                                    |
| ----------- | ----------------------------- | ----------- | ---------------------------------------- |
| `unit-node` | `tests/unit/**/*.test.ts`     | node        | `tests/setup-node.ts` (no DOM, no MSW)   |
| `unit-dom`  | `tests/unit/**/*.test.tsx`    | happy-dom   | `tests/setup.ts` (jest-dom + MSW server) |
| `component` | `tests/component/**/*.test.*` | happy-dom   | `tests/setup.ts`                         |

- A pure unit test is a `.ts` file and skips the DOM and MSW setup. Anything that renders, touches `document`/`window` or needs MSW is `.tsx`, even without JSX; `fetch()` throws in the node project, so a misplaced HTTP test fails loudly. `test:unit` runs both unit projects, `test:component` the component project.
- The DOM is happy-dom, not jsdom: jsdom isolates fetch per realm, so MSW v2's `setupServer` never sees the test's requests and hook tests hang.
- Required: an MSW test for every React Query hook in `features/*/hooks/`, and a component test for forms, modals, wizards and other interactive components. Pure presentational components, shadcn re-exports and trivial wrappers need none.
- Hook tests use MSW and never mock `apiClient` or `@pazarsync/api-client`, because the point of the typed client is type safety from the backend Zod schema to the hook. Default handlers are in `tests/helpers/msw.ts`; override per test with `server.use(...)`.
- Render with `tests/helpers/render.tsx` (QueryClient plus a `user` for `userEvent`). Query by role before test id, use `userEvent` instead of `fireEvent`, assert on what the user sees, and write no snapshot tests.
