import { describe, it, expect } from 'vitest';
import {
  applyPromotions,
  isPromotionLive,
  pricedTotal,
  totalDiscount,
  type Promotion,
} from '../src/promotions';

function promo(over: Partial<Promotion> = {}): Promotion {
  return {
    id: 'promo-1',
    store_id: 'store-1',
    product_id: 'prod-1',
    name: '2 for $5',
    type: 'multibuy',
    buy_qty: 2,
    free_qty: 0,
    pay_cents: 500,
    pct_off: null,
    starts_at: null,
    ends_at: null,
    active: true,
    ...over,
  };
}

describe('applyPromotions — multibuy (0.2.0)', () => {
  it('prices 2-for-$5: 4 units at $2.99 cost $10.00, not $11.96', () => {
    const lines = applyPromotions(
      [{ product_id: 'prod-1', qty: 4, unitPriceCents: 299 }],
      [promo()],
    );
    expect(lines[0].totalCents).toBe(1000);
    expect(lines[0].discountCents).toBe(196);
    expect(lines[0].promotionName).toBe('2 for $5');
  });

  it('remainder units pay full price: 3 units cost $5.00 + $2.99', () => {
    const lines = applyPromotions(
      [{ product_id: 'prod-1', qty: 3, unitPriceCents: 299 }],
      [promo()],
    );
    expect(lines[0].totalCents).toBe(799);
    expect(lines[0].discountCents).toBe(98);
  });

  it('a single unit takes no discount', () => {
    const lines = applyPromotions(
      [{ product_id: 'prod-1', qty: 1, unitPriceCents: 299 }],
      [promo()],
    );
    expect(lines[0].totalCents).toBe(299);
    expect(lines[0].discountCents).toBe(0);
    expect(lines[0].promotionId).toBeNull();
  });
});

describe('applyPromotions — bogo and percent_off (0.2.0)', () => {
  it('buy 2 get 1 free: 3 units cost 2, 6 units cost 4', () => {
    const bogo = promo({ id: 'promo-bogo', name: 'Buy 2 get 1', type: 'bogo', buy_qty: 2, free_qty: 1, pay_cents: null });
    const three = applyPromotions([{ product_id: 'prod-1', qty: 3, unitPriceCents: 200 }], [bogo]);
    expect(three[0].totalCents).toBe(400);
    const six = applyPromotions([{ product_id: 'prod-1', qty: 6, unitPriceCents: 200 }], [bogo]);
    expect(six[0].totalCents).toBe(800);
    expect(six[0].discountCents).toBe(400);
  });

  it('20% off: 2 units at $10.00 cost $16.00', () => {
    const pct = promo({
      id: 'promo-pct',
      name: '20% off',
      type: 'percent_off',
      buy_qty: 1,
      pay_cents: null,
      pct_off: 20,
    });
    const lines = applyPromotions([{ product_id: 'prod-1', qty: 2, unitPriceCents: 1000 }], [pct]);
    expect(lines[0].totalCents).toBe(1600);
    expect(lines[0].discountCents).toBe(400);
  });
});

describe('applyPromotions — which promotion wins (0.2.0)', () => {
  it('ignores expired, inactive, and wrong-product promotions', () => {
    const now = new Date('2026-12-01T12:00:00Z');
    const lines = applyPromotions(
      [{ product_id: 'prod-1', qty: 4, unitPriceCents: 299 }],
      [
        promo({ id: 'expired', ends_at: '2026-11-01T00:00:00Z' }),
        promo({ id: 'inactive', active: false }),
        promo({ id: 'other-product', product_id: 'prod-2' }),
        promo({ id: 'future', starts_at: '2027-01-01T00:00:00Z' }),
      ],
      now,
    );
    expect(lines[0].totalCents).toBe(1196);
    expect(lines[0].discountCents).toBe(0);
  });

  it('takes the biggest saving when two promotions could apply', () => {
    const lines = applyPromotions(
      [{ product_id: 'prod-1', qty: 4, unitPriceCents: 299 }],
      [
        promo(), // 2 for $5: saves $1.96
        promo({
          id: 'promo-pct',
          name: '25% off',
          type: 'percent_off',
          buy_qty: 1,
          pay_cents: null,
          pct_off: 25,
        }), // saves $2.99
      ],
    );
    expect(lines[0].promotionName).toBe('25% off');
    expect(lines[0].totalCents).toBe(897);
  });

  it('never prices a line below $0', () => {
    const lines = applyPromotions(
      [{ product_id: 'prod-1', qty: 2, unitPriceCents: 100 }],
      [promo({ type: 'percent_off', buy_qty: 1, pay_cents: null, pct_off: 100 })],
    );
    expect(lines[0].totalCents).toBe(0);
    expect(lines[0].discountCents).toBe(200);
  });

  it('isPromotionLive respects active + date window', () => {
    const now = new Date('2026-12-01T12:00:00Z');
    expect(isPromotionLive(promo(), now)).toBe(true);
    expect(isPromotionLive(promo({ active: false }), now)).toBe(false);
    expect(isPromotionLive(promo({ starts_at: '2026-12-02T00:00:00Z' }), now)).toBe(false);
    expect(isPromotionLive(promo({ ends_at: '2026-11-30T00:00:00Z' }), now)).toBe(false);
  });

  it('pricedTotal / totalDiscount sum across lines', () => {
    const lines = applyPromotions(
      [
        { product_id: 'prod-1', qty: 4, unitPriceCents: 299 },
        { product_id: 'prod-2', qty: 1, unitPriceCents: 500 },
      ],
      [promo()],
    );
    expect(pricedTotal(lines)).toBe(1000 + 500);
    expect(totalDiscount(lines)).toBe(196);
  });
});
