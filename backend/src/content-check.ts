// Message checks for build sheets: does what Ribit sends (voice message,
// SMS, email, subject, follow-ups) say what the build sheet planned?
//
// Wording always differs a little, so these compare facts, not sentences:
// dollar amounts, percentages, named promotions, SMS days and event dates.
//
//   1. Offers and taglines in the sheet must appear in Ribit's messages.
//   2. Figures in Ribit's messages must appear somewhere in the sheet.
//   3. The sheet's SMS days must match Ribit's first SMS and follow-ups.
//   4. Event dates in the sheet must be mentioned in Ribit's messages.
//   5. The sheet's voice (RVM) and email scripts must match Ribit's voice
//      message and email, and every figure in the sheet's scripts must be
//      in Ribit's messages.

import type { BuildSheetTab, SheetCell } from './buildsheet.js';
import type { RibitMessages } from './buildsheet-check.js';
import { normalizeText, parseTimeRange } from './compare.js';

export interface ContentResult {
  field: string;
  sheet: string;
  ribit: string;
  ok: boolean;
  note: string;
  /** Set in Ribit but not planned in the sheet (reported as NOT CONFIRMED). */
  notInSheet?: boolean;
}

const FOOTNOTE_MARKS = /[*†‡§¹²³]+/g;

function clean(text: string): string {
  return text.replace(FOOTNOTE_MARKS, ' ').replace(/\s+/g, ' ').trim();
}

/** Dollar amounts: "$50,000", "$1 500", "$44000", "$10K", "$1k". */
export function moneyIn(text: string): number[] {
  const values: number[] = [];
  for (const m of clean(text).matchAll(/\$\s?(\d{1,3}(?:[,\s]\d{3}(?!\d))+|\d+(?:\.\d+)?)\s*([kK])?(?![a-zA-Z])/g)) {
    const value = Number(m[1].replace(/[,\s]/g, '')) * (m[2] ? 1000 : 1);
    if (Number.isFinite(value)) values.push(value);
  }
  return values;
}

/** Percentages: "20%", "0.9%", ".9 percent", "0 %". */
export function percentsIn(text: string): number[] {
  return [...clean(text).matchAll(/(\d*\.\d+|\d+)\s?(?:%|percent\b)/gi)].map((m) => Number(m[1]));
}

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'from', 'with', 'off', 'our', 'your', 'you', 'all', 'any', 'are', 'can', 'get', 'has', 'have',
  'select', 'new', 'per', 'via', 'this', 'that', 'will', 'just', 'also', 'into', 'out', 'its', 'it’s', 'was', 'not'
]);

function keywords(text: string): string[] {
  const words = normalizeText(clean(text))
    .replace(/\{[^}]*\}/g, ' ')
    // Template notes such as "(Insert Image)"; other brackets ("( 2025 )") are content.
    .replace(/\((?:[^)]*\b(?:insert|image|link|attach)[^)]*)\)/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .split(' ')
    .filter((word) => word.length >= 3 && !STOP_WORDS.has(word))
    .map((word) => (word.length > 3 && word.endsWith('s') ? word.slice(0, -1) : word));
  return [...new Set(words)];
}

/** Share of `text`'s keywords that appear in `within` (0-1). */
function keywordCoverage(text: string, within: string): number {
  const wanted = keywords(text);
  if (!wanted.length) return 1;
  const have = new Set(keywords(within));
  return wanted.filter((word) => have.has(word)).length / wanted.length;
}

interface Source {
  name: string;
  text: string;
}

function ribitSources(messages: RibitMessages): Source[] {
  return [
    { name: 'voice message', text: messages.voice },
    { name: 'SMS', text: messages.sms },
    { name: 'email', text: messages.email },
    { name: 'email subject', text: messages.subject },
    ...messages.followUps.map((f) => ({ name: `follow-up day ${f.day}`, text: f.content }))
  ].filter((source) => source.text);
}

/** Sentences of a message; email bullet lists ("- Spin & Win ...") count as sentences. */
function sentencesOf(text: string): string[] {
  return text
    .split(/(?<=[.!?])\s+|\s+[-•]\s+(?=[A-Z0-9$])/)
    .map((sentence) => sentence.trim())
    .filter(Boolean);
}

/** The sentence of `text` that best shows a fact, shortened to a readable length. */
function snippet(text: string, score: (sentence: string) => number): string {
  let best = '';
  let bestScore = 0;
  for (const sentence of sentencesOf(text)) {
    const value = score(sentence);
    if (value > bestScore) {
      best = sentence;
      bestScore = value;
    }
  }
  if (!best) return '';
  return best.length > 240 ? `${best.slice(0, 237)}…` : best;
}

/** Ribit's own words for something found in its messages: the sentence, the message it came from, and where else it appears. */
function quoteFrom(found: Source[], score: (sentence: string) => number): string {
  for (const source of found) {
    const quote = snippet(source.text, score);
    if (!quote) continue;
    const others = found.filter((other) => other !== source).map((other) => other.name);
    return `"${quote}" (${source.name}${others.length ? `; also in ${others.join(', ')}` : ''})`;
  }
  return `mentioned in: ${found.map((source) => source.name).join(', ')}`;
}

/** Long cells full of conditions ("*Savings ... OAC ... DL #") are fine print, not offers. */
function isFinePrint(text: string): boolean {
  return text.length > 180 || /\b(OAC|conditions apply|see dealership|DL\s*#)/i.test(text);
}

/**
 * Offer and tagline lines of a tab: runs of consecutive cells in one column
 * with at least two dollar amounts or percentages (an offer list), and the
 * lines under a "Taglines:" cell. Fine print, names and stray dates are left out.
 */
export function offerLines(tab: BuildSheetTab): { text: string; kind: 'offer' | 'tagline'; aiSource?: string }[] {
  const ruled = ruleOfferLines(tab);
  if (!tab.ai) return ruled;
  // AI findings (unlabelled cells, email/mailer images) add offers and
  // taglines the rules did not find; the same offer is not listed twice.
  const facts = (text: string) => [...moneyIn(text), ...percentsIn(text).map((p) => `${p}%`)].sort().join(',');
  const known = new Set(ruled.map((line) => facts(line.text) || keywords(line.text).join(' ')));
  const extra: { text: string; kind: 'offer' | 'tagline'; aiSource?: string }[] = [];
  for (const [items, kind] of [[tab.ai.offers, 'offer'], [tab.ai.taglines, 'tagline']] as const) {
    for (const item of items) {
      const id = facts(item.value) || keywords(item.value).join(' ');
      if (!id || known.has(id)) continue;
      known.add(id);
      extra.push({ text: item.value, kind, aiSource: item.cell });
    }
  }
  return [...ruled, ...extra];
}

function ruleOfferLines(tab: BuildSheetTab): { text: string; kind: 'offer' | 'tagline'; aiSource?: string }[] {
  const byColumn = new Map<number, SheetCell[]>();
  for (const cell of tab.cells) byColumn.set(cell.column, [...(byColumn.get(cell.column) ?? []), cell]);
  const lines: { text: string; kind: 'offer' | 'tagline' }[] = [];

  for (const cells of byColumn.values()) {
    cells.sort((a, b) => a.row - b.row);
    const runs: SheetCell[][] = [];
    for (const cell of cells) {
      const last = runs[runs.length - 1];
      if (last && cell.row === last[last.length - 1].row + 1) last.push(cell);
      else runs.push([cell]);
    }
    for (const run of runs) {
      const taglineAt = run.findIndex((cell) => /^taglines?\s*:?\s*$/i.test(cell.text));
      if (taglineAt >= 0) {
        for (const cell of run.slice(taglineAt + 1)) lines.push({ text: cell.text, kind: 'tagline' });
        continue;
      }
      const usable = run.filter((cell) => !isFinePrint(cell.text) && !/^\d{4}-\d{2}-\d{2}/.test(cell.text));
      const withFacts = usable.filter((cell) => moneyIn(cell.text).length || percentsIn(cell.text).length);
      if (withFacts.length < 2) continue;
      for (const cell of usable) {
        const short = cell.text.split(/\s+/).length <= 2 && !/\d/.test(cell.text);
        if (!short) lines.push({ text: cell.text, kind: 'offer' });
      }
    }
  }
  return lines;
}

/** 1. Every offer and tagline in the sheet appears in Ribit's messages. */
export function checkOffers(tab: BuildSheetTab, messages: RibitMessages): ContentResult[] {
  const sources = ribitSources(messages);
  return offerLines(tab).map(({ text, kind, aiSource }) => {
    const money = moneyIn(text);
    const percents = percentsIn(text);
    const found = sources.filter((source) => {
      if (money.length || percents.length) {
        const m = moneyIn(source.text);
        const p = percentsIn(source.text);
        return money.every((v) => m.includes(v)) && percents.every((v) => p.includes(v));
      }
      // No figures: the line's words must (mostly) be there.
      return keywordCoverage(text, source.text) >= 0.5;
    });
    const label = clean(text);
    // How well a Ribit sentence shows this offer: its figures, else its words.
    const score = (sentence: string) => {
      if (money.length || percents.length) {
        const m = moneyIn(sentence);
        const p = percentsIn(sentence);
        return money.filter((v) => m.includes(v)).length + percents.filter((v) => p.includes(v)).length + keywordCoverage(text, sentence);
      }
      return keywordCoverage(text, sentence);
    };
    return {
      field: `${kind === 'tagline' ? 'Tagline' : 'Offer'}: ${label.length > 60 ? `${label.slice(0, 57)}…` : label}`,
      sheet: label,
      ribit: found.length ? quoteFrom(found, score) : '',
      ok: found.length > 0,
      note: [found.length ? '' : 'not mentioned in any Ribit message (voice, SMS, email, subject, follow-ups)', aiSource ? `found by AI in ${aiSource}` : ''].filter(Boolean).join('; ')
    };
  });
}

function formatMoney(value: number): string {
  return `$${value.toLocaleString('en-US')}`;
}

/** 2. Figures in Ribit's messages that the sheet never mentions. */
export function checkRibitFigures(tab: BuildSheetTab, messages: RibitMessages): ContentResult[] {
  const sheetText = [
    ...tab.cells.map((c) => c.text),
    ...tab.scripts.map((s) => s.text),
    ...tab.right.values(),
    ...tab.below.values()
  ].join('\n');
  const sheetMoney = new Set(moneyIn(sheetText));
  const sheetPercents = new Set(percentsIn(sheetText));
  const extra = new Map<string, { sources: Source[]; has: (sentence: string) => number }>();
  const add = (figure: string, source: Source, has: (sentence: string) => number) => {
    const entry = extra.get(figure) ?? { sources: [], has };
    if (!entry.sources.includes(source)) entry.sources.push(source);
    extra.set(figure, entry);
  };
  for (const source of ribitSources(messages)) {
    for (const value of moneyIn(source.text)) if (!sheetMoney.has(value)) add(formatMoney(value), source, (sentence) => Number(moneyIn(sentence).includes(value)));
    for (const value of percentsIn(source.text)) if (!sheetPercents.has(value)) add(`${value}%`, source, (sentence) => Number(percentsIn(sentence).includes(value)));
  }
  return [...extra].map(([figure, { sources: where, has }]) => ({
    field: `Figure only in Ribit: ${figure}`,
    sheet: '',
    ribit: quoteFrom(where, has),
    ok: false,
    note: 'Ribit\'s message mentions this figure, but the build sheet does not'
  }));
}

/** The sheet's SMS script split into days ("SMS – Day 3 Hi ..."). */
export function sheetSmsDays(tab: BuildSheetTab): { day: number; text: string }[] {
  const days: { day: number; text: string }[] = [];
  for (const script of tab.scripts.filter((s) => s.kind === 'sms')) {
    const parts = script.text.split(/SMS\s*[–—-]\s*Day\s*(\d+)\s*/i);
    for (let i = 1; i < parts.length; i += 2) {
      const day = Number(parts[i]);
      if (!days.some((d) => d.day === day)) days.push({ day, text: parts[i + 1].trim() });
    }
  }
  return days.sort((a, b) => a.day - b.day);
}

/** 3. The sheet's SMS days against Ribit's first SMS (day 1) and SMS follow-ups. */
export function checkSmsSequence(tab: BuildSheetTab, messages: RibitMessages): ContentResult[] {
  const planned = sheetSmsDays(tab);
  const sent = new Map<number, string>();
  if (messages.sms) sent.set(1, messages.sms);
  for (const f of messages.followUps) if (f.type === 'SMS' && !sent.has(f.day)) sent.set(f.day, f.content);
  if (!planned.length) {
    // Ribit is the source of truth: SMS it sends that the sheet never planned.
    if (!sent.size) return [];
    const days = [...sent.keys()].sort((a, b) => a - b);
    return [{
      field: 'SMS messages',
      sheet: '',
      ribit: days.map((day) => `Day ${day}: ${sent.get(day)}`).join(' | '),
      ok: false,
      notInSheet: true,
      note: `Ribit sends SMS on day ${days.join(', ')}; the build sheet has no SMS script`
    }];
  }

  const results: ContentResult[] = [];
  for (const { day, text } of planned) {
    const actual = sent.get(day);
    if (actual === undefined) {
      results.push({ field: `SMS Day ${day}`, sheet: text, ribit: '', ok: false, note: `the sheet has a Day ${day} SMS; Ribit has no SMS on day ${day}` });
      continue;
    }
    // Same message if most of the sheet's words are in Ribit's.
    const coverage = keywordCoverage(text, actual);
    results.push({
      field: `SMS Day ${day}`,
      sheet: text,
      ribit: actual,
      ok: coverage >= 0.6,
      note: coverage >= 0.6 ? '' : `worded differently (${Math.round(coverage * 100)}% of the sheet's words are in Ribit's message)`
    });
  }
  for (const [day, text] of sent) {
    if (!planned.some((p) => p.day === day)) {
      results.push({ field: `SMS Day ${day}`, sheet: '', ribit: text, ok: false, note: `Ribit sends an SMS on day ${day}; the sheet has none for that day` });
    }
  }
  return results.sort((a, b) => Number(a.field.replace(/\D/g, '')) - Number(b.field.replace(/\D/g, '')));
}

const MONTH = '(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\\.?';
const DAY = '(\\d{1,2})(?:st|nd|rd|th)?(?!\\d)';
const MONTH_NAMES = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** Dates like "October 22–25, 2026", "Dec 21 to 31", "NOW UNTIL NOV 30". */
export function eventDatesIn(text: string): { label: string; month: number; days: number[] }[] {
  const pattern = new RegExp(`\\b${MONTH}\\s+${DAY}(?:\\s*(?:[-–—]|to|through|thru|until)\\s*(?:${MONTH}\\s+)?${DAY})?`, 'gi');
  return [...clean(text).matchAll(pattern)].map((m) => ({
    label: m[0].trim(),
    month: MONTH_NAMES.indexOf(m[1].toLowerCase().slice(0, 3)),
    days: [Number(m[2]), ...(m[4] ? [Number(m[4])] : [])]
  }));
}

/** True when `text` names the month with each day shortly after it ("December 21st through the 31st"). */
function mentionsDate(text: string, month: number, days: number[]): boolean {
  const lower = normalizeText(text);
  const monthPattern = new RegExp(`\\b${MONTH_NAMES[month]}[a-z]*\\.?`, 'g');
  for (const m of lower.matchAll(monthPattern)) {
    const window = lower.slice(m.index!, m.index! + m[0].length + 45);
    if (days.every((day) => new RegExp(`\\b${day}(?:st|nd|rd|th)?\\b`).test(window))) return true;
  }
  return false;
}

/** 4. Event dates in the sheet (event date field, offers, fine print) are mentioned by Ribit. */
export function checkEventDates(tab: BuildSheetTab, messages: RibitMessages): ContentResult[] {
  const texts = [
    tab.right.get('event date') ?? '',
    // F7-style "Added Nov 21 2025" cells record when something was set up, not the event.
    ...tab.cells.filter((c) => !/^added\b/i.test(c.text)).map((c) => c.text)
  ];
  const seen = new Set<string>();
  const ribitText = ribitSources(messages).map((s) => s.text).join('\n');
  const results: ContentResult[] = [];
  const sourceOf = new Map<string, string>();
  const ruled = new Set(texts.flatMap(eventDatesIn).map((date) => `${date.month}:${date.days.join('-')}`));
  for (const found of tab.ai?.eventDates ?? []) {
    for (const date of eventDatesIn(found.value)) {
      const key = `${date.month}:${date.days.join('-')}`;
      if (!ruled.has(key)) sourceOf.set(key, found.cell);
    }
    texts.push(found.value);
  }
  for (const date of texts.flatMap(eventDatesIn)) {
    const key = `${date.month}:${date.days.join('-')}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const ok = mentionsDate(ribitText, date.month, date.days);
    const sources = ribitSources(messages).filter((source) => mentionsDate(source.text, date.month, date.days));
    results.push({
      field: `Event date: ${date.label}`,
      sheet: date.label,
      ribit: ok ? quoteFrom(sources, (sentence) => Number(mentionsDate(sentence, date.month, date.days))) : '',
      ok,
      note: [ok ? '' : 'the sheet gives this date; no Ribit message mentions it', sourceOf.has(key) ? `found by AI in ${sourceOf.get(key)}` : ''].filter(Boolean).join('; ')
    });
  }
  return results;
}

/** A script without its heading ("RVM – Day 1 (Refreshed) Oh hi ..." -> "Oh hi ..."). */
function scriptBody(text: string): string {
  return text.replace(/^(?:RVM|EMAIL|E-MAIL)\b\s*(?:[–—-]\s*)?(?:Day\s*\d+\s*)?(?:\([^)]*\)\s*)?/i, '').trim();
}

/** 5. The sheet's voice (RVM) and email scripts against Ribit's voice message and email. */
export function checkScripts(tab: BuildSheetTab, messages: RibitMessages): ContentResult[] {
  const results: ContentResult[] = [];
  for (const [kind, label, actual] of [['rvm', 'Voice message (RVM)', messages.voice], ['email', 'Email', messages.email]] as const) {
    const script = tab.scripts.find((s) => s.kind === kind);
    if (!script) {
      // The email is checked by checkEmail; a voice message the sheet never planned is reported here.
      if (kind === 'rvm' && actual) results.push({ field: label, sheet: '', ribit: actual, ok: false, notInSheet: true, note: 'Ribit has a voice message; the build sheet has no RVM script' });
      continue;
    }
    const planned = scriptBody(script.text);
    if (!actual) {
      results.push({ field: label, sheet: planned, ribit: '', ok: false, note: `the sheet has a ${label.toLowerCase()} script; Ribit has none` });
      continue;
    }
    const coverage = keywordCoverage(planned, actual);
    results.push({
      field: label,
      sheet: planned,
      ribit: actual,
      ok: coverage >= 0.6,
      note: [coverage >= 0.6 ? '' : `worded differently (${Math.round(coverage * 100)}% of the sheet's words are in Ribit's ${label.toLowerCase()})`, script.aiCell ? `script found by AI in ${script.aiCell}` : ''].filter(Boolean).join('; ')
    });
  }
  return results;
}

/** 5. Figures in the sheet's scripts (RVM, SMS, email) that no Ribit message contains. */
export function checkSheetScriptFigures(tab: BuildSheetTab, messages: RibitMessages): ContentResult[] {
  const sources = ribitSources(messages);
  const ribitMoney = new Set(sources.flatMap((source) => moneyIn(source.text)));
  const ribitPercents = new Set(sources.flatMap((source) => percentsIn(source.text)));
  const missing = new Map<string, Set<string>>();
  const name = { rvm: 'voice script', sms: 'SMS script', email: 'email script' };
  for (const script of tab.scripts) {
    for (const value of moneyIn(script.text)) if (!ribitMoney.has(value)) missing.set(formatMoney(value), (missing.get(formatMoney(value)) ?? new Set()).add(name[script.kind]));
    for (const value of percentsIn(script.text)) if (!ribitPercents.has(value)) missing.set(`${value}%`, (missing.get(`${value}%`) ?? new Set()).add(name[script.kind]));
  }
  return [...missing].map(([figure, where]) => ({
    field: `Figure only in sheet: ${figure}`,
    sheet: `${figure} in the sheet's ${[...where].join(', ')}`,
    ribit: '',
    ok: false,
    note: 'the build sheet\'s script mentions this figure; no Ribit message does'
  }));
}

const WEEK = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

/** 6. The sheet's follow-up schedule ("DROP STRATEGY - FOLLOW UP") against Ribit's follow-up send times. */
export function checkFollowUpSchedule(tab: BuildSheetTab, messages: RibitMessages): ContentResult[] {
  let planned = tab.sections.get('drop strategy - follow up');
  let blank = !planned || WEEK.every((day) => { const v = (planned!.get(day.toLowerCase()) ?? '').trim(); return !v || isPlaceholderText(v); });
  const aiSchedule = tab.ai?.followUpSchedule ?? {};
  if (blank && Object.keys(aiSchedule).length) {
    planned = new Map(Object.entries(aiSchedule).map(([day, found]) => [day.toLowerCase(), found.value]));
    blank = false;
  }
  if (blank) {
    const days = Object.entries(messages.followSchedule);
    return days.length ? [{
      field: 'Follow-up times',
      sheet: '',
      ribit: days.map(([day, times]) => `${day}: ${times}`).join('; '),
      ok: false,
      notInSheet: true,
      note: 'Ribit sends follow-ups at these times; the build sheet has no follow-up schedule'
    }] : [];
  }
  const results: ContentResult[] = [];
  for (const day of WEEK) {
    const sheetValue = (planned!.get(day.toLowerCase()) ?? '').trim();
    if (!sheetValue || isPlaceholderText(sheetValue)) {
      if (messages.followSchedule[day]) results.push({ field: `Follow-up times ${day}`, sheet: '', ribit: messages.followSchedule[day], ok: false, notInSheet: true, note: `Ribit sends follow-ups on ${day}; the build sheet leaves ${day} blank` });
      continue;
    }
    const ribitValue = messages.followSchedule[day];
    if (!ribitValue) {
      results.push({ field: `Follow-up times ${day}`, sheet: sheetValue, ribit: '', ok: false, note: `the sheet schedules follow-ups on ${day}; Ribit sends none that day` });
      continue;
    }
    const a = parseTimeRange(sheetValue);
    const b = parseTimeRange(ribitValue);
    const ok = Boolean(a && b && a[0] === b[0] && a[1] === b[1]);
    const ai = aiSchedule[day] && !tab.sections.get('drop strategy - follow up')?.get(day.toLowerCase()) ? `found by AI in ${aiSchedule[day].cell}` : '';
    results.push({ field: `Follow-up times ${day}`, sheet: sheetValue, ribit: ribitValue, ok, note: [ok ? '' : 'different times', ai].filter(Boolean).join('; ') });
  }
  return results;
}

function isPlaceholderText(value: string): boolean {
  return /^\(.*\)$/.test(value) || /^>\s*\(/.test(value);
}

/** 7. How the caller introduces themselves ("Sales User Title") should be in Ribit's voice message. */
export function checkSalesTitle(tab: BuildSheetTab, messages: RibitMessages): ContentResult[] {
  const title = (tab.right.get('sales user title') ?? '').trim();
  if (!title || isPlaceholderText(title) || !messages.voice) return [];
  const coverage = keywordCoverage(title, messages.voice);
  const ok = coverage >= 0.5;
  return [{
    field: 'Sales User Title (in voice message)',
    sheet: title,
    ribit: messages.voice,
    ok,
    note: ok ? '' : 'the voice message does not introduce the caller this way'
  }];
}

/**
 * The brand and event name the messages should use, from the sheet's
 * "SCRIPTING DETAILS:" block (e.g. "EXAMPLE NORTH", "Holiday Sales Event").
 */
export function scriptingHeader(tab: BuildSheetTab): { brand?: string; event?: string; aiSource?: string } {
  const ruled = ruleScriptingHeader(tab);
  const brand = ruled.brand ?? tab.ai?.brand?.value;
  const event = ruled.event ?? tab.ai?.eventName?.value;
  const sources = [!ruled.brand && tab.ai?.brand ? `brand found by AI in ${tab.ai.brand.cell}` : '', !ruled.event && tab.ai?.eventName ? `event name found by AI in ${tab.ai.eventName.cell}` : ''].filter(Boolean);
  return { brand, event, ...(sources.length ? { aiSource: sources.join('; ') } : {}) };
}

function ruleScriptingHeader(tab: BuildSheetTab): { brand?: string; event?: string } {
  const heading = tab.cells.find((cell) => /^scripting details\s*:?\s*$/i.test(cell.text));
  if (!heading) return {};
  const lines = tab.cells
    .filter((cell) => cell.column === heading.column && cell.row > heading.row && cell.row <= heading.row + 4)
    .sort((a, b) => a.row - b.row)
    .map((cell) => cell.text)
    .filter((text) => !moneyIn(text).length && !percentsIn(text).length && !/^taglines?:?$/i.test(text));
  return { brand: lines[0], event: lines[1] };
}

/**
 * True when `text` uses the name: its words in order, at most 3 other words
 * apart ("EXAMPLE NORTH" is in "Example Motors North", but not in
 * "Example models ... EXM North").
 */
function mentionsName(text: string, name: string): boolean {
  const wanted = keywords(name);
  if (!wanted.length) return true;
  // Short all-capital words are initials: "EMN" matches "Example Motors Network".
  const initials = new Set(name.split(/[^A-Za-z]+/).filter((w) => /^[A-Z]{2,4}$/.test(w)).map((w) => w.toLowerCase()));
  const filler = new Set(['and', 'of', 'the']);
  const words = normalizeText(clean(text)).replace(/[^a-z0-9]+/g, ' ').split(' ').filter((w) => w && !filler.has(w))
    .map((word) => (word.length > 3 && word.endsWith('s') ? word.slice(0, -1) : word));
  /** Index of the last word matching `word` (or its spelled-out initials) starting at `at`, or -1. */
  const matchAt = (word: string, at: number): number => {
    if (words[at] === word) return at;
    if (initials.has(word) && at + word.length <= words.length && words.slice(at, at + word.length).map((w) => w[0]).join('') === word) {
      return at + word.length - 1;
    }
    return -1;
  };
  for (let start = 0; start < words.length; start += 1) {
    let at = matchAt(wanted[0], start);
    for (const word of wanted.slice(1)) {
      if (at < 0) break;
      let next = -1;
      // The next name word may come up to 3 words later.
      for (let i = at + 1; i <= at + 4 && i < words.length && next < 0; i += 1) next = matchAt(word, i);
      at = next;
    }
    if (at >= 0) return true;
  }
  return false;
}

/**
 * The other name a message uses for the dealer instead of the brand
 * (e.g. "EXM North" when the brand is "EXAMPLE NORTH"), or '' when it
 * uses the brand or names no dealer at all.
 */
function otherNameFor(tab: BuildSheetTab, text: string, brand?: string): string {
  if (!brand || mentionsName(text, brand)) return '';
  const dealer = tab.right.get('dealer name') ?? '';
  return dealer && mentionsName(text, dealer) ? dealer : '';
}

/** 8. Ribit's email subject and body against the sheet's branding, event name and offers. */
export function checkEmail(tab: BuildSheetTab, messages: RibitMessages): ContentResult[] {
  const results: ContentResult[] = [];
  const { brand, event, aiSource } = scriptingHeader(tab);
  const offers = offerLines(tab).filter((line) => line.kind === 'offer');
  const hasEmailScript = tab.scripts.some((s) => s.kind === 'email');
  const withSource = (note: string) => [note, aiSource].filter(Boolean).join('; ');

  if (messages.subject && (brand || event)) {
    const problems: string[] = [];
    const other = otherNameFor(tab, messages.subject, brand);
    if (other) problems.push(`says "${other}" instead of the brand "${brand}"`);
    if (event && keywordCoverage(event, messages.subject) < 0.6) problems.push(`does not mention the event "${event}"`);
    results.push({
      field: 'Email subject',
      sheet: [brand && `brand: ${brand}`, event && `event: ${event}`].filter(Boolean).join(' · '),
      ribit: messages.subject,
      ok: !problems.length,
      note: withSource(problems.length ? `Ribit's subject ${problems.join(' and ')}` : '')
    });
  }

  const design = tab.ai?.email;
  if (!messages.email && design && !hasEmailScript) {
    results.push({ field: 'Email body', sheet: design.value, ribit: '', ok: false, note: `the sheet has an email design; Ribit sends no email; email design read by AI from ${design.cell}` });
  }
  if (messages.email) {
    if (!brand && !event && !offers.length && !hasEmailScript && !design) {
      results.push({ field: 'Email body', sheet: '', ribit: messages.email, ok: false, notInSheet: true, note: 'Ribit sends an email; the build sheet has no email script, branding or offers to check it against' });
    } else if (brand || event || offers.length) {
      const problems: string[] = [];
      const other = otherNameFor(tab, messages.email, brand);
      if (other) problems.push(`says "${other}" instead of the brand "${brand}"`);
      if (event && keywordCoverage(event, messages.email) < 0.6) problems.push(`does not mention the event "${event}"`);
      const missingOffers = offers.filter(({ text }) => {
        const money = moneyIn(text);
        const percents = percentsIn(text);
        if (money.length || percents.length) {
          const m = moneyIn(messages.email);
          const p = percentsIn(messages.email);
          return !(money.every((v) => m.includes(v)) && percents.every((v) => p.includes(v)));
        }
        return keywordCoverage(text, messages.email) < 0.5;
      });
      if (missingOffers.length) problems.push(`leaves out: ${missingOffers.map((o) => clean(o.text)).join('; ')}`);
      const checked = [brand && `brand: ${brand}`, event && `event: ${event}`, offers.length && `${offers.length} offers`].filter(Boolean).join(' · ');
      // Show the email itself when the sheet has its design (read from the image).
      const sheetValue = design ? design.value : checked;
      const designNote = design ? `email design read by AI from ${design.cell}; compared by ${checked || 'content'}` : '';
      results.push({ field: 'Email body', sheet: sheetValue, ribit: messages.email, ok: !problems.length, note: [withSource(problems.length ? `Ribit's email ${problems.join('; ')}` : ''), designNote].filter(Boolean).join('; ') });
    }
  }
  return results;
}

/** 9. Every Ribit message should use the brand name from the sheet's scripting details. */
export function checkBranding(tab: BuildSheetTab, messages: RibitMessages): ContentResult[] {
  const { brand, aiSource } = scriptingHeader(tab);
  if (!brand) return [];
  const sources = ribitSources(messages).filter((source) => !source.name.startsWith('follow-up'));
  if (!sources.length) return [];
  // A message that names no dealer at all is fine; one that names it another way is not.
  const without = sources.filter((source) => otherNameFor(tab, source.text, brand));
  const dealer = tab.right.get('dealer name') ?? '';
  const instead = without.length && dealer ? ` (they say "${dealer}" instead)` : '';
  return [{
    field: `Branding: ${brand}`,
    sheet: brand,
    ribit: without.length ? `not used in: ${without.map((s) => s.name).join(', ')}` : `used in: ${sources.map((s) => s.name).join(', ')}`,
    ok: without.length === 0,
    note: [without.length ? `the sheet's brand name is not used in Ribit's ${without.map((s) => s.name).join(', ')}${instead}` : '', aiSource].filter(Boolean).join('; ')
  }];
}

/** All message checks for a tab that has offers, taglines, scripts or event dates. */
export function checkMessages(tab: BuildSheetTab, messages: RibitMessages): ContentResult[] {
  const offers = checkOffers(tab, messages);
  const hasPlannedContent = offers.length > 0 || tab.scripts.length > 0;
  return [
    ...offers,
    // Figures are only compared when the sheet planned the messages at all.
    ...(hasPlannedContent ? checkRibitFigures(tab, messages) : []),
    ...checkSmsSequence(tab, messages),
    ...checkScripts(tab, messages),
    ...checkSheetScriptFigures(tab, messages),
    ...checkEventDates(tab, messages),
    ...checkFollowUpSchedule(tab, messages),
    ...checkSalesTitle(tab, messages),
    ...checkEmail(tab, messages),
    ...checkBranding(tab, messages)
  ];
}
