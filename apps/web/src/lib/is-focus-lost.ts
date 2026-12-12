/**
 * True when nothing useful holds the focus: it fell to the body, or it still points at a
 * node that left the DOM (a field that unmounted under the focus, a dialog's removed
 * trigger). A close handler uses it to hand the focus to a sensible control without taking
 * a focus the user already moved on.
 */
export function isFocusLost(): boolean {
  const active = document.activeElement;
  return active === null || active === document.body || !active.isConnected;
}

/** A control that may take the focus; a ref that is not mounted yet is null. */
type FocusCandidate = HTMLElement | null | undefined;

/**
 * Focuses the first candidate that takes the focus and says whether one did. A missing,
 * removed or disabled candidate is skipped, and so is one whose `focus()` leaves the focus
 * elsewhere (a plain span): the next candidate is tried. Never throws.
 */
export function focusFirst(...candidates: FocusCandidate[]): boolean {
  for (const candidate of candidates) {
    if (candidate === null || candidate === undefined) continue;
    if (!candidate.isConnected || candidate.matches(':disabled')) continue;
    candidate.focus();
    if (document.activeElement === candidate) return true;
  }
  return false;
}

/**
 * Hands the focus to the first candidate that takes it, but only while the focus is lost
 * (see `isFocusLost`): a focus the user already moved on stays where it went.
 */
export function focusIfLost(...candidates: FocusCandidate[]): boolean {
  return isFocusLost() && focusFirst(...candidates);
}

/**
 * The `onCloseAutoFocus` of a dialog or popover with no trigger of its own to return to:
 * stops Radix's own return (it would leave the focus on the body) and hands the focus to
 * the first candidate that takes it, while the focus is lost.
 */
export function returnFocusOnClose(event: Event, ...candidates: FocusCandidate[]): void {
  event.preventDefault();
  focusIfLost(...candidates);
}
