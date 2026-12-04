// Profit blocker -> next-intl reason key resolver (plan PR-3a, Task 6).
//
// The API names WHY an order's profit is not computable (`profitBlockers`); the
// web only picks the sentence for each { code, detail } pair. Every path of the
// resolver is pinned here, and every key it can return is checked against BOTH
// locale files so a blocker never renders as a raw key.

import { describe, expect, it } from 'vitest';

import { ProfitIssueCode } from '@pazarsync/db/enums';

import {
  profitBlockerMessage,
  type ProfitBlocker,
  type ProfitBlockerMessage,
} from '@/features/orders/lib/profit-blocker-message';

import en from '../../../../messages/en.json';
import tr from '../../../../messages/tr.json';

const UNKNOWN_CARRIER = 'unknown-carrier-label';

// The shipping details the seller fixes by entering the own shipping tariff.
const OWN_TARIFF_DETAILS = ['OWN_CONTRACT_EMPTY', 'RETURN_OWN_CONTRACT_EMPTY'];
const OWN_TARIFF_ACTION = { href: '/settings/stores/shipping', labelKey: 'ownTariffCta' };

function blocker(code: ProfitBlocker['code'], detail: string | null = null): ProfitBlocker {
  return { code, detail };
}

function resolve(code: ProfitBlocker['code'], detail: string | null = null): ProfitBlockerMessage {
  const message = profitBlockerMessage(blocker(code, detail), UNKNOWN_CARRIER);
  if (message === null) {
    throw new Error(`Expected a reason message for ${code} / ${String(detail)}`);
  }
  return message;
}

// Every detail the engine writes today plus a null and an unknown one, so each
// branch of every code is exercised.
const DETAILS = [
  null,
  'NO_TARIFF_VERSION',
  'DESI_OVERFLOW',
  'UNKNOWN_DESI',
  'NO_CARRIER',
  'OWN_CONTRACT_EMPTY',
  'RETURN_UNKNOWN_DESI',
  'RETURN_CARRIER_NOT_RECOGNIZED',
  'RETURN_OWN_CONTRACT_EMPTY',
  'EXPORT_RETURN_TIER',
  'FEE:PLATFORM_SERVICE',
  'SOMETHING_NEW',
];

// Walk a dotted key through a message tree without a type assertion; a missing
// segment yields undefined instead of a compile-time pass.
function readPath(tree: unknown, dottedKey: string): unknown {
  let node: unknown = tree;
  for (const segment of dottedKey.split('.')) {
    if (typeof node !== 'object' || node === null) return undefined;
    node = Object.entries(node).find(([key]) => key === segment)?.[1];
  }
  return node;
}

describe('profitBlockerMessage', () => {
  describe('CARRIER_NOT_RECOGNIZED', () => {
    it('names the carrier the marketplace reported', () => {
      // Not "Alternative Delivery": a seller-agreement order shipped that way is priced
      // from the own tariff and never reads the carrier.
      expect(resolve('CARRIER_NOT_RECOGNIZED', 'Yeni Kargo Marketplace')).toEqual({
        key: 'reasons.CARRIER_NOT_RECOGNIZED',
        values: { providerName: 'Yeni Kargo Marketplace' },
      });
    });

    it('falls back to the unknown carrier label without a detail', () => {
      expect(resolve('CARRIER_NOT_RECOGNIZED')).toEqual({
        key: 'reasons.CARRIER_NOT_RECOGNIZED',
        values: { providerName: UNKNOWN_CARRIER },
      });
    });

    it('falls back to the unknown carrier label for a blank detail', () => {
      expect(resolve('CARRIER_NOT_RECOGNIZED', '  ').values).toEqual({
        providerName: UNKNOWN_CARRIER,
      });
    });
  });

  describe('SHIPPING_ESTIMATE_UNAVAILABLE', () => {
    it.each(['NO_TARIFF_VERSION', 'DESI_OVERFLOW', 'UNKNOWN_DESI', 'NO_CARRIER'] as const)(
      'uses the dedicated sentence for %s',
      (detail) => {
        expect(resolve('SHIPPING_ESTIMATE_UNAVAILABLE', detail)).toEqual({
          key: `reasons.SHIPPING_ESTIMATE_UNAVAILABLE.${detail}`,
        });
      },
    );

    it('uses the own tariff sentence for OWN_CONTRACT_EMPTY and links to the shipping settings', () => {
      expect(resolve('SHIPPING_ESTIMATE_UNAVAILABLE', 'OWN_CONTRACT_EMPTY')).toEqual({
        key: 'reasons.SHIPPING_ESTIMATE_UNAVAILABLE.OWN_CONTRACT_EMPTY',
        action: OWN_TARIFF_ACTION,
      });
    });

    it('uses its own sentence for a return the own tariff cannot price, not the generic return sentence', () => {
      // Checked before the generic RETURN_ prefix: entering the own tariff fixes it.
      expect(resolve('SHIPPING_ESTIMATE_UNAVAILABLE', 'RETURN_OWN_CONTRACT_EMPTY')).toEqual({
        key: 'reasons.SHIPPING_ESTIMATE_UNAVAILABLE.RETURN_OWN_CONTRACT_EMPTY',
        action: OWN_TARIFF_ACTION,
      });
    });

    it('links to the shipping settings for exactly the two own tariff details', () => {
      // Over every code and detail, so a link never leaks onto a blocker the shipping
      // settings cannot fix.
      const linked = Object.values(ProfitIssueCode).flatMap((code) =>
        DETAILS.filter(
          (detail) =>
            profitBlockerMessage(blocker(code, detail), UNKNOWN_CARRIER)?.action !== undefined,
        ).map((detail) => `${code}/${String(detail)}`),
      );

      expect(linked).toEqual(
        OWN_TARIFF_DETAILS.map((detail) => `SHIPPING_ESTIMATE_UNAVAILABLE/${detail}`),
      );
    });

    it.each(['RETURN_UNKNOWN_DESI', 'RETURN_DESI_OVERFLOW', 'RETURN_NO_TARIFF_VERSION'])(
      'uses the return sentence for the return leg detail %s',
      (detail) => {
        expect(resolve('SHIPPING_ESTIMATE_UNAVAILABLE', detail)).toEqual({
          key: 'reasons.SHIPPING_ESTIMATE_UNAVAILABLE.RETURN',
        });
      },
    );

    it('uses its own sentence for a not-recognized carrier on the return leg', () => {
      // Checked before the generic RETURN_ prefix: the carrier, not the desi or tariff,
      // is why the return shipping could not be estimated.
      expect(resolve('SHIPPING_ESTIMATE_UNAVAILABLE', 'RETURN_CARRIER_NOT_RECOGNIZED')).toEqual({
        key: 'reasons.SHIPPING_ESTIMATE_UNAVAILABLE.RETURN_CARRIER_NOT_RECOGNIZED',
      });
    });

    it.each([null, 'SOMETHING_NEW'])('falls back to the generic sentence for %s', (detail) => {
      expect(resolve('SHIPPING_ESTIMATE_UNAVAILABLE', detail)).toEqual({
        key: 'reasons.SHIPPING_ESTIMATE_UNAVAILABLE.other',
      });
    });
  });

  describe('REFERENCE_DATA_MISSING', () => {
    it('uses the export return tier sentence for EXPORT_RETURN_TIER', () => {
      expect(resolve('REFERENCE_DATA_MISSING', 'EXPORT_RETURN_TIER')).toEqual({
        key: 'reasons.REFERENCE_DATA_MISSING.EXPORT_RETURN_TIER',
      });
    });

    it.each(['FEE:PLATFORM_SERVICE', null])(
      'falls back to the generic fee sentence for %s',
      (detail) => {
        expect(resolve('REFERENCE_DATA_MISSING', detail)).toEqual({
          key: 'reasons.REFERENCE_DATA_MISSING.other',
        });
      },
    );
  });

  it('uses its own sentence for MISSING_COMMISSION_RATE', () => {
    expect(resolve('MISSING_COMMISSION_RATE', 'item-1')).toEqual({
      key: 'reasons.MISSING_COMMISSION_RATE',
    });
  });

  it('uses its own sentence for MISSING_COST', () => {
    expect(resolve('MISSING_COST', 'item-1')).toEqual({ key: 'reasons.MISSING_COST' });
  });

  it.each(['UNMAPPED_MARKETPLACE_RECORD', 'AMBIGUOUS_RECORD_MATCH'] as const)(
    'has no reason sentence for the non-blocking code %s',
    (code) => {
      expect(profitBlockerMessage(blocker(code, 'x'), UNKNOWN_CARRIER)).toBeNull();
    },
  );

  it('returns null for exactly the two non-blocking warning codes and no other code', () => {
    // Counted over the runtime enum, so a new blocker code that slips into the null
    // group (no sentence, a silent blocker) fails here instead of in the UI.
    const nullCodes = Object.values(ProfitIssueCode).filter((code) =>
      DETAILS.some(
        (detail) => profitBlockerMessage(blocker(code, detail), UNKNOWN_CARRIER) === null,
      ),
    );

    expect(new Set(nullCodes)).toEqual(
      new Set(['UNMAPPED_MARKETPLACE_RECORD', 'AMBIGUOUS_RECORD_MATCH']),
    );
  });

  describe('i18n coverage', () => {
    it.each([
      { locale: 'tr', messages: tr.profitBlockers },
      { locale: 'en', messages: en.profitBlockers },
    ])('$locale has copy for every key the resolver returns', ({ messages }) => {
      for (const code of Object.values(ProfitIssueCode)) {
        for (const detail of DETAILS) {
          const message = profitBlockerMessage(blocker(code, detail), UNKNOWN_CARRIER);
          if (message === null) continue;
          const copy = readPath(messages, message.key);
          expect(copy, `Missing profitBlockers.${message.key}`).toBeTypeOf('string');
          expect(copy, `Empty profitBlockers.${message.key}`).not.toBe('');
          if (message.action === undefined) continue;
          const label = readPath(messages, message.action.labelKey);
          expect(label, `Missing profitBlockers.${message.action.labelKey}`).toBeTypeOf('string');
        }
      }
    });

    it.each([
      { locale: 'tr', messages: tr.profitBlockers },
      { locale: 'en', messages: en.profitBlockers },
    ])('$locale has the badge, title, unknown carrier and own tariff link copy', ({ messages }) => {
      for (const key of ['badge', 'title', 'unknownCarrier', 'ownTariffCta']) {
        expect(readPath(messages, key), `Missing profitBlockers.${key}`).toBeTypeOf('string');
      }
    });
  });
});
