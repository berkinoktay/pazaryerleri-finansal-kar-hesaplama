import { afterEach, describe, expect, it, vi } from 'vitest';

import { focusFirst, focusIfLost, isFocusLost, returnFocusOnClose } from '@/lib/is-focus-lost';

function blurActive(): void {
  if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
}

function mountButton(label: string, options: { disabled?: boolean } = {}): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = label;
  button.disabled = options.disabled ?? false;
  document.body.append(button);
  return button;
}

/**
 * A plain span: a browser does not focus it. happy-dom focuses any element, so its focus()
 * is stubbed to do what a browser does (nothing).
 */
function mountPlainSpan(): HTMLSpanElement {
  const span = document.createElement('span');
  document.body.append(span);
  vi.spyOn(span, 'focus').mockImplementation(() => {});
  return span;
}

describe('isFocusLost', () => {
  afterEach(() => {
    document.body.replaceChildren();
  });

  it('is true when the focus sits on the body', () => {
    blurActive();
    expect(document.activeElement).toBe(document.body);
    expect(isFocusLost()).toBe(true);
  });

  it('is false while a connected control holds the focus', () => {
    const button = document.createElement('button');
    document.body.append(button);
    button.focus();
    expect(isFocusLost()).toBe(false);
  });

  it('is true once the focused control leaves the DOM', () => {
    const input = document.createElement('input');
    document.body.append(input);
    input.focus();
    input.remove();
    expect(isFocusLost()).toBe(true);
  });
});

describe('focusFirst', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    document.body.replaceChildren();
  });

  it('skips missing, removed, disabled and unfocusable candidates and focuses the next one', () => {
    blurActive();
    const removed = document.createElement('button');
    const disabled = mountButton('Disabled', { disabled: true });
    const span = mountPlainSpan();
    const target = mountButton('Target');

    expect(focusFirst(null, undefined, removed, disabled, span, target)).toBe(true);
    expect(target).toHaveFocus();
  });

  it('returns false and leaves the focus alone when no candidate takes it', () => {
    blurActive();
    const removed = document.createElement('button');
    const disabled = mountButton('Disabled', { disabled: true });
    const span = mountPlainSpan();

    expect(focusFirst(null, undefined, removed, disabled, span)).toBe(false);
    expect(document.activeElement).toBe(document.body);
  });
});

describe('focusIfLost', () => {
  afterEach(() => {
    document.body.replaceChildren();
  });

  it('leaves a focus that already moved on', () => {
    const outside = mountButton('Outside');
    const target = mountButton('Target');
    outside.focus();

    expect(focusIfLost(target)).toBe(false);
    expect(outside).toHaveFocus();
  });

  it('focuses the candidate while the focus is lost', () => {
    blurActive();
    const target = mountButton('Target');

    expect(focusIfLost(target)).toBe(true);
    expect(target).toHaveFocus();
  });
});

describe('returnFocusOnClose', () => {
  afterEach(() => {
    document.body.replaceChildren();
  });

  it('always prevents the default return, whether it moves the focus or not', () => {
    const outside = mountButton('Outside');
    const target = mountButton('Target');

    outside.focus();
    const kept = new Event('close', { cancelable: true });
    returnFocusOnClose(kept, target);
    expect(kept.defaultPrevented).toBe(true);
    expect(outside).toHaveFocus();

    outside.blur();
    const handedOver = new Event('close', { cancelable: true });
    returnFocusOnClose(handedOver, target);
    expect(handedOver.defaultPrevented).toBe(true);
    expect(target).toHaveFocus();
  });

  it('prevents the default return when no candidate is left', () => {
    blurActive();
    const event = new Event('close', { cancelable: true });

    returnFocusOnClose(event, null);
    expect(event.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(document.body);
  });
});
