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
