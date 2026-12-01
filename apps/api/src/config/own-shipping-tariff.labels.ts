// Turkish text of the seller's own shipping tariff file (A project PR-6a). The
// template is written with these labels and an upload is matched against them, so
// both directions use this one copy. Code elsewhere references the names, never the
// text.

export const OWN_SHIPPING_TARIFF_LABELS = {
  /** The sheet the template writes and an upload is read from. */
  sheetName: 'Kargo Tarifesi',
  /** Header of column A: the desi tier. */
  desiHeader: 'Desi',
  /** Header of column B: the VAT-excluded price in TRY. */
  priceHeader: 'Fiyat (KDV hariç, TL)',
  /** Download filename stem (ASCII; the store part is appended by the route). */
  fileNameStem: 'kargo-tarifesi',
} as const;
