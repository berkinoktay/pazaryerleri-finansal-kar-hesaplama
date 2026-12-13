import { toast } from 'sonner';

/** The two messages a bulk cost write can end with, already translated. */
export interface BulkWriteMessages {
  /** Shown when the server changed at least one variant. */
  changed: string;
  /** Shown when the server changed no variant: the selection already had this cost. */
  unchanged: string;
}

/**
 * Announces a finished bulk cost write with the count the server reports, not
 * the selection size: variants that already had the cost are not counted. A
 * count of 0 is a neutral note (info), any other count a success.
 */
export function announceBulkWrite(changedVariantCount: number, messages: BulkWriteMessages): void {
  if (changedVariantCount === 0) {
    toast.info(messages.unchanged);
    return;
  }
  toast.success(messages.changed);
}
