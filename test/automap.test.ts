import assert from 'node:assert/strict';
import { test } from 'node:test';
import { autoCompare, findNameColumn, findUrlColumn, inferType, matchColumn, type PageItem } from '../src/automap.js';

const page: PageItem[] = [
  { label: 'Campaign name', value: 'Summer Sale', section: 'Page' },
  { label: 'Daily budget ($)', value: '$1,000.00', section: 'Tab: Budget' },
  { label: 'Start Date:', value: 'Mar 4, 2026', section: 'Tab: Schedule' },
  { label: 'End date', value: 'Mar 31, 2026', section: 'Tab: Schedule' },
  { label: 'Objective', value: 'Conversions', section: 'Page' },
  { label: 'Target locations', value: 'United States', section: 'Tab: Targeting' },
  { label: 'Help: learn how budgets and bidding strategies work for your campaigns', value: '', section: 'Page' }
];

test('matches columns to fields by name', () => {
  assert.equal(matchColumn('Campaign Name', page)?.item.label, 'Campaign name');
  assert.equal(matchColumn('Name', page)?.item.label, 'Campaign name', 'the word "campaign" is ignored');
  assert.equal(matchColumn('start date', page)?.how, 'same name');
  assert.equal(matchColumn('Budget (Daily, $)', page)?.item.label, 'Daily budget ($)');
  assert.equal(matchColumn('Locations', page)?.item.label, 'Target locations');
  assert.equal(matchColumn('Locations', page)?.how, 'similar name');
});

test('does not guess when unsure', () => {
  assert.equal(matchColumn('Date', page), null, 'two date fields: ambiguous');
  assert.equal(matchColumn('Owner', page), null);
  assert.equal(matchColumn('Notes', page), null);
  assert.equal(matchColumn('Bidding', page), null, 'long help text is not a field');
});

test('infers how to compare from the sheet value', () => {
  assert.equal(inferType('2026-03-04'), 'date');
  assert.equal(inferType('3/4/2026'), 'date');
  assert.equal(inferType('$1,000'), 'number');
  assert.equal(inferType('12.5%'), 'number');
  assert.equal(inferType('TRUE'), 'boolean');
  assert.equal(inferType('Conversions'), 'text');
  assert.ok(autoCompare('2026-03-04', 'Mar 4, 2026', {}).match);
  assert.ok(autoCompare('1000', '$1,000.00', {}).match);
  assert.ok(!autoCompare('1000', '$1,200.00', {}).match);
  const unlimited = autoCompare('1000', 'Unlimited', {});
  assert.equal(unlimited.match, false);
  assert.equal(unlimited.type, 'text', 'falls back to text when Ribit shows words');
});

test('finds the name and URL columns', () => {
  const columns = ['Campaign', 'Link', 'Budget', 'Notes'];
  const rows = [{ Campaign: 'Summer', Link: 'Open', Budget: '10', Notes: 'see https://docs.google.com/x' }];
  const links = [{ Link: 'https://app.ribit.ai/campaigns/1' }];
  assert.equal(findUrlColumn(columns, rows, links), 'Link');
  assert.equal(findUrlColumn(columns, rows, links, 'Missing column'), 'Link');
  assert.equal(findNameColumn(columns, 'Link'), 'Campaign');
  assert.equal(findNameColumn(['Campaign URL', 'Campaign Name', 'Budget'], 'Campaign URL'), 'Campaign Name');
});
