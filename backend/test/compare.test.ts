import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compareValues, normalizeText, parseDate, parseNumber } from '../src/compare.js';

test('text ignores extra spaces, case and curly quotes', () => {
  assert.equal(normalizeText('  Summer   SALE  '), 'summer sale');
  assert.ok(compareValues("Women's  Shoes", 'women’s shoes', { type: 'text' }).match);
  assert.ok(!compareValues('Summer Sale', 'Winter Sale', { type: 'text' }).match);
});

test('numbers in different formats', () => {
  assert.equal(parseNumber('$1,234.50'), 1234.5);
  assert.equal(parseNumber('USD 40'), 40);
  assert.equal(parseNumber('12.5%'), 12.5);
  assert.equal(parseNumber('(300)'), -300);
  assert.equal(parseNumber('1.2K'), 1200);
  assert.equal(parseNumber('1.234,5 €', ','), 1234.5);
  assert.equal(parseNumber('12abc'), null);
  assert.equal(parseNumber('1,23'), null);
  assert.ok(compareValues('1000', '$1,000.00', { type: 'number' }).match);
  assert.ok(!compareValues('1000', '1,001', { type: 'number' }).match);
});

test('dates in different formats', () => {
  assert.equal(parseDate('2026-03-04'), '2026-03-04');
  assert.equal(parseDate('2026-03-04T10:00:00Z'), '2026-03-04');
  assert.equal(parseDate('03/04/2026', 'MDY'), '2026-03-04');
  assert.equal(parseDate('03/04/2026', 'DMY'), '2026-04-03');
  assert.equal(parseDate('25/12/26', 'MDY'), '2026-12-25');
  assert.equal(parseDate('Mar 4, 2026'), '2026-03-04');
  assert.equal(parseDate('4th March 2026'), '2026-03-04');
  assert.equal(parseDate('Wednesday, March 4 2026 10:00 AM'), '2026-03-04');
  assert.equal(parseDate('02/30/2026'), null);
  assert.ok(compareValues('3/4/2026', 'Mar 4, 2026', { type: 'date', sheetDateOrder: 'MDY', ribitDateOrder: 'MDY' }).match);
  assert.ok(compareValues('4/3/2026', '2026-03-04', { type: 'date', sheetDateOrder: 'DMY', ribitDateOrder: 'MDY' }).match);
});

test('booleans and empty values', () => {
  assert.ok(compareValues('Yes', 'true', { type: 'boolean' }).match);
  assert.ok(compareValues('', '  ', { type: 'text' }).match);
  assert.ok(!compareValues('100', '', { type: 'number' }).match);
  assert.equal(compareValues('abc', '10', { type: 'number' }).problem, 'sheet value is not a number');
});
