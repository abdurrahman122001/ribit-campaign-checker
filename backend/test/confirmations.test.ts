import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyConfirmations, confirmationKey, type Confirmation } from '../src/confirmations.js';

const url = 'https://app.ribit.ai/view-campaign-details/ABC';
type Row = Parameters<typeof applyConfirmations>[0][number];

test('confirmed items show as CONFIRMED; changed content is not confirmed again', () => {
  const confirmation: Confirmation = { campaign: 'Example Event', campaignUrl: url, field: 'SMS messages', source: 'dealer', note: 'approved by email 3 Dec', confirmedAt: '2026-12-29T10:00:00.000Z' };
  const confirmations = { [confirmationKey(url, 'SMS messages', 'Day 1: Hi there')]: confirmation };
  const rows: Row[] = [
    ['Example Event', 'SMS messages', '', 'Day 1: Hi there', 'NOT CONFIRMED', 'not confirmed yet'],
    ['Example Event', 'Voice message (RVM)', '', 'Hello', 'NOT CONFIRMED', 'not confirmed yet'],
    ['Example Event', 'Campaign Type', 'Sales', 'Sales', 'OK', '']
  ];
  const [sms, voice, type] = applyConfirmations(rows, () => url, confirmations);
  assert.equal(sms[4], 'CONFIRMED');
  assert.match(sms[5], /confirmed on 2026-12-29: the dealer sent or approved it .* \(approved by email 3 Dec\)/);
  assert.equal(voice[4], 'NOT CONFIRMED');
  assert.equal(type[4], 'OK');
  // Ribit's SMS changed: the confirmation was for the old text.
  const changed = applyConfirmations([['Example Event', 'SMS messages', '', 'Day 1: Hi there, new offer!', 'NOT CONFIRMED', 'x']], () => url, confirmations);
  assert.equal(changed[0][4], 'NOT CONFIRMED');
  // Spacing and case do not matter.
  assert.equal(applyConfirmations([['Example Event', 'SMS messages', '', '  day 1:   hi THERE ', 'NOT CONFIRMED', 'x']], () => url, confirmations)[0][4], 'CONFIRMED');
});
