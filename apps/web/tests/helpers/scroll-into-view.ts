import { vi } from 'vitest';

/** One recorded `scrollIntoView` call: the element it was called on and its options. */
export interface ScrollIntoViewCall {
  target: Element;
  options: boolean | ScrollIntoViewOptions | undefined;
}

export interface ScrollIntoViewSpy {
  calls: ScrollIntoViewCall[];
  /** The element of the call at `index`; throws when there is no such call. */
  targetAt: (index: number) => HTMLElement;
  restore: () => void;
}

/**
 * Records every `Element.prototype.scrollIntoView` call (happy-dom's own does nothing).
 * setup.ts does not restore mocks: call `restore` in a `finally` block.
 */
export function spyOnScrollIntoView(): ScrollIntoViewSpy {
  const calls: ScrollIntoViewCall[] = [];
  const spy = vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(function (
    this: Element,
    options,
  ) {
    calls.push({ target: this, options });
  });
  return {
    calls,
    targetAt: (index) => {
      const target = calls[index]?.target;
      if (!(target instanceof HTMLElement)) {
        throw new Error(`no scrollIntoView call at ${index.toString()}`);
      }
      return target;
    },
    restore: () => spy.mockRestore(),
  };
}
