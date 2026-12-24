import { Decimal } from 'decimal.js';
import {
  CostChargeBasis,
  CostProfileType,
  ProfitIssueCode,
  ProfitLineLevel,
  ProfitLineType,
  ProfitStatementView,
} from '@pazarsync/db/enums';
import { getBusinessDayRangeOfDate } from '@pazarsync/utils';
import { describe, expect, it } from 'vitest';

import { makeItem, makeParcel } from '../../__tests__/fixtures/parcel-builders';
import {
  cutoversFrom,
  perOrderExpenseCutoversFrom,
  returnRuleCutoversFrom,
} from '../../__tests__/fixtures/profit-rule-cutovers';
import {
  makeTrendyolAttributes,
  makeTrendyolItemAttributes,
  trendyolReference,
} from '../../__tests__/fixtures/trendyol-reference';
import { makeLine } from '../../__tests__/helpers/make-profit-line';
import { allocateParcelLine } from '../../core/allocation/allocate-parcel-line';
import { itemsForAllocation } from '../../core/allocation/allocation-item-sets';
import { type AcceptedReturn } from '../../core/parcel-snapshot';
import { type ProfitIssue } from '../../core/profit-issue';
import { createProfitLine, type ProfitLine, type ProfitLineInputs } from '../../core/profit-line';
import { computeProfitStatement } from '../../core/profit-statement';
import { selectLines } from '../../core/select-lines';
import { type ItemCostProfileInput } from '../../core/seller-costs/build-seller-cost-lines';
import { type ProfitRuleCutovers } from '../../core/seller-costs/purchase-cost-rule';
import { estimateTrendyolParcel } from '../../marketplaces/trendyol/estimate-parcel';
import { type ContentHashAllocation } from '../../persistence/content-hash';
import {
  itemCostComponents,
  type ItemCostComponents,
  type PerOrderExpenseShare,
} from '../item-cost-components';
import { perOrderSharesOf } from '../load-order-per-order-shares';

/**
 * The lines, issues and shares below come from the engine itself (the estimate and the equal
 * split), so an input the engine writes under another name or shape breaks these tests. The
 * order: item A, quantity 2, with a purchase cost of 4.50 linked 10 times, a gift card of
 * 1.00 and a free keychain; item B, quantity 1, with a typed purchase amount of 30.00 and
 * the same card; and one bag of 4.00 for the order. Every cost is at 20 percent VAT.
 */
const ITEM_A = 'item-a';
const ITEM_B = 'item-b';

/** The Istanbul start of the business day of the builder's default order date. */
const ORDER_DAY = getBusinessDayRangeOfDate('2026-10-28').start;
const BEFORE_RETURN_RULE = perOrderExpenseCutoversFrom(ORDER_DAY, cutoversFrom(ORDER_DAY));
const ALL_RULES = returnRuleCutoversFrom(ORDER_DAY, BEFORE_RETURN_RULE);

/** One linked cost profile with a single version, in force well before the order. */
function profile(params: {
  readonly profileId: string;
  readonly amountGross: string;
  readonly type?: CostProfileType;
  readonly chargeBasis?: CostChargeBasis;
  readonly linkQuantity?: number;
  readonly quickAmount?: boolean;
}): ItemCostProfileInput {
  return {
    profileId: params.profileId,
    linkQuantity: params.linkQuantity ?? 1,
    versions: [
      {
        id: `${params.profileId}-v1`,
        quickAmount: params.quickAmount ?? false,
        type: params.type ?? CostProfileType.OTHER,
        chargeBasis: params.chargeBasis ?? CostChargeBasis.PER_UNIT,
        effectiveFrom: new Date('2026-01-01T00:00:00Z'),
        versionNumber: 1,
        amountGross: new Decimal(params.amountGross),
        vatRatePct: new Decimal('20'),
        archivedAt: null,
      },
    ],
  };
}

const FLAG = profile({
  profileId: 'flag',
  amountGross: '4.50',
  type: CostProfileType.COGS,
  linkQuantity: 10,
});
const CARD = profile({ profileId: 'card', amountGross: '1.00' });
const KEYCHAIN = profile({ profileId: 'keychain', amountGross: '0' });
const typedPurchase = (amountGross: string): ItemCostProfileInput =>
  profile({
    profileId: 'typed',
    amountGross,
    type: CostProfileType.COGS,
    quickAmount: true,
  });
const bag = (amountGross = '4.00'): ItemCostProfileInput =>
  profile({ profileId: 'bag', amountGross, chargeBasis: CostChargeBasis.PER_ORDER });

interface PricedOrder {
  readonly lines: readonly ProfitLine[];
  readonly issues: readonly ProfitIssue[];
  readonly shares: readonly PerOrderExpenseShare[];
}

/** Prices the two-item order with the engine and shares its per-order lines the way it does. */
function priceOrder(
  params: {
    readonly costsOfA?: readonly ItemCostProfileInput[];
    readonly costsOfB?: readonly ItemCostProfileInput[];
    readonly returns?: readonly AcceptedReturn[];
    readonly cutovers?: ProfitRuleCutovers;
    readonly isCancelled?: boolean;
    readonly itemBCancelled?: boolean;
  } = {},
): PricedOrder {
  const result = estimateTrendyolParcel({
    snapshot: makeParcel({
      isCancelled: params.isCancelled ?? false,
      items: [
        makeItem({ orderItemId: ITEM_A, listGross: '240.00', quantity: 2 }),
        makeItem({
          orderItemId: ITEM_B,
          listGross: '60.00',
          isCancelled: params.itemBCancelled ?? false,
        }),
      ],
    }),
    attributes: makeTrendyolAttributes({
      items: [
        makeTrendyolItemAttributes({ orderItemId: ITEM_A }),
        makeTrendyolItemAttributes({ orderItemId: ITEM_B }),
      ],
    }),
    reference: trendyolReference(),
    costs: [
      { orderItemId: ITEM_A, profiles: params.costsOfA ?? [FLAG, CARD, KEYCHAIN, bag()] },
      { orderItemId: ITEM_B, profiles: params.costsOfB ?? [typedPurchase('30.00'), CARD, bag()] },
    ],
    acceptedReturns: params.returns ?? [],
    cutovers: params.cutovers ?? ALL_RULES,
  });
  const allocations = result.lines.flatMap((line, lineIndex): ContentHashAllocation[] =>
    line.level === ProfitLineLevel.PARCEL
      ? allocateParcelLine(line, itemsForAllocation(line.type, result.allocation)).map(
          (allocation) => ({ lineIndex, allocation }),
        )
      : [],
  );
  return {
    lines: result.lines,
    issues: result.issues,
    shares: perOrderSharesOf(result.lines, allocations),
  };
}

/** The components of one item, from the two views of the order's lines. */
function componentsOf(order: PricedOrder, orderItemId: string): ItemCostComponents {
  return itemCostComponents({
    orderItemId,
    bestKnownLines: selectLines(order.lines, 'BEST_KNOWN'),
    estimateLines: selectLines(order.lines, 'ESTIMATE'),
    perOrderShares: order.shares,
    issues: order.issues,
  });
}

/** The order's cost in the profit statement, from the same lines. */
function statementCost(order: PricedOrder): string {
  return computeProfitStatement({
    lines: order.lines,
    view: ProfitStatementView.BEST_KNOWN,
    settings: { includeStopaj: true, includeNegativeNetVat: true },
    isExportSale: false,
    isCancelled: false,
    isExcluded: false,
    returnedCostKeptGross: new Decimal(0),
    issues: order.issues,
  }).costGross.toFixed(2);
}

/** The order with the inputs of one type's lines rewritten, as a hand-edited row reads. */
function withInputs(
  order: PricedOrder,
  type: ProfitLineType,
  rewrite: (inputs: ProfitLineInputs) => ProfitLineInputs,
): PricedOrder {
  return {
    ...order,
    lines: order.lines.map((line) =>
      line.type === type ? createProfitLine({ ...line, inputs: rewrite(line.inputs) }) : line,
    ),
  };
}

/** A cost line's inputs as they were before it recorded its version id and unit amount. */
function withoutVersionDetail(inputs: ProfitLineInputs): ProfitLineInputs {
  const added = ['versionId', 'unitAmountGross', 'quickAmount'];
  return Object.fromEntries(Object.entries(inputs).filter(([key]) => !added.includes(key)));
}

const ONE_OF_A: readonly AcceptedReturn[] = [{ orderItemId: ITEM_A, acceptedQuantity: 1 }];
const ONE_OF_B: readonly AcceptedReturn[] = [{ orderItemId: ITEM_B, acceptedQuantity: 1 }];

describe('itemCostComponents', () => {
  it('lists every cost of an item, a free one and a return included', () => {
    expect(componentsOf(priceOrder({ returns: ONE_OF_A }), ITEM_A)).toEqual({
      purchase: [
        {
          versionId: 'flag-v1',
          quickAmount: false,
          unitAmountGross: '4.50',
          linkQuantity: 10,
          vatRatePct: '20',
          totalGross: '90.00',
          returnedGross: '45.00',
        },
      ],
      perUnitExtras: [
        {
          versionId: 'card-v1',
          quickAmount: false,
          unitAmountGross: '1.00',
          linkQuantity: 1,
          vatRatePct: '20',
          totalGross: '2.00',
          returnedGross: '0.00',
        },
        {
          versionId: 'keychain-v1',
          quickAmount: false,
          unitAmountGross: '0.00',
          linkQuantity: 1,
          vatRatePct: '20',
          totalGross: '0.00',
          returnedGross: '0.00',
        },
      ],
      perOrderExpenses: [
        {
          versionId: 'bag-v1',
          orderAmountGross: '4.00',
          vatRatePct: '20',
          shareGross: '2.00',
          sharedByItemCount: 2,
        },
      ],
      returned: { gross: '45.00', purchaseCostOnly: true, quantity: 1 },
      totalGross: '49.00',
    });
  });

  it.each([
    { title: 'without a return', returns: [], totals: ['94.00', '33.00'], cost: '127.00' },
    { title: 'after a return', returns: ONE_OF_A, totals: ['49.00', '33.00'], cost: '82.00' },
  ])(
    "the item totals add up to the statement's cost $title",
    ({ returns, totals: expected, cost }) => {
      const order = priceOrder({ returns });
      const totals = [ITEM_A, ITEM_B].map((id) => componentsOf(order, id).totalGross);

      expect(totals).toEqual(expected);
      expect(statementCost(order)).toBe(cost);
    },
  );

  describe('the share of a per-order expense', () => {
    it('is the stored one, also when it is not half', () => {
      // 401 kurus over two items: the spare kurus is on the first.
      const order = priceOrder({
        costsOfA: [FLAG, CARD, KEYCHAIN, bag('4.01')],
        costsOfB: [typedPurchase('30.00'), CARD, bag('4.01')],
      });
      expect(componentsOf(order, ITEM_A).perOrderExpenses[0]?.shareGross).toBe('2.01');
      expect(componentsOf(order, ITEM_A).totalGross).toBe('94.01');
      expect(componentsOf(order, ITEM_B).perOrderExpenses[0]?.shareGross).toBe('2.00');
      expect(componentsOf(order, ITEM_B).totalGross).toBe('33.00');

      // A stored split no equal split would give is reported as it is.
      const uneven: PricedOrder = {
        ...order,
        shares: [
          { profileId: 'bag', orderItemId: ITEM_A, gross: new Decimal('3.50') },
          { profileId: 'bag', orderItemId: ITEM_B, gross: new Decimal('0.51') },
        ],
      };
      expect(componentsOf(uneven, ITEM_A).perOrderExpenses[0]?.shareGross).toBe('3.50');
      expect(componentsOf(uneven, ITEM_A).totalGross).toBe('95.50');
      expect(componentsOf(uneven, ITEM_B).perOrderExpenses[0]?.shareGross).toBe('0.51');
    });

    it('is not shown when the shares do not sum to their line', () => {
      const order: PricedOrder = {
        ...priceOrder(),
        shares: [
          { profileId: 'bag', orderItemId: ITEM_A, gross: new Decimal('2.50') },
          { profileId: 'bag', orderItemId: ITEM_B, gross: new Decimal('2.50') },
        ],
      };

      const components = componentsOf(order, ITEM_A);
      expect(components.perOrderExpenses).toEqual([
        {
          versionId: 'bag-v1',
          orderAmountGross: '4.00',
          vatRatePct: '20',
          shareGross: null,
          sharedByItemCount: null,
        },
      ]);
      expect(components.totalGross).toBeNull();
      expect(components.purchase[0]?.totalGross).toBe('90.00');
    });

    it.each(['4.00', '0'])('is unknown when no share of a %s expense was read', (amountGross) => {
      const order: PricedOrder = {
        ...priceOrder({
          costsOfA: [FLAG, bag(amountGross)],
          costsOfB: [typedPurchase('30.00'), bag(amountGross)],
        }),
        shares: [],
      };

      const components = componentsOf(order, ITEM_A);
      expect(components.perOrderExpenses).toHaveLength(1);
      expect(components.perOrderExpenses[0]?.shareGross).toBeNull();
      expect(components.perOrderExpenses[0]?.sharedByItemCount).toBeNull();
      expect(components.totalGross).toBeNull();
    });

    it('is zero for a free expense', () => {
      const order = priceOrder({
        costsOfA: [FLAG, bag('0')],
        costsOfB: [typedPurchase('30.00'), bag('0')],
      });

      const components = componentsOf(order, ITEM_B);
      expect(components.perOrderExpenses).toEqual([
        {
          versionId: 'bag-v1',
          orderAmountGross: '0.00',
          vatRatePct: '20',
          shareGross: '0.00',
          sharedByItemCount: 2,
        },
      ]);
      expect(components.totalGross).toBe('30.00');
    });

    it('is unknown for an item added after the order was priced', () => {
      const order = priceOrder();

      expect(componentsOf(order, 'item-added-later')).toEqual({
        purchase: [],
        perUnitExtras: [],
        perOrderExpenses: [
          {
            versionId: 'bag-v1',
            orderAmountGross: '4.00',
            vatRatePct: '20',
            shareGross: null,
            sharedByItemCount: null,
          },
        ],
        returned: null,
        totalGross: null,
      });
      // The items the expense was shared over keep their shares.
      expect(componentsOf(order, ITEM_A).perOrderExpenses[0]?.shareGross).toBe('2.00');
      expect(componentsOf(order, ITEM_A).totalGross).toBe('94.00');
    });

    it('is carried whole by the others when an item is cancelled', () => {
      const order = priceOrder({ itemBCancelled: true });

      const others = componentsOf(order, ITEM_A);
      expect(others.perOrderExpenses[0]?.shareGross).toBe('4.00');
      expect(others.perOrderExpenses[0]?.sharedByItemCount).toBe(1);
      expect(others.totalGross).toBe(statementCost(order));

      const cancelled = componentsOf(order, ITEM_B);
      expect(cancelled.purchase).toEqual([]);
      expect(cancelled.perUnitExtras).toEqual([]);
      expect(cancelled.perOrderExpenses[0]?.shareGross).toBeNull();
    });
  });

  describe('what a return took back', () => {
    it('an old-rule return is reported on the item only', () => {
      const order = priceOrder({ returns: ONE_OF_A, cutovers: BEFORE_RETURN_RULE });
      const components = componentsOf(order, ITEM_A);

      const costs = [...components.purchase, ...components.perUnitExtras];
      expect(costs.map((cost) => cost.returnedGross)).toEqual([null, null, null]);
      expect(components.returned).toEqual({ gross: '46.00', purchaseCostOnly: false, quantity: 1 });
      expect(components.totalGross).toBe('48.00');
      expect(statementCost(order)).toBe('81.00');
    });

    it('a return that takes back nothing is still reported', () => {
      const costsOfB = [typedPurchase('0'), CARD, bag()];
      const components = componentsOf(priceOrder({ costsOfB, returns: ONE_OF_B }), ITEM_B);

      expect(components.returned).toEqual({ gross: '0.00', purchaseCostOnly: false, quantity: 1 });
      expect(components.purchase[0]?.returnedGross).toBe('0.00');
      expect(components.totalGross).toBe('3.00');
    });

    it('a return of an item without a purchase cost is not reported as nothing', () => {
      const components = componentsOf(
        priceOrder({ costsOfB: [CARD, bag()], returns: ONE_OF_B }),
        ITEM_B,
      );

      expect(components.returned).toBeNull();
      expect(components.totalGross).toBeNull();
    });

    it('an old-rule return of an item without a purchase cost does not pass its extras off as the whole', () => {
      const order = priceOrder({
        costsOfB: [CARD],
        returns: ONE_OF_B,
        cutovers: BEFORE_RETURN_RULE,
      });
      // The return did write a line for the card: that part is known, the whole is not.
      expect(
        order.lines
          .filter((line) => line.type === ProfitLineType.COST_RETURN)
          .map((line) => [line.orderItemId, line.amount.gross.toFixed(2)]),
      ).toEqual([[ITEM_B, '1.00']]);

      expect(componentsOf(order, ITEM_B).returned).toBeNull();
    });

    it('the returned quantity is null when the estimate view has no sale return', () => {
      const order = priceOrder({ returns: ONE_OF_A });
      const components = itemCostComponents({
        orderItemId: ITEM_A,
        bestKnownLines: selectLines(order.lines, 'BEST_KNOWN'),
        estimateLines: [],
        perOrderShares: order.shares,
        issues: order.issues,
      });

      expect(components.returned).toEqual({
        gross: '45.00',
        purchaseCostOnly: true,
        quantity: null,
      });
      expect(components.totalGross).toBe('49.00');
    });

    it('a return that names a version is not matched to a cost that names none', () => {
      const order = withInputs(
        priceOrder({ returns: ONE_OF_A }),
        ProfitLineType.COST_OTHER,
        withoutVersionDetail,
      );
      const components = componentsOf(order, ITEM_A);

      expect(components.purchase[0]?.returnedGross).toBe('45.00');
      expect(components.perUnitExtras.map((cost) => cost.returnedGross)).toEqual([null, null]);
      expect(components.returned?.gross).toBe('45.00');
    });
  });

  describe('a missing purchase cost', () => {
    it('lists the components and has no total', () => {
      const order = priceOrder({ costsOfB: [CARD, bag()] });
      const components = componentsOf(order, ITEM_B);

      expect(components.purchase).toEqual([]);
      expect(components.perUnitExtras.map((cost) => cost.totalGross)).toEqual(['1.00']);
      expect(components.perOrderExpenses.map((cost) => cost.shareGross)).toEqual(['2.00']);
      expect(components.totalGross).toBeNull();
      // The other item is not affected.
      expect(componentsOf(order, ITEM_A).totalGross).toBe('94.00');
    });

    it('covers every item when the issue is parcel-wide', () => {
      const issues: ProfitIssue[] = [
        { code: ProfitIssueCode.MISSING_COST, orderItemId: null, detail: null },
      ];
      const order: PricedOrder = { ...priceOrder(), issues };

      const components = componentsOf(order, ITEM_A);
      expect(components.purchase.map((cost) => cost.totalGross)).toEqual(['90.00']);
      expect(components.totalGross).toBeNull();
    });
  });

  it('a per-order profile charged per unit before the cutover lists under the per-unit extras', () => {
    const order = priceOrder({ cutovers: cutoversFrom(ORDER_DAY) });

    const ofA = componentsOf(order, ITEM_A);
    expect(ofA.perUnitExtras.map((cost) => [cost.versionId, cost.totalGross])).toEqual([
      ['bag-v1', '8.00'],
      ['card-v1', '2.00'],
      ['keychain-v1', '0.00'],
    ]);
    expect(ofA.perOrderExpenses).toEqual([]);
    const ofB = componentsOf(order, ITEM_B);
    expect(ofB.perUnitExtras.map((cost) => [cost.versionId, cost.totalGross])).toEqual([
      ['bag-v1', '4.00'],
      ['card-v1', '1.00'],
    ]);
    expect(ofB.perOrderExpenses).toEqual([]);
  });

  it('a quick amount is flagged and has no link detail beyond 1', () => {
    expect(componentsOf(priceOrder(), ITEM_B).purchase).toEqual([
      {
        versionId: 'typed-v1',
        quickAmount: true,
        unitAmountGross: '30.00',
        linkQuantity: 1,
        vatRatePct: '20',
        totalGross: '30.00',
        returnedGross: '0.00',
      },
    ]);
  });

  it('a cancelled order, or an item without cost lines, has empty groups and a total of 0.00', () => {
    const nothing: ItemCostComponents = {
      purchase: [],
      perUnitExtras: [],
      perOrderExpenses: [],
      returned: null,
      totalGross: '0.00',
    };
    expect(componentsOf(priceOrder({ isCancelled: true }), ITEM_A)).toEqual(nothing);
    expect(
      itemCostComponents({
        orderItemId: ITEM_A,
        bestKnownLines: [
          makeLine({ type: ProfitLineType.SALE, orderItemId: ITEM_A, gross: '240' }),
          makeLine({ type: ProfitLineType.SHIPPING, gross: '48' }),
        ],
        estimateLines: [],
        perOrderShares: [],
        issues: [],
      }),
    ).toEqual(nothing);
  });

  it('ignores the lines, the return and the issue of other items', () => {
    const components = componentsOf(
      priceOrder({ costsOfA: [CARD, KEYCHAIN, bag()], returns: ONE_OF_A }),
      ITEM_B,
    );

    expect(components.purchase.map((cost) => cost.versionId)).toEqual(['typed-v1']);
    expect(components.perUnitExtras.map((cost) => cost.versionId)).toEqual(['card-v1']);
    expect(components.returned).toBeNull();
    expect(components.totalGross).toBe('33.00');
  });

  it('a line without the new inputs keeps its total and nulls the rest', () => {
    const order = withInputs(priceOrder(), ProfitLineType.COST_COGS, withoutVersionDetail);
    const components = componentsOf(order, ITEM_A);

    expect(components.purchase).toEqual([
      {
        versionId: null,
        quickAmount: false,
        unitAmountGross: null,
        linkQuantity: 10,
        vatRatePct: '20',
        totalGross: '90.00',
        returnedGross: '0.00',
      },
    ]);
    expect(components.totalGross).toBe('94.00');
  });

  describe('malformed inputs cost a field, never a throw', () => {
    it.each([
      ['a text link quantity', { linkQuantity: 'x' }, { linkQuantity: null }],
      ['an empty link quantity', { linkQuantity: '' }, { linkQuantity: null }],
      ['a zero link quantity', { linkQuantity: '0' }, { linkQuantity: null }],
      ['a fractional link quantity', { linkQuantity: '1.5' }, { linkQuantity: null }],
      ['a link quantity in another notation', { linkQuantity: '1e1' }, { linkQuantity: null }],
      ['a text unit amount', { unitAmountGross: 'abc' }, { unitAmountGross: null }],
      ['a unit amount with one decimal', { unitAmountGross: '4.5' }, { unitAmountGross: null }],
      ['a boolean version id', { versionId: true }, { versionId: null }],
      ['a text quick-amount flag', { quickAmount: 'true' }, { quickAmount: false }],
    ])('%s', (_title, stored, read) => {
      const order = withInputs(priceOrder(), ProfitLineType.COST_COGS, (inputs) => ({
        ...inputs,
        ...stored,
      }));
      const components = componentsOf(order, ITEM_A);

      expect(components.purchase).toEqual([
        {
          versionId: 'flag-v1',
          quickAmount: false,
          unitAmountGross: '4.50',
          linkQuantity: 10,
          vatRatePct: '20',
          totalGross: '90.00',
          returnedGross: '0.00',
          ...read,
        },
      ]);
      expect(components.totalGross).toBe('94.00');
    });

    it('a per-order line without its profile has no share, and the item no total', () => {
      const order = withInputs(priceOrder(), ProfitLineType.SELLER_ORDER_EXPENSE, (inputs) => ({
        ...inputs,
        profileId: null,
      }));
      const components = componentsOf(order, ITEM_A);

      expect(components.perOrderExpenses).toEqual([
        {
          versionId: 'bag-v1',
          orderAmountGross: '4.00',
          vatRatePct: '20',
          shareGross: null,
          sharedByItemCount: null,
        },
      ]);
      expect(components.totalGross).toBeNull();
    });

    it('a returned quantity that is not a number is null', () => {
      const order = withInputs(
        priceOrder({ returns: ONE_OF_A }),
        ProfitLineType.SALE_RETURN,
        () => ({ acceptedQuantity: 'one' }),
      );

      expect(componentsOf(order, ITEM_A).returned?.quantity).toBeNull();
    });
  });

  it('the groups are ordered by profile, whatever the line order', () => {
    const wrap = profile({
      profileId: 'a-wrap',
      amountGross: '0.50',
      chargeBasis: CostChargeBasis.PER_ORDER,
    });
    const order = priceOrder({ costsOfA: [KEYCHAIN, bag(), FLAG, CARD, wrap] });
    const reversed: PricedOrder = { ...order, lines: [...order.lines].reverse() };

    const components = componentsOf(order, ITEM_A);
    expect(components.perUnitExtras.map((cost) => cost.versionId)).toEqual([
      'card-v1',
      'keychain-v1',
    ]);
    expect(components.perOrderExpenses.map((cost) => cost.versionId)).toEqual([
      'a-wrap-v1',
      'bag-v1',
    ]);
    expect(componentsOf(reversed, ITEM_A)).toEqual(components);
  });
});

describe('perOrderSharesOf', () => {
  const allocation = (
    lineIndex: number,
    orderItemId: string,
    gross: string,
  ): ContentHashAllocation => ({
    lineIndex,
    allocation: {
      orderItemId,
      amount: { gross: new Decimal(gross), vat: new Decimal('0') },
      basisUsed: 'EQUAL',
    },
  });
  const expenseLine = (inputs: ProfitLineInputs): ProfitLine =>
    createProfitLine({
      ...makeLine({ type: ProfitLineType.SELLER_ORDER_EXPENSE, gross: '4.00' }),
      inputs,
    });

  it('returns the shares of the per-order lines, each under its line profile', () => {
    const lines = [
      makeLine({ type: ProfitLineType.SHIPPING, gross: '48.00' }),
      expenseLine({ profileId: 'bag' }),
      expenseLine({ profileId: 'wrap' }),
    ];
    const shares = perOrderSharesOf(lines, [
      allocation(0, ITEM_A, '24.00'),
      allocation(0, ITEM_B, '24.00'),
      allocation(1, ITEM_A, '2.50'),
      allocation(1, ITEM_B, '1.50'),
      allocation(2, ITEM_A, '4.00'),
    ]);

    expect(
      shares.map((share) => [share.profileId, share.orderItemId, share.gross.toFixed(2)]),
    ).toEqual([
      ['bag', ITEM_A, '2.50'],
      ['bag', ITEM_B, '1.50'],
      ['wrap', ITEM_A, '4.00'],
    ]);
  });

  it('leaves out a line without a profile and an allocation without a line', () => {
    const lines = [expenseLine({}), expenseLine({ profileId: true })];

    expect(
      perOrderSharesOf(lines, [
        allocation(0, ITEM_A, '4.00'),
        allocation(1, ITEM_A, '4.00'),
        allocation(2, ITEM_A, '4.00'),
      ]),
    ).toEqual([]);
  });
});
