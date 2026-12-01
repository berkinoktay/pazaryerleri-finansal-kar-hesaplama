import { z } from '@hono/zod-openapi';

import { Platform, ShippingTariffSource } from '@pazarsync/db';

import { NameSchema, workbookFileField } from '../workbooks/form';

// Zod 4 takes the Prisma 7 object-style enum directly via `z.enum(...)`. Both
// `Platform` and `ShippingTariffSource` are emitted as `{...} as const` so the
// values are statically known and round-trip identical to the DB column.
export const ShippingTariffSourceSchema = z
  .enum(ShippingTariffSource)
  .openapi('ShippingTariffSource', {
    description: 'Which contract drives the shipping cost lookup for this store.',
    example: 'TRENDYOL_CONTRACT',
  });

export const ShippingCarrierSchema = z
  .object({
    id: z.string().uuid(),
    platform: z.enum(Platform),
    externalId: z.number().int(),
    code: z.string(),
    displayName: z.string(),
    supportsBaremDestek: z.boolean(),
    maxBaremDesi: z.number().int(),
    sortOrder: z.number().int(),
  })
  .openapi('ShippingCarrier');

export const ShippingConfigSchema = z
  .object({
    shippingTariffSource: ShippingTariffSourceSchema,
    defaultShippingCarrier: ShippingCarrierSchema.nullable(),
  })
  .openapi('ShippingConfig');

export const UpdateShippingConfigSchema = z
  .object({
    shippingTariffSource: ShippingTariffSourceSchema,
    defaultShippingCarrierId: z.string().uuid('INVALID_CARRIER_ID').nullable(),
  })
  .refine((v) => v.shippingTariffSource === 'OWN_CONTRACT' || v.defaultShippingCarrierId !== null, {
    message: 'SHIPPING_CARRIER_REQUIRED_FOR_TRENDYOL_CONTRACT',
    path: ['defaultShippingCarrierId'],
  })
  .openapi('UpdateShippingConfigInput');

// ─── Seller's own shipping tariff (A project PR-6a) ─────────────────────────

/** One desi tier of the seller's own tariff. Amounts are decimal strings, never floats. */
export const OwnShippingTariffRowSchema = z
  .object({
    desi: z.number().int().openapi({ example: 3 }),
    priceNet: z
      .string()
      .openapi({ description: 'Price excluding VAT (TRY), a decimal string.', example: '45.5' }),
    priceGross: z.string().nullable().openapi({
      description:
        'Price including VAT at `vatRate` (rounded to 2 decimals); null when `vatRate` is null.',
      example: '54.6',
    }),
  })
  .openapi('OwnShippingTariffRow');

export const OwnShippingTariffVersionSchema = z
  .object({
    id: z.string().uuid(),
    version: z
      .number()
      .int()
      .openapi({ description: 'Per-store version number, from 1.', example: 2 }),
    title: z.string().nullable().openapi({ example: 'Contract rates' }),
    effectiveFrom: z.string().datetime().openapi({
      description: 'When the version took effect (its write instant), ISO 8601 UTC.',
      example: '2026-11-30T09:15:00.000Z',
    }),
    createdAt: z.string().datetime().openapi({ example: '2026-11-30T09:15:00.000Z' }),
  })
  .openapi('OwnShippingTariffVersion');

export const OwnShippingTariffSchema = z
  .object({
    version: OwnShippingTariffVersionSchema.nullable().openapi({
      description: "The store's current version; null when the store never had a tariff.",
    }),
    vatRate: z
      .string()
      .nullable()
      .openapi({
        description:
          "VAT rate (percent) of the SHIPPING fee definition in force now for the store's " +
          'platform; null when none is in force.',
        example: '20',
      }),
    rows: z.array(OwnShippingTariffRowSchema).openapi({ description: 'Ascending by `desi`.' }),
  })
  .openapi('OwnShippingTariff');

export type OwnShippingTariffResponse = z.infer<typeof OwnShippingTariffSchema>;

export const ImportOwnShippingTariffFormSchema = z.object({
  file: workbookFileField('The own shipping tariff .xlsx (the downloaded template, filled in).'),
  title: NameSchema.optional().openapi({
    description:
      'Optional tariff title; without this field the current title is kept, and a title ' +
      'empty after trimming is stored as null.',
    example: 'Contract rates',
  }),
});

export const UpdateOwnShippingTariffSchema = z
  .object({
    title: NameSchema.nullable().openapi({
      description: 'The new tariff title; null or empty after trimming clears it.',
      example: 'Contract rates',
    }),
  })
  .openapi('UpdateOwnShippingTariffInput');

/**
 * Read-only response shape for the per-carrier tariff lookup. Both fee
 * tables are stringified Decimals (KDV hariç) — never floats — and the
 * Barem tier ranges are inclusive on both ends in keeping with the
 * existing seed data convention.
 */
export const CarrierDesiTariffRowSchema = z
  .object({
    desi: z.number().int(),
    priceNet: z.string(),
  })
  .openapi('CarrierDesiTariffRow');

export const CarrierBaremTariffRowSchema = z
  .object({
    minOrderAmount: z.string(),
    maxOrderAmount: z.string(),
    priceNet: z.string(),
  })
  .openapi('CarrierBaremTariffRow');

export const CarrierTariffsSchema = z
  .object({
    carrier: ShippingCarrierSchema,
    desiTariffs: z.array(CarrierDesiTariffRowSchema),
    baremTariffs: z.array(CarrierBaremTariffRowSchema),
  })
  .openapi('CarrierTariffs');

export type UpdateShippingConfigInput = z.infer<typeof UpdateShippingConfigSchema>;
