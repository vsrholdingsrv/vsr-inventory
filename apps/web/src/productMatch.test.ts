import { describe, expect, it, vi, beforeEach } from 'vitest';
import { resolveProductFromList } from './productMatch';
import { resolveProduct } from './api';

const products = [
  { id: '1', name: 'Coca-Cola 20oz', barcode: '049000042566' },
  { id: '2', name: 'Coca-Cola Zero 20oz', barcode: '049000050677' },
  { id: '3', name: 'Doritos Nacho Cheese 9.25oz', barcode: '028400090832' },
  { id: '4', name: 'Dasani Water 20oz', barcode: '049000050776' },
];

describe('resolveProductFromList', () => {
  it('keeps exact barcode priority over name matching', () => {
    expect(resolveProductFromList(products, '049000050677').product?.id).toBe('2');
  });
  it('matches a close full name with spacing/punctuation differences', () => {
    expect(resolveProductFromList(products, 'coca cola 20 oz').product?.id).toBe('1');
    expect(resolveProductFromList(products, 'Coca-Cola 20oz').product?.id).toBe('1');
  });
  it('matches when most tokens match and an extra word is typed', () => {
    const r = resolveProductFromList(products, 'doritos nacho cheese chips');
    expect(r.product?.id ?? r.suggestions[0]?.id).toBe('3');
  });
  it('suggests but does not silently add on a size mismatch', () => {
    const r = resolveProductFromList(products, 'Coca-Cola 12oz');
    expect(r.product).toBeUndefined();
    expect(r.suggestions.map((p) => p.name)).toContain('Coca-Cola 20oz');
  });
  it('tolerates a one-letter typo in a long token', () => {
    const r = resolveProductFromList(products, 'coca-cola 20oz'.replace('cola', 'colaa'));
    expect(r.product?.id ?? r.suggestions[0]?.id).toBe('1');
  });
  it('returns no product for unrelated input', () => {
    const r = resolveProductFromList(products, 'motor oil quart');
    expect(r.product).toBeUndefined();
  });
});

describe('resolveProduct', () => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => undefined, removeItem: () => undefined });
vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => products })));
  });
  it('resolves a close full-name attempt through the API list', async () => {
    const r = await resolveProduct('coca cola 20 oz', 's1');
    expect(r.product.id).toBe('1'); expect(r.storeId).toBe('s1');
  });
  it('throws a suggestion (no silent add) for a size mismatch', async () => {
    await expect(resolveProduct('Coca-Cola 12oz', 's1')).rejects.toThrow(/did you mean:.*Coca-Cola 20oz/i);
  });
});
