import { beforeEach, describe, expect, it, vi } from 'vitest';

import { announceBulkWrite } from '@/features/products/lib/bulk-write-toast';

const toastSuccess = vi.hoisted(() => vi.fn());
const toastInfo = vi.hoisted(() => vi.fn());
vi.mock('sonner', () => ({ toast: { success: toastSuccess, info: toastInfo, error: vi.fn() } }));

const MESSAGES = { changed: 'changed message', unchanged: 'unchanged message' } as const;

describe('announceBulkWrite', () => {
  beforeEach(() => {
    toastSuccess.mockClear();
    toastInfo.mockClear();
  });

  it('a changed count above 0 shows the changed message as success', () => {
    announceBulkWrite(3, MESSAGES);

    expect(toastSuccess).toHaveBeenCalledTimes(1);
    expect(toastSuccess).toHaveBeenCalledWith(MESSAGES.changed);
    expect(toastInfo).not.toHaveBeenCalled();
  });

  it('a changed count of 0 shows the unchanged message as info', () => {
    announceBulkWrite(0, MESSAGES);

    expect(toastInfo).toHaveBeenCalledTimes(1);
    expect(toastInfo).toHaveBeenCalledWith(MESSAGES.unchanged);
    expect(toastSuccess).not.toHaveBeenCalled();
  });
});
