/**
 * pricing.ts — pure shelf-price math.
 *
 * priceFromCost(cost, marginPct) = round(cost * (1 + marginPct / 100))
 * All money is integer cents; the result is rounded to the nearest cent.
 */

/** Shelf price in cents from unit cost and a target margin percentage. */
export type PricingMethod = "markup" | "gross_margin";

export function isPricingMethod(v: unknown): v is PricingMethod { return v === "markup" || v === "gross_margin"; }

export function pricingPctError(pct: number, method: PricingMethod): string | null { if (!Number.isFinite(pct) || pct < 0 || pct > 500) return "Pricing % must be between 0 and 500"; if (method === "gross_margin" && pct >= 100) return "Gross margin % must be less than 100"; return null; }

export function priceFromCost(costCents: number, marginPct: number, method: PricingMethod = "markup"): number {
  if (!Number.isFinite(costCents) || costCents < 0) {
    throw new Error('costCents must be a finite number >= 0');
  }
  if (!Number.isFinite(marginPct) || marginPct < 0) {
    throw new Error('marginPct must be a finite number >= 0');
  }
  if (method === "gross_margin") { if (marginPct >= 100) throw new Error("Gross margin % must be less than 100"); return Math.round(costCents / (1 - marginPct / 100)); } return Math.round(costCents * (1 + marginPct / 100));
}

/** Implied markup percentage (historically mislabeled margin) from a known cost and shelf price. */
export function marginPctFromCostAndPrice(
  costCents: number,
  priceCents: number,
): number {
  if (!Number.isFinite(costCents) || costCents <= 0) {
    throw new Error('costCents must be a finite number > 0');
  }
  if (!Number.isFinite(priceCents) || priceCents < 0) {
    throw new Error('priceCents must be a finite number >= 0');
  }
  return ((priceCents - costCents) / costCents) * 100;
}

/** Markup %: (price-cost)/cost. */
export const markupPctFromCostAndPrice = marginPctFromCostAndPrice;

/** Gross margin %: (price-cost)/price. */
export function grossMarginPctFromCostAndPrice(costCents: number, priceCents: number): number { if (priceCents <= 0) return 0; return ((priceCents - costCents) / priceCents) * 100; }
