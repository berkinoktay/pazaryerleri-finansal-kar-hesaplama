import { onlineManager, type QueryClient } from '@tanstack/react-query';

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
