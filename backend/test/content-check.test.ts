import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { BuildSheetTab } from '../src/buildsheet.js';
import type { RibitMessages } from '../src/buildsheet-check.js';
import { checkEventDates, checkMessages, checkOffers, checkRibitFigures, checkSmsSequence, eventDatesIn, moneyIn, offerLines, percentsIn } from '../src/content-check.js';

const tab = (cells: [string, number, string][], extra: Partial<BuildSheetTab> = {}): BuildSheetTab => ({
  name: 'T', hidden: false, right: new Map(), below: new Map(), lists: new Map(), sections: new Map(), scripts: [],
  cells: cells.map(([col, row, text]) => ({ column: 'DEFG'.indexOf(col) + 4, row, text })),
  ...extra
});
const messages = (m: Partial<RibitMessages>): RibitMessages => ({ voice: '', sms: '', email: '', subject: '', followUps: [], followSchedule: {}, ...m });

// Texts as in the Example Motors sheet and Ribit (shortened where it does not matter).
const octoberTab = tab([
  ['F', 7, '2026-10-14'],
  ['F', 41, 'Additional loyalty savings of up to $10,000**'],
  ['F', 42, 'lease payments starting from $499† per month'],
  ['F', 43, '$1,000†† trade-in enhancement credit'],
  ['F', 44, '20%‡ off genuine parts and accessories'],
  ['F', 45, 'Spin & Win‡‡ with every purchase'],
  ['F', 46, 'Present this invitation to receive a $1,000 event incentive§'],
  ['F', 47, 'Pat Lee'],
  ['F', 48, '1899-12-30'],
  ['F', 49, '*Savings up to $50,000 on select 2024 EV-1 models (STK# A0001). †Lease a new 2026 Model D from $499 per month at 5.29% APR for 24 months on approved credit (OAC) with $15,531.71 down payment. Offers valid on approved credit from October 22–25, 2026, during the VIP Sales Event. Conditions apply. DL # 00000'],
  ['F', 50, 'Savings up to $50,000']
]);
const octoberRibit = messages({
  voice: 'You may qualify for additional loyalty savings of up to $10,000, lease payments starting from $499 per month, and a $1,000 trade-in enhancement credit. You can also enjoy 20% off genuine parts and accessories, plus spin and win with every purchase. And when you present your invitation at the event, you\'ll receive an additional $1,000 event incentive.',
  sms: 'Just left you a vm about our Example Access Event this October. You may qualify for up to $10k in additional loyalty savings, lease payments from $499/month, and a $1k trade-in enhancement credit.',
  subject: 'Exclusive October Opportunities'
});

test('facts: amounts and percentages in any format', () => {
  assert.deepEqual(moneyIn('$50,000 on select 2024 EV-1, $1 500, $44000, $10K, $1k, $499†'), [50000, 1500, 44000, 10000, 1000, 499]);
  assert.deepEqual(percentsIn('20%‡ off, as low .9% Financing, financing as low as .9 percent, 0 %, 5.29% APR'), [20, 0.9, 0.9, 0, 5.29]);
});

test('offer lines: offers kept; names, stray dates and fine print left out', () => {
  const lines = offerLines(octoberTab).map((l) => l.text);
  assert.ok(lines.includes('Savings up to $50,000'));
  assert.ok(lines.includes('Spin & Win‡‡ with every purchase'));
  assert.ok(!lines.includes('Pat Lee'));
  assert.ok(!lines.some((l) => l.startsWith('1899') || l.startsWith('*Savings')));
});

test('1. Example Access: the $50,000 EV-1 offer is missing; Spin & Win and 20% are there', () => {
  const results = checkOffers(octoberTab, octoberRibit);
  const byText = (start: string) => results.find((r) => r.sheet.startsWith(start))!;
  assert.equal(byText('Savings up to $50,000').ok, false);
  assert.equal(byText('Spin & Win').ok, true);
  assert.match(byText('Spin & Win').ribit, /voice message/);
  assert.equal(byText('20% off genuine').ok, true);
  assert.equal(byText('Additional loyalty savings').ok, true);
  assert.equal(results.filter((r) => !r.ok).length, 1, 'only the $50,000 offer is missing');
});

test('1. Holiday: the two taglines are missing, the offers are there', () => {
  const boxing = tab([
    ['F', 42, 'JAGUAR VANCOUVER'], ['F', 43, 'Holiday Sales Event'],
    ['F', 45, 'Savings up to $50,000'], ['F', 46, '$1,000 trade-in enhancement credit'], ['F', 47, '20% off genuine parts and accessories'],
    ['F', 51, 'Taglines:'], ['F', 52, '2026 Model Year Clearance'], ['F', 53, 'Exclusive In-Store Incentives']
  ]);
  const ribit = messages({
    voice: 'We\'re having our Holiday sales event from December 21st through the 31st. There are savings of up to $50,000 on select models, $1,000 trade-in enhancement credit, and 20% off genuine parts and accessories.',
    subject: 'A Holiday Note from Example Motors'
  });
  const results = checkOffers(boxing, ribit);
  assert.deepEqual(results.filter((r) => !r.ok).map((r) => r.field), ['Tagline: 2026 Model Year Clearance', 'Tagline: Exclusive In-Store Incentives']);
  assert.equal(results.filter((r) => r.ok).length, 3);
});

test('1. Private Sale: all offers are in Ribit (the stock number does not matter)', () => {
  const march = tab([
    ['D', 40, 'Up to $50000 off ev-1 ( EV ) on cash'], ['D', 41, 'as low .9% Financing'],
    ['D', 42, 'Demo Clearance - Past Model Year Clearance ( 2025 )'], ['D', 43, 'Savings up to $25000 ( STK# A0002 )'],
    ['D', 45, 'No Fluff - Get to the Point'], ['D', 46, 'Brand messaging is a must']
  ]);
  const ribit = messages({ voice: 'including up to $50,000 off select EV-1 models on cash purchases, financing as low as 0.9%, and up to $25,000 off demos and 2025 models.' });
  const results = checkOffers(march, ribit);
  assert.equal(results.length, 4, 'writing instructions are not offers');
  assert.ok(results.every((r) => r.ok), JSON.stringify(results.filter((r) => !r.ok)));
});

test('2. Big Clearance: Ribit\'s $44,000 is not in the sheet', () => {
  const november = tab([], { scripts: [{ kind: 'sms', text: 'SMS – Day 1 Hey {contact_name}, we’ve just launched our Big Clearance on 2025’s with some large discounts, rates from 0 % and trade enhancement credits up to $1500.' }] });
  const ribit = messages({ sms: 'We’ve just launched our Big Clearance on 2025’s with discounts up to $44000 on select models, rates from 0 % and trade enhancement credits up to $1500.', voice: 'hefty discounts up to $44,000 on select models. Rates starting at 0% and trade enhancement credits up to $1,500.' });
  const results = checkRibitFigures(november, ribit);
  assert.equal(results.length, 1);
  assert.equal(results[0].field, 'Figure only in Ribit: $44,000');
  assert.match(results[0].ribit, /SMS/);
  assert.match(results[0].ribit, /voice message/);
  assert.deepEqual(checkRibitFigures(octoberTab, octoberRibit), [], 'every Ribit figure is in the October sheet');
});

test('3. Private Sale SMS: Day 3 is in Ribit\'s follow-ups; Day 20 is missing', () => {
  const march = tab([], { scripts: [{ kind: 'sms', text: 'SMS – Day 1 Hi {contact_name}, it’s {sales_person} from Example Motors, just left you a quick vm. Your name came up in our VIP list as we were reviewing upgrade opportunities and I think you could make out really well in our private sale event. Would you be open to a quick chat? SMS – Day 3 Hi {contact_name}, just checking back in to make sure you saw my message. Btw, I also meant to share this so you have all the info. (Insert Image) SMS – Day 7 Hi {contact_name}, it’s {sales_person} from Example Motors. I just wanted to touch base again as we’ve seen many clients with similar profiles do very well with this event, especially with our current incentives. Would you like for me to run some numbers for you? SMS – Day 20 Hey {contact_name}, we have some amazing offers on the table if an upgrade’s something you’ve been considering. Pls let me know either way. Thx' }] });
  const ribit = messages({
    sms: 'Hi {contact_name}, it’s {sales_person} from Example Motors, just left you a quick vm. Your name came up in our VIP list as we were reviewing upgrade opportunities and I think you could make out really well in our private sale event. Would you be open to a quick chat?',
    followUps: [
      { day: 3, type: 'SMS', content: 'Hi {contact_name}, just checking back in to make sure you saw my message. Btw, I also meant to share this so you have all the info.' },
      { day: 7, type: 'SMS', content: 'Hi {contact_name}, it’s {sales_person} from Example Motors. I just wanted to touch base again as we’ve seen many clients with similar profiles do very well with this event, especially with our current incentives. Would you like for me to run some numbers for you?' },
      { day: 15, type: 'SMS', content: 'Hi {contact_name}, my manager asked me to check in again as we have your name marked on our VIP list.' }
    ]
  });
  const results = checkSmsSequence(march, ribit);
  const day = (n: number) => results.find((r) => r.field === `SMS Day ${n}`)!;
  assert.equal(day(1).ok, true);
  assert.equal(day(3).ok, true, 'Day 3 is in the follow-ups');
  assert.equal(day(7).ok, true);
  assert.equal(day(20).ok, false);
  assert.match(day(20).note, /Ribit has no SMS on day 20/);
  assert.equal(day(15).ok, false, 'Ribit has a day the sheet does not');
});

test('4. event dates: October 22–25 is not in Ribit; F7 "Added" dates are ignored', () => {
  assert.deepEqual(eventDatesIn('Offers valid on approved credit from October 22–25, 2026').map((d) => d.days), [[22, 25]]);
  assert.deepEqual(eventDatesIn('NOW UNTIL NOV 30').map((d) => [d.month, d.days]), [[10, [30]]]);
  assert.deepEqual(eventDatesIn('Exclusive October 2026 Opportunities'), [], 'a year is not a day');
  const results = checkEventDates(octoberTab, octoberRibit);
  assert.deepEqual(results.map((r) => [r.sheet, r.ok]), [['October 22–25', false]]);
  const added = tab([['F', 7, 'Added Nov 21 2025']]);
  assert.deepEqual(checkEventDates(added, messages({})), []);
  const boxing = tab([], { right: new Map([['event date', 'December 21 to 31']]) });
  assert.equal(checkEventDates(boxing, messages({ voice: 'our Holiday sales event from December 21st through the 31st' }))[0].ok, true);
});

test('a tab that planned no messages: no figure checks, but Ribit\'s voice message is reported as not in the sheet', () => {
  const empty = tab([['F', 36, 'See below for image inspiration. Must look more like'], ['F', 37, 'a photograph than AI.']]);
  const results = checkMessages(empty, messages({ voice: 'savings of up to $50,000 and rates from 3.29%' }));
  assert.deepEqual(results.map((r) => [r.field, r.notInSheet]), [['Voice message (RVM)', true]]);
});

test('5. voice script and figures in the sheet\'s scripts', async () => {
  const { checkScripts, checkSheetScriptFigures } = await import('../src/content-check.js');
  const sheet = tab([], { scripts: [
    { kind: 'rvm', text: 'RVM – Day 1 Oh hi there, this is Alex calling from Example Motors. We’ve just launched our Big Clearance event on all 2025 vehicles. Right now we’re offering hefty discounts, rates starting at 0 %, and trade enhancement credits up to $1 500.' },
    { kind: 'sms', text: 'SMS – Day 1 Offers include up to $44k off select vehicles, 0% financing, $1,500 trade boost, and now a $500 credit toward parts or service.' }
  ] });
  const ribit = messages({ voice: 'Oh hi there, this is Alex. We\'ve just launched our massive inventory clearance event on all 2025 vehicles. Right now we\'re offering hefty discounts up to $44,000 on select models. Rates starting at 0% and trade enhancement credits up to $1,500.' });
  const scripts = checkScripts(sheet, ribit);
  assert.equal(scripts.length, 1);
  assert.equal(scripts[0].field, 'Voice message (RVM)');
  assert.equal(scripts[0].ok, true, scripts[0].note);
  const unrelated = checkScripts(sheet, messages({ voice: 'Hello, please call us back about your service appointment.' }));
  assert.equal(unrelated[0].ok, false);
  // $44k, 0% and $1,500 are in Ribit; the $500 parts credit is not.
  assert.deepEqual(checkSheetScriptFigures(sheet, ribit).map((r) => r.field), ['Figure only in sheet: $500']);
});

test('follow-ups are read from the collapsed section text', async () => {
  const { readMessages } = await import('../src/buildsheet-check.js');
  const follow = 'Normal Follow Up (SMS) ▶ Monday: 10:00 AM - 6:00 PM Day: 3 Type: SMS Content: Hi {contact_name}, just checking back in. Day: 7 Type: SMS Content: Hi again.';
  const result = readMessages('SMS Content:\n1 message- Hi there\nEmail Subject:', 'voice', '1 subject- Hello', follow);
  assert.equal(result.sms, 'Hi there');
  assert.equal(result.subject, 'Hello');
  assert.deepEqual(result.followUps.map((f) => [f.day, f.type, f.content]), [[3, 'SMS', 'Hi {contact_name}, just checking back in.'], [7, 'SMS', 'Hi again.']]);
});

test('6. follow-up schedule: a Sunday in the sheet that Ribit does not send on', async () => {
  const { checkFollowUpSchedule } = await import('../src/content-check.js');
  const { readMessages } = await import('../src/buildsheet-check.js');
  const ribit = readMessages('', '', '', 'Normal Follow Up (SMS) ▶ Monday: 10:00 AM - 6:00 PM Friday: 10:00 AM - 5:00 PM Saturday: 10:00 AM - 5:00 PM Day: 2 Type: SMS Content: Hi.');
  assert.deepEqual(ribit.followSchedule, { Monday: '10:00 AM - 6:00 PM', Friday: '10:00 AM - 5:00 PM', Saturday: '10:00 AM - 5:00 PM' });
  const sheet = tab([], { sections: new Map([['drop strategy - follow up', new Map([['monday', '10 - 6 pm'], ['friday', '10 - 6 pm'], ['saturday', '10 - 5 pm'], ['sunday', '12 pm - 4 pm']])]]) });
  const results = checkFollowUpSchedule(sheet, ribit);
  assert.deepEqual(results.map((r) => [r.field, r.ok]), [
    ['Follow-up times Monday', true], ['Follow-up times Friday', false], ['Follow-up times Saturday', true], ['Follow-up times Sunday', false]
  ]);
});

test('7. sales user title should be how the voice message introduces the caller', async () => {
  const { checkSalesTitle } = await import('../src/content-check.js');
  const sheet = tab([], { right: new Map([['sales user title', 'Calling on Behalf of Pat Lee, General Manager']]) });
  assert.equal(checkSalesTitle(sheet, messages({ voice: 'Hi, it is Sam calling on behalf of Pat Lee, General Manager at Example Motors.' }))[0].ok, true);
  assert.equal(checkSalesTitle(sheet, messages({ voice: 'Hi, this is Sam calling on behalf of Example Motors.' }))[0].ok, false);
  const coordinator = tab([], { right: new Map([['sales user title', 'Sales Appointment Coordinator']]) });
  assert.equal(checkSalesTitle(coordinator, messages({ voice: "I'm the sales appointment coordinator calling on behalf of Pat." }))[0].ok, true);
});

test('found offers show Ribit\'s own sentence, not just where it was found', () => {
  const results = checkOffers(octoberTab, octoberRibit);
  const spin = results.find((r) => r.sheet.startsWith('Spin & Win'))!;
  assert.equal(spin.ribit, '"You can also enjoy 20% off genuine parts and accessories, plus spin and win with every purchase." (voice message)');
  const lease = results.find((r) => r.sheet.startsWith('lease payments'))!;
  assert.match(lease.ribit, /^"You may qualify for additional loyalty savings of up to \$10,000, lease payments starting from \$499 per month.*" \(voice message; also in SMS\)$/);
});

test('Ribit-first: SMS, follow-up times and email that the sheet never planned', async () => {
  const { checkSmsSequence, checkFollowUpSchedule, checkEmail } = await import('../src/content-check.js');
  const ribit = messages({
    sms: 'Hi, it is Sam from Example Motors.',
    followUps: [{ day: 3, type: 'SMS', content: 'Just checking in.' }],
    followSchedule: { Monday: '10:00 AM - 6:00 PM' },
    email: 'Hi, our event is on now.'
  });
  const empty = tab([]);
  const sms = checkSmsSequence(empty, ribit);
  assert.deepEqual(sms.map((r) => [r.field, r.notInSheet]), [['SMS messages', true]]);
  assert.match(sms[0].note, /day 1, 3/);
  assert.deepEqual(checkFollowUpSchedule(empty, ribit).map((r) => [r.field, r.notInSheet]), [['Follow-up times', true]]);
  assert.deepEqual(checkEmail(empty, ribit).map((r) => [r.field, r.notInSheet]), [['Email body', true]]);
});

test('email subject and body: branding, event name and offers from the scripting details', async () => {
  const { checkEmail, checkBranding, scriptingHeader } = await import('../src/content-check.js');
  const sheet = tab([
    ['F', 40, 'SCRIPTING DETAILS:'], ['F', 42, 'EXAMPLE NORTH'], ['F', 43, 'Holiday Sales Event'],
    ['F', 45, 'Savings up to $50,000'], ['F', 46, '$1,000 trade-in enhancement credit'], ['F', 47, '20% off genuine parts and accessories']
  ], { right: new Map([['dealer name', 'EXM North']]) });
  assert.deepEqual(scriptingHeader(sheet), { brand: 'EXAMPLE NORTH', event: 'Holiday Sales Event' });
  const ribit = messages({
    voice: 'Hi, it is Sam on behalf of Example Motors North. Our Holiday Sales Event has savings of up to $50,000.',
    sms: 'Hi, it is Sam from EXM North about our Holiday Sales Event.',
    subject: 'A Holiday Note from EXM North',
    email: 'Our Holiday Sales Event runs now. Savings of up to $50,000 and a $1,000 trade-in enhancement credit. EXM North'
  });
  const [subject, body] = checkEmail(sheet, ribit);
  assert.equal(subject.field, 'Email subject');
  assert.equal(subject.ok, false);
  assert.match(subject.note, /says "EXM North" instead of the brand "EXAMPLE NORTH"/);
  assert.match(subject.note, /event "Holiday Sales Event"/);
  assert.equal(body.field, 'Email body');
  assert.equal(body.ok, false);
  assert.match(body.note, /says "EXM North" instead of the brand "EXAMPLE NORTH"/);
  assert.match(body.note, /leaves out: 20% off genuine parts and accessories/);
  assert.doesNotMatch(body.note, /event/, 'the event name is in the email');
  const [branding] = checkBranding(sheet, ribit);
  assert.equal(branding.ok, false);
  assert.match(branding.ribit, /not used in: SMS, email, email subject/);
  assert.match(branding.note, /they say "EXM North" instead/);
});

test('Ribit-first setup fields: Ribit-only values, a blank drop schedule, and email-only alerts', async () => {
  const { compareTab } = await import('../src/buildsheet-check.js');
  const config = { numberTolerance: 0.005, decimalSeparator: '.', dateOrder: { sheet: 'MDY', ribit: 'MDY' } } as any;
  const sheet = tab([], {
    right: new Map([['dealer name', 'EXM North'], ['campaign type', 'Sales'], ['sales user email', '(dealership@example.com)']]),
    lists: new Map([['sms notifications', ['17785550100', '16045550101']]])
  });
  const details = {
    title: 'Example Event, EXM North, Dec 1, Sam',
    fields: new Map([
      ['Campaign Details > Campaign Type', 'Sales'],
      ['Campaign Details > Outreach Method', 'RVM,Email'],
      ['Staff User Details > Email Address', 'sales@example.com'],
      ['Scheduler Details > Monday (30)', '9:30 AM - 2:30 PM'],
      ['Scheduler Details > Interval', '10 Minutes']
    ]),
    messages: messages({})
  };
  const rows = compareTab(config, sheet, details as any, 'Example Event');
  const row = (field: string) => rows.find((r) => r[1] === field);
  assert.equal(row('Campaign Type')![4], 'OK');
  assert.deepEqual(row('Sales User Email')!.slice(2, 5), ['', 'sales@example.com', 'NOT CONFIRMED'], 'set in Ribit, blank (template hint) in the sheet');
  assert.equal(row('Appointment Alerts – SMS')![4], 'WRONG', 'email-only in Ribit while the sheet lists SMS numbers');
  assert.match(row('Appointment Alerts – SMS')![5], /no SMS alert numbers.*RVM,Email/);
  assert.equal(rows.filter((r) => r[1].startsWith('RVM Drops')).length, 0, 'a blank drop schedule is one row');
  assert.deepEqual(row('RVM Drop Schedule')!.slice(3, 5), ['Monday (30): 9:30 AM - 2:30 PM; Interval: 10 Minutes', 'NOT CONFIRMED']);
});

test('brand names must appear together, not as scattered words', async () => {
  const { checkBranding } = await import('../src/content-check.js');
  const sheet = tab([['F', 40, 'SCRIPTING DETAILS:'], ['F', 42, 'EXAMPLE NORTH'], ['F', 43, 'Holiday Sales Event']], { right: new Map([['dealer name', 'EXM North']]) });
  const together = messages({ voice: 'Hi, this is Sam on behalf of Example Motors North.' });
  assert.equal(checkBranding(sheet, together)[0].ok, true, 'two words in between are fine');
  const scattered = messages({ email: 'Happy holidays from EXM North! Offers on select Example models and more, see you in the North.' });
  assert.equal(checkBranding(sheet, scattered)[0].ok, false, 'the words appear, but not as the brand name');
  const noDealer = messages({ subject: 'Your exclusive invitation' });
  assert.equal(checkBranding(sheet, noDealer)[0].ok, true, 'a message that names no dealer is not a branding problem');
});

test('brand initials match the full name', async () => {
  const { checkBranding } = await import('../src/content-check.js');
  const sheet = tab([['F', 40, 'SCRIPTING DETAILS:'], ['F', 42, 'EMN NORTH']], { right: new Map([['dealer name', 'Example North']]) });
  assert.equal(checkBranding(sheet, messages({ voice: 'on behalf of Example Motors Network North today' }))[0].ok, true, 'EMN = Example Motors Network');
  assert.equal(checkBranding(sheet, messages({ voice: 'on behalf of Example North today' }))[0].ok, false, 'names the dealer another way');
});
