import { expect, it } from 'vitest';
import {
  parseException,
  restoreNames,
  validCode,
  savingsMatch,
  reconcileCase,
} from './components/tableReview';

it('restores spelling only for compatible, unambiguous saved lines', () => {
  const scan = {
    supplier: 'Shop',
    text: '',
    notes: '',
    items: [{ name: 'Applc Juice 8oz', cost: '3.50', qty: '2' }],
  };
  const line = {
    description: 'Apple Juice 8oz',
    cost: 3.5,
    qty: 2,
    id: 'l',
    supplier: 'Shop',
    barcode: '',
    confirmed: false,
  };
  const draft = { supplier: 'Shop', id: 'd', createdAt: '', lines: [line] };
  expect(restoreNames(scan, [draft]).items[0]).toEqual({
    ...scan.items[0],
    name: line.description,
  });
  for (const change of [
    { description: 'Apple Juice 9oz' },
    { cost: 4 },
    { barcode: '036000291452' },
  ]) {
    expect(
      restoreNames(scan, [{ ...draft, lines: [{ ...line, ...change }] }]).items,
    ).toEqual(scan.items);
  }
  expect(
    restoreNames(scan, [
      draft,
      { ...draft, lines: [{ ...line, description: 'Apply Juice 8oz' }] },
    ]).items,
  ).toEqual(scan.items);
});

it('checks case, unit, pack and visible total digits together', () => {
  const line = '3 Test item 12 / 1ct 123456 bars, $9994) S083 $128 $9';
  expect(reconcileCase(line, '$297')).toBe('29.97');
  expect(reconcileCase(line, '$287')).toBe('');
  expect(reconcileCase(line.replace('083', '081'), '$297')).toBe('');
});

it('ignores stray marks between a savings item and its credit', () => {
  expect(savingsMatch('3 INST SV SAMPLE ~~ 2.20-N')?.slice(1)).toEqual([
    'SAMPLE',
    '2.20',
  ]);
});

it('checks net received when a printed zero resembles a bracket', () => {
  expect(
    parseException('Fruit 036000291452 El 2 2 [J 0 2 12345678')[0].qty,
  ).toBe('2');
});

it('checks product code lengths, leading zeros and check digits', () => {
  expect(validCode('00036000291452')).toBe(true);
  expect(validCode('036000291453')).toBe(false);
  expect(validCode('000000000000')).toBe(false);
  expect(validCode('123456')).toBe(false);
});

it('reads net after shortages and damage without inventing prices', () => {
  const items = parseException(
    'Fruit cup 036000291452 5 1 4 1 0 3 12345678\nSnack box 036000291453 1 1 0 0 0 0 12345678',
    ['00036000291452'],
  );
  expect(items).toEqual([
    { name: 'Fruit cup', qty: '3', barcode: '00036000291452', cost: '' },
    { name: 'Snack box', qty: '0', barcode: '', cost: '' },
  ]);
});

it('requires manual correction of conflicting quantities', () => {
  expect(parseException('Milk 036000291452 4 1 4 0 0 4 12345678')[0].qty).toBe(
    '',
  );
});
it('parses delivered/returned exception rows as net', () => {
  expect(parseException('Coke 12pk delivered 8 returned 2')[0].qty).toBe('6');
});
