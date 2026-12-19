import { onlineManager, type QueryClient } from '@tanstack/react-query';
import { act } from '@testing-library/react';

/**
 * Runs `body` while the online manager reports offline. Afterwards the cache is cleared
 * before the manager goes back online: a write that paused would otherwise resume and reach
 * the next test's handlers.
 */
export async function whileOffline(
  queryClient: QueryClient,
  body: () => Promise<void>,
): Promise<void> {
  onlineManager.setOnline(false);
  try {
    await body();
  } finally {
    queryClient.clear();
    onlineManager.setOnline(true);
  }
}

/**
 * Flips the online manager inside `act`: a mounted component that reads the connection
 * (`useIsOnline`) re-renders before the next assertion.
 */
export function setOnlineInAct(online: boolean): void {
  act(() => {
    onlineManager.setOnline(online);
  });
}

/**
 * `whileOffline` for rendered components: the connection drops and comes back inside `act`.
 * Called with a surface already open, it models a drop while the seller is on it.
 */
export async function whileOfflineRendered(
  queryClient: QueryClient,
  body: () => Promise<void>,
): Promise<void> {
  setOnlineInAct(false);
  try {
    await body();
  } finally {
    queryClient.clear();
    setOnlineInAct(true);
  }
}

/** Goes back online and resumes every paused mutation, as the client does on reconnect. */
export async function reconnect(queryClient: QueryClient): Promise<void> {
  onlineManager.setOnline(true);
  await queryClient.resumePausedMutations();
}

/** Whether a mutation in the cache waits for the network instead of having settled. */
export function hasPausedMutation(queryClient: QueryClient): boolean {
  return queryClient
    .getMutationCache()
    .getAll()
    .some((mutation) => mutation.state.isPaused);
}

/**
 * The reason `write` rejected with, or `undefined` when it resolved. The handler is attached
 * at once, so a rejection that lands while the test waits is never reported as unhandled.
 */
export function rejectionOf(write: Promise<unknown>): Promise<unknown> {
  return write.then(
    () => undefined,
    (error: unknown) => error,
  );
}
