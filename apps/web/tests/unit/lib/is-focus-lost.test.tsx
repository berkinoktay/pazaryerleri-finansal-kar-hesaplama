import { afterEach, describe, expect, it } from 'vitest';

import { isFocusLost } from '@/lib/is-focus-lost';

describe('isFocusLost', () => {
  afterEach(() => {
    document.body.replaceChildren();
  });

  it('is true when the focus sits on the body', () => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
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
