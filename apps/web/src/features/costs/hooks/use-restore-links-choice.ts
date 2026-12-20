'use client';

import * as React from 'react';

import { RESTORE_LINKS_DEFAULT } from '../lib/restore-links';
import type { RestoreLinksMode } from '../types/cost-profile.types';

export interface RestoreLinksChoice {
  /** The selected mode, for rendering: the radios, the confirm label and its tone. */
  links: RestoreLinksMode;
  /** Selects a mode. Stable. */
  setLinks: (next: RestoreLinksMode) => void;
  /**
   * The selected mode for the restore action. The today-impact gate captures the action
   * when `run` is called, before the seller chooses, so the action reads the choice
   * through here when it runs. Stable.
   */
  readLinks: () => RestoreLinksMode;
  /**
   * Back to keeping the links. Call it before every run, so a choice never carries over
   * into the next dialog (where the choice may not even be offered). Stable.
   */
  reset: () => void;
}

/**
 * The links choice of a restore confirm. State drives what the dialog renders; a ref
 * mirrors it for the action, which the gate holds from before the choice was made. No
 * fetching: the restore write and the preview live in their own hooks.
 */
export function useRestoreLinksChoice(): RestoreLinksChoice {
  const [links, setLinksState] = React.useState<RestoreLinksMode>(RESTORE_LINKS_DEFAULT);
  const linksRef = React.useRef<RestoreLinksMode>(RESTORE_LINKS_DEFAULT);

  const setLinks = React.useCallback((next: RestoreLinksMode): void => {
    linksRef.current = next;
    setLinksState(next);
  }, []);

  const readLinks = React.useCallback((): RestoreLinksMode => linksRef.current, []);

  const reset = React.useCallback((): void => {
    linksRef.current = RESTORE_LINKS_DEFAULT;
    setLinksState(RESTORE_LINKS_DEFAULT);
  }, []);

  return { links, setLinks, readLinks, reset };
}
