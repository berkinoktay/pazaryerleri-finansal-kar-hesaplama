import type { RestoreLinksMode } from '../types/cost-profile.types';

/**
 * The mode every restore dialog opens with: keeping the links is what a restore did before
 * the choice existed, and removing them is irreversible, so it is never preselected.
 */
export const RESTORE_LINKS_DEFAULT: RestoreLinksMode = 'KEEP';

/** Tone of the restore confirm button per mode: removing the links cannot be undone. */
export const RESTORE_CONFIRM_TONE: Record<RestoreLinksMode, 'default' | 'destructive'> = {
  KEEP: 'default',
  REMOVE: 'destructive',
};

/** `costs.restore` key of the restore confirm button label per mode. */
export const RESTORE_CONFIRM_LABEL_KEY: Record<RestoreLinksMode, 'confirmKeep' | 'confirmRemove'> =
  {
    KEEP: 'confirmKeep',
    REMOVE: 'confirmRemove',
  };

/**
 * `costs.restore` key of the success toast per mode. Its `count` is the server's
 * `changedVariantCount`, never the preview's: links can change between the two.
 */
export const RESTORE_TOAST_KEY: Record<RestoreLinksMode, 'toastKeep' | 'toastRemove'> = {
  KEEP: 'toastKeep',
  REMOVE: 'toastRemove',
};

// The Record above is complete by type, so its keys are every mode the API accepts.
const RESTORE_LINKS_MODE_SET: ReadonlySet<string> = new Set(Object.keys(RESTORE_CONFIRM_TONE));

/** Narrows a radio value to a restore mode. */
export function isRestoreLinksMode(value: string): value is RestoreLinksMode {
  return RESTORE_LINKS_MODE_SET.has(value);
}
