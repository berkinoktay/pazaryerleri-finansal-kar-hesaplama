import type { DownloadedFile } from '@/lib/binary-download';

/**
 * A downloaded campaign export: the file bytes plus the server-chosen name (`.xlsx` or
 * `.zip`). The filename parser and the shape are shared (`@/lib/binary-download`).
 */
export type WorkbookExportFile = DownloadedFile;
