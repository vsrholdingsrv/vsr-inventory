// Token-based POS name matching. Barcode exact match keeps priority;
// a size/number mismatch is only ever a suggestion, never a silent add.
export interface MatchableProduct { id: string; name: string; barcode?: string | null }
export interface ProductResolution<T extends MatchableProduct> { product?: T; suggestions: T[] }

function tokens(value: string): string[] {
  return value.toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ')
    .split(' ').filter(Boolean)
    .flatMap((t) => t.match(/[a-z]+|[0-9]+(?:\.[0-9]+)?/g) ?? [t]);
}
function editDistance(a: string, b: string): number {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++)
    dp[i][j] = Math.min(dp[i-1][j]+1, dp[i][j-1]+1, dp[i-1][j-1] + (a[i-1]===b[j-1]?0:1));
  return dp[a.length][b.length];
}
function tokenMatches(q: string, p: string): boolean {
  if (q === p) return true;
  if (/^[0-9]/.test(q) || /^[0-9]/.test(p)) return false;
  if (q.length >= 3 && p.startsWith(q)) return true;
  if (p.length >= 3 && q.startsWith(p)) return true;
  return q.length >= 4 && p.length >= 4 && editDistance(q, p) <= 1;
}
const isNum = (t: string) => /^[0-9]/.test(t);

export function resolveProductFromList<T extends MatchableProduct>(products: T[], query: string): ProductResolution<T> {
  const q = query.trim();
  if (!q) return { suggestions: [] };
  const byBarcode = products.find((p) => p.barcode && p.barcode.trim() === q);
  if (byBarcode) return { product: byBarcode, suggestions: [] };
  const qTokens = tokens(q);
  if (!qTokens.length) return { suggestions: [] };
  const scored = products.map((p) => {
    const pTokens = tokens(p.name);
    const used = new Set<number>(); let matched = 0;
    for (const qt of qTokens) {
      const idx = pTokens.findIndex((pt, i) => !used.has(i) && tokenMatches(qt, pt));
      if (idx >= 0) { used.add(idx); matched++; }
    }
    const qNums = qTokens.filter(isNum); const pNums = pTokens.filter(isNum);
    const numericConflict = qNums.some((n) => !pNums.includes(n));
    const exact = pTokens.join(' ') === qTokens.join(' ');
    const substring = p.name.toLowerCase().includes(q.toLowerCase());
    return { p, matched, exact, numericConflict, substring,
      ratio: matched / qTokens.length, coverage: pTokens.length ? matched / pTokens.length : 0 };
  }).filter((s) => s.matched > 0 || s.substring);
  const exact = scored.filter((s) => s.exact);
  if (exact.length === 1) return { product: exact[0].p, suggestions: [] };
  // Auto-add only a unique all-token match with no size/number conflict.
  const auto = scored.filter((s) => s.ratio === 1 && !s.numericConflict);
  if (auto.length === 1 && (qTokens.length > 1 || auto[0].coverage >= 0.5 || auto[0].substring))
    return { product: auto[0].p, suggestions: [] };
  const suggestions = scored
    .filter((s) => s.substring || s.ratio >= 0.5 || (qTokens.length >= 3 && s.matched >= qTokens.length - 1))
    .sort((a, b) => b.ratio - a.ratio || b.coverage - a.coverage || a.p.name.localeCompare(b.p.name))
    .slice(0, 5).map((s) => s.p);
  return { suggestions };
}
