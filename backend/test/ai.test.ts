import assert from 'node:assert/strict';
import { test } from 'node:test';
import { verifyFindings } from '../src/ai-extract.js';
import { verifyReading } from '../src/ai-images.js';
import type { BuildSheetTab } from '../src/buildsheet.js';
import { checkEventDates, checkOffers, offerLines, scriptingHeader } from '../src/content-check.js';

const cells = new Map([
  ['B7', 'IN-STORE/PHONE'],
  ['F43', 'Holiday Sales Event'],
  ['F45', 'Savings up to $50,000'],
  ['SCRIPT1', 'SMS – Day 1 Hi {contact_name}, our event is on.']
]);

test('AI cell findings: only values really in the named cell, with enough confidence', () => {
  const findings = verifyFindings({
    fields: {
      'Appointment Type': { value: 'IN-STORE/PHONE', cell: 'b7', confidence: 0.9 },
      'Campaign Type': { value: 'Sales', cell: 'B7', confidence: 0.95 }, // not in B7: invented
      'Tracking #': { value: '604-555-0100', cell: 'Z99', confidence: 0.9 }, // no such cell
      'Not a field': { value: 'IN-STORE/PHONE', cell: 'B7', confidence: 0.9 }
    },
    eventName: { value: 'Holiday Sales Event', cell: 'F43', confidence: 0.4 }, // too unsure
    offers: [{ value: 'Savings up to $50,000', cell: 'F45', confidence: 0.9 }, { value: '0% financing', cell: 'F45', confidence: 0.9 }],
    scripts: [{ kind: 'sms', value: 'Hi {contact_name}, our event is on.', cell: 'SCRIPT1', confidence: 0.9 }, { kind: 'fax', value: 'x', cell: 'B7' }]
  }, cells);
  assert.deepEqual(Object.keys(findings.fields), ['Appointment Type']);
  assert.equal(findings.fields['Appointment Type'].cell, 'B7');
  assert.equal(findings.eventName, undefined);
  assert.deepEqual(findings.offers.map((o) => o.value), ['Savings up to $50,000']);
  assert.deepEqual(findings.scripts.map((s) => s.kind), ['sms']);
  assert.deepEqual(verifyFindings('not json at all', cells).offers, []);
});

test('AI image readings: facts must be in the image\'s own transcription', () => {
  const reading = verifyReading({
    kind: 'email',
    text: 'BY INVITATION ONLY. Savings up to $50,000. Spin & Win with every purchase. Offers valid November 19–22, 2026.',
    brand: 'Example Motors', // not in the text
    offers: ['Savings up to $50,000', 'Spin & Win with every purchase', 'Free oil changes for life'],
    eventDates: ['November 19–22, 2026']
  });
  assert.equal(reading.kind, 'email');
  assert.equal(reading.brand, undefined);
  assert.deepEqual(reading.offers, ['Savings up to $50,000', 'Spin & Win with every purchase']);
  assert.deepEqual(reading.eventDates, ['November 19–22, 2026']);
  assert.equal(verifyReading({ kind: 'something odd' }).kind, 'decoration');
});

const baseTab = (extra: Partial<BuildSheetTab>): BuildSheetTab => ({
  name: 'T', hidden: false, right: new Map(), below: new Map(), lists: new Map(), sections: new Map(), cells: [], scripts: [], ...extra
});
const none = { voice: '', sms: '', email: '', subject: '', followUps: [], followSchedule: {} };

test('AI findings fill gaps only, say where they came from, and are not listed twice', () => {
  const tab = baseTab({
    cells: [{ column: 6, row: 45, text: 'Savings up to $50,000' }, { column: 6, row: 46, text: '20% off genuine parts and accessories' }],
    ai: {
      fields: {},
      brand: { value: 'Example Motors', cell: 'the email image at D79' },
      offers: [
        { value: 'Savings up to $50,000', cell: 'the email image at D79' }, // already in the sheet
        { value: 'Spin & Win with every purchase', cell: 'the email image at D79' }
      ],
      taglines: [], eventDates: [{ value: 'November 19–22, 2026', cell: 'the email image at D79' }],
      scripts: [], rvmSchedule: {}, followUpSchedule: {}
    }
  });
  const lines = offerLines(tab);
  assert.deepEqual(lines.map((l) => [l.text, l.aiSource ?? '']), [
    ['Savings up to $50,000', ''],
    ['20% off genuine parts and accessories', ''],
    ['Spin & Win with every purchase', 'the email image at D79']
  ]);
  const offers = checkOffers(tab, { ...none, voice: 'Savings of up to $50,000 and 20% off genuine parts and accessories.' });
  assert.match(offers.find((o) => o.sheet.startsWith('Spin'))!.note, /found by AI in the email image at D79/);
  assert.deepEqual(scriptingHeader(tab), { brand: 'Example Motors', event: undefined, aiSource: 'brand found by AI in the email image at D79' });
  const dates = checkEventDates(tab, { ...none, voice: 'Our event runs through November 30.' });
  assert.deepEqual(dates.map((d) => [d.sheet, d.ok]), [['November 19–22', false]]);
  assert.match(dates[0].note, /found by AI in the email image at D79/);
});
