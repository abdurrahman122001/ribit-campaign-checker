import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { chromium, type Browser, type Page } from 'playwright';
import { collectPage, openTab, readSelector } from '../src/browser.js';

let browser: Browser;
let page: Page;

const HTML = `
<h1>Campaign: Summer Sale</h1>
<div role="tablist">
  <button role="tab" aria-selected="true">Details</button>
  <button role="tab" aria-selected="false" onclick="document.getElementById('budget').hidden=false">Budget</button>
</div>
<label for="name">Campaign name</label><input id="name" name="campaignName" value="  Summer Sale ">
<div class="field"><span class="field-label">Start date</span><input id=":r3:" value="03/04/2026"></div>
<div class="select-container"><div class="label">Objective</div><input role="combobox" value=""><div class="singleValue">Conversions</div></div>
<label><input type="checkbox" name="autoBid" checked> Auto bidding</label>
<dl><dt>Status</dt><dd>Draft</dd></dl>
<section id="budget" hidden><label for="daily">Daily budget</label><input id="daily" value="$1,000.00"></section>
<button type="submit">Save</button>
`;

before(async () => {
  browser = await chromium.launch();
  page = await browser.newPage();
  await page.setContent(HTML);
});
after(() => browser.close());

test('collects labels, values and stable selectors', async () => {
  const snapshot = await collectPage(page);
  const byLabel = Object.fromEntries(snapshot.fields.map((f) => [f.label, f]));
  assert.equal(byLabel['Campaign name'].value, 'Summer Sale');
  assert.deepEqual(byLabel['Campaign name'].selectors, ['input[name="campaignName"]', '#name']);
  assert.equal(byLabel['Start date'].value, '03/04/2026');
  assert.deepEqual(byLabel['Start date'].selectors, [], 'auto-generated ids are not offered');
  assert.equal(byLabel['Objective'].value, 'Conversions');
  assert.equal(byLabel['Auto bidding'].value, 'true');
  assert.deepEqual(snapshot.pairs, [{ label: 'Status', value: 'Draft', kind: 'dt/dd' }]);
  assert.deepEqual(snapshot.tabs.map((t) => t.name), ['Details', 'Budget']);
  assert.ok(!snapshot.fields.some((f) => f.label === 'Daily budget'), 'hidden tab fields are not listed yet');
});

test('opens a tab and reads by selector', async () => {
  await openTab(page, 'Budget');
  const snapshot = await collectPage(page);
  assert.equal(snapshot.fields.find((f) => f.label === 'Daily budget')?.value, '$1,000.00');
  assert.deepEqual(await readSelector(page, '#daily'), { found: true, count: 1, value: '$1,000.00' });
});

test('refuses to click actions that change data', async () => {
  await page.setContent('<button role="tab">Save</button><button role="tab">Delete campaign</button>');
  await assert.rejects(openTab(page, 'Save'), /Refusing to click/);
  await assert.rejects(openTab(page, 'Delete campaign'), /Refusing to click/);
});
