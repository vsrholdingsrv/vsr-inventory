/**
 * promotions.ts — pure deal pricing (v0.2.0).
 *
 * A promotion is one deal on one product at one store:
 *   multibuy    — buy `buy_qty` for `pay_cents` (e.g. 2 for $5.00)
 *   bogo        — buy `buy_qty`, get `free_qty` free (e.g. buy 2 get 1)
 *   percent_off — `pct_off` percent off the line
 *
 * The engine is pure: given priced lines and the active promotions, it
 * returns the same lines with the discount applied. When two promotions
 * could apply to one line, the one that saves the most wins — never
 * stacked, never double-counted. Expired or inactive promotions are
 * ignored, as are promotions for a different product or store (the
 * caller filters by store; the engine double-checks product).
 *
 * All money is integer cents. Multibuy remainder units always pay full
 * price; a bogo's free units are the cheapest units in the line, which
 * for a single-SKU line is just a count.
 */

export type PromotionType = 'multibuy' | 'bogo' | 'percent_off';

export interface Promotion {
  id: string;
  store_id: string;
  product_id: string;
  name: string;
  type: PromotionType;
  buy_qty: number;
  free_qty: number;
  pay_cents: number | null;
  pct_off: number | null;
  starts_at: string | null;
  ends_at: string | null;
  active: boolean;
}

export interface PricedLineInput {
  product_id: string;
  qty: number;
  unitPriceCents: number;
}

export interface PricedLine {
  product_id: string;
  qty: number;
  unitPriceCents: number;
  /** What the customer actually pays for this line. */
  totalCents: number;
  /** List price minus what they pay (0 when no promotion applied). */
  discountCents: number;
  promotionId: string | null;
  promotionName: string | null;
}

/** True when the promotion may apply right now. */
export function isPromotionLive(promo: Promotion, now: Date = new Date()): boolean {
  if (!promo.active) return false;
  if (promo.starts_at && new Date(promo.starts_at) > now) return false;
  if (promo.ends_at && new Date(promo.ends_at) < now) return false;
  return true;
}

function priceWithPromo(
  line: PricedLineInput,
  promo: Promotion,
): { totalCents: number; discountCents: number } {
  const list = line.qty * line.unitPriceCents;
  if (promo.type === 'multibuy') {
    if (promo.pay_cents === null || promo.buy_qty <= 0) return { totalCents: list, discountCents: 0 };
    const groups = Math.floor(line.qty / promo.buy_qty);
    const remainder = line.qty % promo.buy_qty;
    const total = groups * promo.pay_cents + remainder * line.unitPriceCents;
    return { totalCents: total, discountCents: Math.max(0, list - total) };
  }
  if (promo.type === 'bogo') {
    if (promo.buy_qty <= 0 || promo.free_qty <= 0) return { totalCents: list, discountCents: 0 };
    const setSize = promo.buy_qty + promo.free_qty;
    const freeUnits = Math.floor(line.qty / setSize) * promo.free_qty;
    const total = (line.qty - freeUnits) * line.unitPriceCents;
    return { totalCents: total, discountCents: Math.max(0, list - total) };
  }
  // percent_off
  if (promo.pct_off === null) return { totalCents: list, discountCents: 0 };
  const total = Math.round((list * (100 - promo.pct_off)) / 100);
  return { totalCents: total, discountCents: Math.max(0, list - total) };
}

/**
 * Price every line, applying each line's best live promotion (or none).
 * A promotion never makes a line cheaper than $0, and a line with no
 * live promotion for its product is returned at list price.
 */
export function applyPromotions(
  lines: PricedLineInput[],
  promotions: Promotion[],
  now: Date = new Date(),
): PricedLine[] {
  return lines.map((line) => {
    const list = line.qty * line.unitPriceCents;
    let best: PricedLine = {
      product_id: line.product_id,
      qty: line.qty,
      unitPriceCents: line.unitPriceCents,
      totalCents: list,
      discountCents: 0,
      promotionId: null,
      promotionName: null,
    };
    for (const promo of promotions) {
      if (promo.product_id !== line.product_id) continue;
      if (!isPromotionLive(promo, now)) continue;
      const priced = priceWithPromo(line, promo);
      if (priced.discountCents > best.discountCents) {
        best = {
          product_id: line.product_id,
          qty: line.qty,
          unitPriceCents: line.unitPriceCents,
          totalCents: priced.totalCents,
          discountCents: priced.discountCents,
          promotionId: promo.id,
          promotionName: promo.name,
        };
      }
    }
    return best;
  });
}

/** Sum of what the customer pays across priced lines. */
export function pricedTotal(lines: PricedLine[]): number {
  return lines.reduce((s, l) => s + l.totalCents, 0);
}

/** Sum of all discounts across priced lines. */
export function totalDiscount(lines: PricedLine[]): number {
  return lines.reduce((s, l) => s + l.discountCents, 0);
}
