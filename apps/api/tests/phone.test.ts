import { expect, it } from 'vitest';
import { parseOcrRows, parseOcrText } from '../src/invoice';

it('checks the UPC and extension before separating merged net and units', () => {
  const rows = ['Whsl Cases Units Net Amount', 'GAT FT PNCH 0-52000-32866-0',
    '70.00 1 243484 34.84', 'PEPSI 0-12000-80994-1', '30.00 1 2 11.44 11.44',
    'Wrong check 0-12000-80994-2', '30.00 1 21144 11.44',
    'Bad net 0-12000-80996-5', '15.00 2 412581 25.02'];
  const expected = [
    {name:'GAT FT PNCH', barcode:'052000328660', qty:24, unitCostCents:145},
    {name:'PEPSI', barcode:'012000809941', qty:2, unitCostCents:572},
  ];
  expect(parseOcrRows(rows)).toEqual(expected);
  expect(parseOcrText(rows.join('\n')).lines).toEqual(expected);
});

it('keeps cases separate from individual units and rejects damaged extensions', () => {
  expect(parseOcrRows(['GAT FRPNCH PET 52000328660 2 CS $34.84 $69.68',
    'SODA 012000809941 1 CS $11.44 $99.99'])).toEqual([
    {name:'GAT FRPNCH PET (case)', barcode:'052000328660', qty:2, unitCostCents:3484},
  ]);
});

it('counts repeated grocery rows without making up a barcode', () => {
  expect(parseOcrText('WHOLE FOODS MARKET\n* HEAVY CREAM NP 3.39 F\n* HEAVY CREAM NP 3.39 F\nTAX 0.00').lines)
    .toEqual([{name:'HEAVY CREAM', qty:2, unitCostCents:339}]);
});
