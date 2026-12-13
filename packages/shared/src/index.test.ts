import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isValidUpcA, priceFromCost } from './index';
test('UPC validation preserves leading zeros and rejects invalid demo codes', () => {
  assert.equal(isValidUpcA('049000050103'), true);
  assert.equal(isValidUpcA('49000050103'), false);
  assert.equal(isValidUpcA('040000001017'), false);
  assert.equal(isValidUpcA('012000000927'), false);
});
test('price calculation rounds to cents and rejects invalid costs', () => {
  assert.equal(priceFromCost(185, 30), 241);
  assert.throws(() => priceFromCost(-1, 30), RangeError);
  assert.throws(() => priceFromCost(100, Infinity), RangeError);
});
