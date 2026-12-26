import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isPlaceholder, labelKey, type BuildSheetTab } from '../src/buildsheet.js';
import { matchTab, tabPeriod, titleEvent, type RibitCampaign } from '../src/buildsheet-check.js';
import { compareValues, normalizePhone } from '../src/compare.js';

const tab = (name: string, campaignName = ''): BuildSheetTab => ({
  name,
  hidden: false,
  right: new Map([['dealer name', 'JLR Vancouver'], ['campaign name', campaignName]]),
  below: new Map(),
  lists: new Map(),
  sections: new Map(),
  cells: [],
  scripts: []
});
const campaigns: RibitCampaign[] = [
  { name: 'Boxing Week Sales Event, JLR Vancouver, Dec 21, Jessica', master: '', created: 'Dec 21, 2026 12:10 pm', url: 'u1' },
  { name: 'VIP Sales Event, JLR Vancouver, Nov 16, Jessica', master: '', created: 'Nov 16, 2026 10:00 am', url: 'u2' },
  { name: 'Massive Inventory Clearance (Refreshed), JLR Vancouver, Dec 2, Carla', master: '', created: 'Dec 02, 2025 09:00 am', url: 'u3' },
  { name: 'Massive 2025 Clearance, JLR Vancouver, Nov 24, Carla', master: '', created: 'Nov 24, 2025 09:00 am', url: 'u4' }
];

test('reads build-sheet labels and skips template hints', () => {
  assert.equal(labelKey('DEALER ADDRESS*'), 'dealer address');
  assert.equal(labelKey('Event Date ( If Applicable )'), 'event date');
  assert.ok(isPlaceholder('( NUMBER AT DEALERSHIP / USER DIRECT LINE )'));
  assert.ok(isPlaceholder('> (email / name)'));
  assert.ok(isPlaceholder('(dealership@ribituser.com)'));
  assert.ok(!isPlaceholder('(778) 654-4626'), 'a phone number in brackets is a value');
});

test('links tabs to Ribit campaigns without guessing', () => {
  assert.deepEqual(tabPeriod('JLR Vancouver - December 2026'), { month: 11, year: 2026 });
  assert.equal(matchTab(tab('JLR Vancouver - December 2026'), campaigns).campaign?.url, 'u1');
  assert.equal(matchTab(tab('JLR Vancouver - November 2026'), campaigns).campaign?.url, 'u2');
  assert.equal(matchTab(tab('JLR Vancouver - November', 'Massive 2025 Clearance'), campaigns).campaign?.url, 'u4');
  assert.equal(matchTab(tab('JLR Vancouver - December', 'Massive Clearance'), campaigns).campaign?.url, 'u3');
  const january = matchTab(tab('JLR Vancouver - January'), campaigns);
  assert.match(january.problem ?? '', /created in January/);
  assert.equal(january.notInRibit, true, 'no Ribit campaign: skipped, not a problem');
  const ambiguous = matchTab(tab('JLR Vancouver - December'), campaigns);
  assert.match(ambiguous.problem ?? '', /2 Ribit campaigns could be this tab/);
  assert.ok(!ambiguous.notInRibit, 'several Ribit campaigns: still reported');
  assert.equal(matchTab(tab('Other Dealer - March'), []).notInRibit, true);
  assert.equal(titleEvent('Private Sale Event, JLR Vancouver, March 3, Jessica'), 'Private Sale Event');
});

test('compares phones, lists, addresses and time zones', () => {
  assert.equal(normalizePhone('+1 (778) 654-4626'), '7786544626');
  assert.ok(compareValues('(778) 654 - 2488', '+17786542488', { type: 'phone' }).match);
  assert.ok(compareValues('17788830180, 6043073005', '+16043073005,+17788830180', { type: 'phones' }).match);
  const phones = compareValues('17788830180, 16042501610', '+17788830180', { type: 'phones' });
  assert.equal(phones.match, false);
  assert.equal(phones.problem, 'not in Ribit: 6042501610');
  assert.ok(compareValues('A@x.ca, b@x.ca', 'b@x.ca,a@x.ca', { type: 'emails' }).match);
  assert.ok(compareValues('1788 W 4th Ave, Vancouver, BC V6J 1M1', '1788 W 4th Ave, Vancouver, BC', { type: 'address' }).match);
  assert.ok(!compareValues('1788 W 4th Ave', '200 Main St', { type: 'address' }).match);
  assert.ok(compareValues('PST/PDT', 'PDT (Dec 23, 2026 02:17 PM)', { type: 'timezone' }).match);
  assert.ok(!compareValues('EST/EDT', 'PDT (Dec 23, 2026 02:17 PM)', { type: 'timezone' }).match);
});

test('recognises Google Sheets links', async () => {
  const { sheetId } = await import('../src/google-sheet.js');
  assert.equal(sheetId('https://docs.google.com/spreadsheets/d/1W-qhRG5tWU3vcAf9IjJlBgAH4Mtsgm1dCgJCVEzRN3I/edit?gid=1816007155#gid=1816007155'), '1W-qhRG5tWU3vcAf9IjJlBgAH4Mtsgm1dCgJCVEzRN3I');
  assert.equal(sheetId('https://example.com/spreadsheets/d/1W-qhRG5tWU3vcAf9IjJlBgAH4Mtsgm1dCgJCVEzRN3I'), null);
  assert.equal(sheetId('not a link'), null);
});

test('equivalent values count as the same for their field only', async () => {
  const { areEquivalent } = await import('../src/buildsheet-check.js');
  const config = { equivalentValues: { 'Appointment Type': [['IN-STORE/PHONE', 'In Store']] } };
  assert.ok(areEquivalent(config, 'Appointment Type', 'IN-STORE/PHONE', 'In Store'));
  assert.ok(areEquivalent(config, 'appointment type', 'in-store/phone', '  in store '));
  assert.ok(!areEquivalent(config, 'Appointment Type', 'IN-STORE/PHONE', 'Phone'));
  assert.ok(!areEquivalent(config, 'Campaign Type', 'IN-STORE/PHONE', 'In Store'), 'other fields are not affected');
  assert.ok(!areEquivalent({}, 'Appointment Type', 'IN-STORE/PHONE', 'In Store'));
});

test('Campaign Name is never shown or compared, with or without a name in the sheet', async () => {
  const { checkTab } = await import('../src/buildsheet-check.js');
  const { chromium } = await import('playwright');
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    // checkTab opens the campaign page itself; serve one from a data URL.
    const html = '<h1>Campaign Details: Massive Inventory Clearance (Refreshed), JLR Vancouver, Dec 12, Carla</h1>' +
      '<h2 class="camp_title">Campaign Details</h2><p class="camp_label"><span class="stitle">Campaign Type:</span> <span><b>Sales</b></span></p>';
    const url = `data:text/html,${encodeURIComponent(html)}`;
    const config = { numberTolerance: 0.005, decimalSeparator: '.', dateOrder: { sheet: 'MDY', ribit: 'MDY' } } as any;
    for (const name of ['', 'Massive Clearance']) {
      const t: BuildSheetTab = { ...tab('JLR Vancouver - December'), right: new Map([['dealer name', 'JLR Vancouver'], ['campaign name', name], ['campaign type', 'Sales']]) };
      const { rows } = await checkTab(page, config, t, url, t.name, 'matched');
      assert.ok(!rows.some((r) => r[1] === 'Campaign Name'), `no Campaign Name row (sheet name: "${name}")`);
      assert.equal(rows.find((r) => r[1] === 'Campaign Type')![4], 'OK');
    }
  } finally {
    await browser.close();
  }
});

test('compares time ranges and dealer names with initials', () => {
  assert.ok(compareValues('10:30 - 4:30 pm', '10:30 AM - 4:30 PM', { type: 'timerange' }).match);
  assert.ok(compareValues('10 - 6 pm', '10:00 AM - 6:00 PM', { type: 'timerange' }).match);
  assert.ok(compareValues('12 pm - 4 pm', '12:00 PM - 4:00 PM', { type: 'timerange' }).match);
  assert.ok(!compareValues('10:30 - 4:30 pm', '10:00 AM - 3:30 PM', { type: 'timerange' }).match);
  assert.ok(compareValues('JLR Vancouver', 'Jaguar & Land Rover of Vancouver', { type: 'dealer' }).match);
  assert.ok(!compareValues('JLR Toronto', 'Jaguar & Land Rover of Vancouver', { type: 'dealer' }).match);
  assert.ok(!compareValues('Audi Vancouver', 'Jaguar & Land Rover of Vancouver', { type: 'dealer' }).match);
});

test('drop schedule days: per section, and a day missing in Ribit is wrong', async () => {
  const { checkTab } = await import('../src/buildsheet-check.js');
  const { chromium } = await import('playwright');
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const label = (k: string, v: string) => `<p class="camp_label"><span class="stitle">${k}:</span> <span><b>${v}</b></span></p>`;
    const html = '<h1>Campaign Details: X, JLR Vancouver, Nov 24, Carla</h1><h2 class="camp_title">Scheduler Details</h2>' +
      label('Monday (30)', '10:30 AM - 4:30 PM') + label('Tuesday (30)', '10:00 AM - 3:30 PM');
    const url = `data:text/html,${encodeURIComponent(html)}`;
    const config = { numberTolerance: 0.005, decimalSeparator: '.', dateOrder: { sheet: 'MDY', ribit: 'MDY' } } as any;
    const rvm = new Map([['monday', '10:30 - 4:30 pm'], ['tuesday', '10:30 - 4:30 pm'], ['saturday', '10 - 5 pm']]);
    const followUp = new Map([['monday', '10 - 6 pm']]);
    const t: BuildSheetTab = { ...tab('JLR Vancouver - November'), sections: new Map([['drop strategy - rvm', rvm], ['drop strategy - follow up', followUp]]) };
    const { rows } = await checkTab(page, config, t, url, t.name, 'matched');
    const status = (name: string) => rows.find((r) => r[1] === name)?.[4];
    assert.equal(status('RVM Drops Monday'), 'OK', 'uses the RVM section, not FOLLOW UP');
    assert.equal(status('RVM Drops Tuesday'), 'WRONG');
    assert.equal(status('RVM Drops Saturday'), 'WRONG', 'filled in the sheet but not scheduled in Ribit');
    assert.equal(status('RVM Drops Wednesday'), undefined, 'blank in the sheet: not compared');
  } finally {
    await browser.close();
  }
});

test('drops per interval: "30 / 10 mins" against "Monday (30)" and "Interval: 10 Minutes"', async () => {
  const { checkTab } = await import('../src/buildsheet-check.js');
  const { chromium } = await import('playwright');
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const label = (k: string, v: string) => `<p class="camp_label"><span class="stitle">${k}:</span> <span><b>${v}</b></span></p>`;
    const html = '<h1>Campaign Details: X</h1><h2 class="camp_title">Scheduler Details</h2>' +
      label('Monday (20)', '10:00 AM - 3:30 PM') + label('Interval', '10 Minutes');
    const url = `data:text/html,${encodeURIComponent(html)}`;
    const config = { numberTolerance: 0.005, decimalSeparator: '.', dateOrder: { sheet: 'MDY', ribit: 'MDY' } } as any;
    const t: BuildSheetTab = { ...tab('JLR Vancouver - December'), sections: new Map([['drop strategy - rvm', new Map([['drops per interval', '30 / 10 mins']])]]) };
    const { rows } = await checkTab(page, config, t, url, t.name, 'matched');
    const row = (name: string) => rows.find((r) => r[1] === name)!;
    assert.deepEqual(row('RVM Drops per Interval').slice(2, 5), ['30', '20', 'WRONG']);
    assert.deepEqual(row('RVM Interval (minutes)').slice(2, 5), ['10', '10', 'OK']);
  } finally {
    await browser.close();
  }
});
