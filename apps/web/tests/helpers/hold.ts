/** A pending answer the test releases: an MSW handler awaits `promise` until `release` runs. */
export function hold(): { promise: Promise<void>; release: () => void } {
  let release = (): void => {};
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}
