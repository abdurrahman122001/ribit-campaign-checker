// Value comparison with plain rules, no AI. Each field type has a normaliser;
// two values match when they normalise to the same thing.

export type FieldType = 'text' | 'number' | 'date' | 'boolean' | 'phone' | 'emails' | 'phones' | 'address' | 'timezone' | 'timerange' | 'dealer';
/** Order of day, month and year in numeric dates such as 03/04/2026. */
export type DateOrder = 'DMY' | 'MDY' | 'YMD';

export interface CompareOptions {
  type: FieldType;
  /** Numbers: largest difference still treated as equal. */
  tolerance?: number;
  /** Numbers: "." for 1,234.56 or "," for 1.234,56. */
  decimalSeparator?: '.' | ',';
  sheetDateOrder?: DateOrder;
  ribitDateOrder?: DateOrder;
}

export interface CompareResult {
  match: boolean;
  /** Set when a value could not be read as the field's type. */
  problem?: string;
}

/** Trims, collapses inner whitespace and lowercases. */
export function normalizeText(value: string): string {
  return value
    .normalize('NFKC')
    .replace(/[  -​ ]/g, ' ')
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[–—]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

const SUFFIXES: Record<string, number> = { k: 1e3, m: 1e6, b: 1e9 };

/**
 * Reads "$1,234.50", "1 234,5 €", "12.5%", "(300)", "1.2K" and "USD 40" as
 * numbers. A percentage stays in percent units: "12.5%" is 12.5. Returns null
 * when the text is not a number.
 */
export function parseNumber(value: string, decimalSeparator: '.' | ',' = '.'): number | null {
  let text = normalizeText(value);
  if (!text) return null;
  let negative = false;
  if (/^\(.*\)$/.test(text)) {
    negative = true;
    text = text.slice(1, -1);
  }
  // Currency codes and symbols, percent signs and spaces carry no amount.
  text = text.replace(/\b(usd|eur|gbp|pkr|inr|aed|sar|cad|aud)\b/g, '').replace(/[$€£¥₹₨%\s]/g, '');
  const suffix = text.match(/([kmb])$/);
  let scale = 1;
  if (suffix) {
    scale = SUFFIXES[suffix[1]];
    text = text.slice(0, -1);
  }
  if (text.startsWith('-')) {
    negative = !negative;
    text = text.slice(1);
  }
  const thousands = decimalSeparator === '.' ? ',' : '.';
  if (!new RegExp(`^\\d{1,3}(\\${thousands}\\d{3})*(\\${decimalSeparator}\\d+)?$|^\\d+(\\${decimalSeparator}\\d+)?$|^\\${decimalSeparator}\\d+$`).test(text)) {
    return null;
  }
  const plain = text.split(thousands).join('').replace(decimalSeparator, '.');
  const number = Number(plain) * scale;
  if (!Number.isFinite(number)) return null;
  return negative ? -number : number;
}

const MONTHS: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12
};

function monthNumber(name: string): number | undefined {
  return MONTHS[name.slice(0, 4)] ?? MONTHS[name.slice(0, 3)];
}

function fullYear(year: number): number {
  return year < 100 ? 2000 + year : year;
}

function isoDate(year: number, month: number, day: number): string | null {
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/**
 * Reads a date as YYYY-MM-DD. Accepts ISO dates (with or without a time),
 * numeric dates in the given order ("03/04/2026"), and dates with month names
 * ("Mar 4, 2026", "4 March 2026", "Wednesday, March 4 2026"). Any time of day
 * is ignored. Returns null when the text is not a date.
 */
export function parseDate(value: string, order: DateOrder = 'MDY'): string | null {
  const text = normalizeText(value).replace(/,/g, ' ').replace(/\s+/g, ' ');
  if (!text) return null;

  const iso = text.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[t ].*)?$/);
  if (iso) return isoDate(Number(iso[1]), Number(iso[2]), Number(iso[3]));

  const numeric = text.match(/^(\d{1,4})[/.\-](\d{1,2})[/.\-](\d{1,4})(?:\s.*)?$/);
  if (numeric) {
    const [a, b, c] = numeric.slice(1, 4).map(Number);
    if (numeric[1].length === 4) return isoDate(a, b, c);
    let resolved: DateOrder = order === 'YMD' ? 'MDY' : order;
    // A first part over 12 can only be a day, a second over 12 only a day too.
    if (a > 12 && b <= 12) resolved = 'DMY';
    if (b > 12 && a <= 12) resolved = 'MDY';
    return resolved === 'DMY' ? isoDate(fullYear(c), b, a) : isoDate(fullYear(c), a, b);
  }

  const words = text.replace(/\b(mon|tue|wed|thu|fri|sat|sun)[a-z]*\b/g, '').replace(/(\d)(st|nd|rd|th)\b/g, '$1').trim().split(' ');
  const monthIndex = words.findIndex((word) => /^[a-z]{3,}$/.test(word) && monthNumber(word));
  if (monthIndex === -1) return null;
  const month = monthNumber(words[monthIndex])!;
  const numbers = words.filter((word) => /^\d+$/.test(word)).map(Number);
  if (numbers.length < 2) return null;
  const yearIndex = numbers.findIndex((n) => n > 31);
  const year = yearIndex === -1 ? numbers[1] : numbers[yearIndex];
  const day = yearIndex === -1 ? numbers[0] : numbers.find((_, i) => i !== yearIndex)!;
  return isoDate(fullYear(year), month, day);
}

const TRUE_WORDS = new Set(['true', 'yes', 'y', 'on', '1', 'checked', 'enabled', 'active']);
const FALSE_WORDS = new Set(['false', 'no', 'n', 'off', '0', 'unchecked', 'disabled', 'inactive']);

export function parseBoolean(value: string): boolean | null {
  const text = normalizeText(value);
  if (TRUE_WORDS.has(text)) return true;
  if (FALSE_WORDS.has(text)) return false;
  return null;
}

/**
 * A North American phone number as its 10 digits: "+1 (778) 654-4626",
 * "17786544626" and "778-654-4626" are all "7786544626". Null when the text
 * has fewer than 7 digits.
 */
export function normalizePhone(value: string): string | null {
  const digits = value.replace(/\D/g, '');
  if (digits.length < 7) return null;
  return digits.length === 11 && digits.startsWith('1') ? digits.slice(1) : digits;
}

function splitList(value: string): string[] {
  return value.split(/[,;\n]+/).map((part) => part.trim()).filter(Boolean);
}

/** Compares two lists ignoring order; reports what is missing or extra. */
function compareLists(sheet: string[], ribit: string[], label: string): CompareResult {
  const a = new Set(sheet);
  const b = new Set(ribit);
  const missing = [...a].filter((item) => !b.has(item));
  const extra = [...b].filter((item) => !a.has(item));
  if (!missing.length && !extra.length) return { match: true };
  const parts = [];
  if (missing.length) parts.push(`not in Ribit: ${missing.join(', ')}`);
  if (extra.length) parts.push(`only in Ribit: ${extra.join(', ')}`);
  return { match: false, problem: parts.join('; ') || `${label} differ` };
}

// Standard and daylight names of the same zone count as the same zone.
const ZONE_GROUPS = [['pst', 'pdt', 'pt', 'pacific'], ['mst', 'mdt', 'mt', 'mountain'], ['cst', 'cdt', 'ct', 'central'], ['est', 'edt', 'et', 'eastern'], ['ast', 'adt', 'atlantic'], ['nst', 'ndt', 'newfoundland']];

function zoneGroup(token: string): number {
  return ZONE_GROUPS.findIndex((group) => group.includes(token));
}

/**
 * A time range as minutes after midnight: "10:30 - 4:30 pm", "10 - 6 pm",
 * "12 pm - 4 pm" and "10:30 AM - 4:30 PM". A start without am/pm takes the
 * end's, unless that would put it after the end (then it is am).
 */
export function parseTimeRange(value: string): [number, number] | null {
  const parts = normalizeText(value).split(/\s*(?:-|–|—|\bto\b)\s*/);
  if (parts.length !== 2) return null;
  const read = (text: string) => {
    const match = text.trim().match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)?$/);
    if (!match) return null;
    const hour = Number(match[1]);
    const minute = Number(match[2] ?? 0);
    if (hour > 23 || minute > 59) return null;
    return { hour, minute, suffix: match[3]?.[0] as 'a' | 'p' | undefined };
  };
  const start = read(parts[0]);
  const end = read(parts[1]);
  if (!start || !end) return null;
  const minutes = (t: { hour: number; minute: number }, suffix?: 'a' | 'p') => {
    let hour = t.hour % 12;
    if (suffix === 'p') hour += 12;
    if (!suffix && t.hour > 12) hour = t.hour; // 24-hour clock
    return hour * 60 + t.minute;
  };
  const endSuffix = end.suffix ?? (end.hour < 12 && start.suffix !== 'p' && end.hour <= start.hour ? 'p' : end.suffix);
  const endMinutes = minutes(end, endSuffix);
  let startMinutes = minutes(start, start.suffix ?? endSuffix);
  if (!start.suffix && startMinutes >= endMinutes) startMinutes = minutes(start, 'a');
  return [startMinutes, endMinutes];
}

const NAME_FILLER = new Set(['and', 'of', 'the']);

function nameWords(text: string): string[] {
  return normalizeText(text).replace(/&/g, ' ').replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter((w) => w && !NAME_FILLER.has(w));
}

/** True when `short` is `long` with some words written as initials ("JLR Vancouver"). */
function abbreviates(short: string[], long: string[]): boolean {
  const walk = (i: number, j: number): boolean => {
    if (i === short.length) return j === long.length;
    const word = short[i];
    if (word === long[j] && walk(i + 1, j + 1)) return true;
    if (/^[a-z]{2,}$/.test(word) && j + word.length <= long.length) {
      const initials = long.slice(j, j + word.length).map((w) => w[0]).join('');
      if (initials === word && walk(i + 1, j + word.length)) return true;
    }
    return false;
  };
  return walk(0, 0);
}

/** Compares a sheet value with the value shown in Ribit. */
export function compareValues(sheetValue: string, ribitValue: string, options: CompareOptions): CompareResult {
  const sheetEmpty = normalizeText(sheetValue) === '';
  const ribitEmpty = normalizeText(ribitValue) === '';
  if (sheetEmpty || ribitEmpty) return { match: sheetEmpty && ribitEmpty };

  switch (options.type) {
    case 'number': {
      const separator = options.decimalSeparator ?? '.';
      const a = parseNumber(sheetValue, separator);
      const b = parseNumber(ribitValue, separator);
      if (a === null) return { match: false, problem: 'sheet value is not a number' };
      if (b === null) return { match: false, problem: 'Ribit value is not a number' };
      return { match: Math.abs(a - b) <= (options.tolerance ?? 0.005) };
    }
    case 'date': {
      const a = parseDate(sheetValue, options.sheetDateOrder);
      const b = parseDate(ribitValue, options.ribitDateOrder);
      if (a === null) return { match: false, problem: 'sheet value is not a date' };
      if (b === null) return { match: false, problem: 'Ribit value is not a date' };
      return { match: a === b };
    }
    case 'boolean': {
      const a = parseBoolean(sheetValue);
      const b = parseBoolean(ribitValue);
      if (a === null) return { match: false, problem: 'sheet value is not yes/no' };
      if (b === null) return { match: false, problem: 'Ribit value is not yes/no' };
      return { match: a === b };
    }
    case 'phone': {
      const a = normalizePhone(sheetValue);
      const b = normalizePhone(ribitValue);
      if (a === null) return { match: false, problem: 'sheet value is not a phone number' };
      if (b === null) return { match: false, problem: 'Ribit value is not a phone number' };
      return { match: a === b };
    }
    case 'phones': {
      const phones = (text: string) => splitList(text).map(normalizePhone).filter((p): p is string => p !== null);
      return compareLists(phones(sheetValue), phones(ribitValue), 'phone numbers');
    }
    case 'emails': {
      const emails = (text: string) => (text.match(/[^\s,;<>()]+@[^\s,;<>()]+\.[a-z]{2,}/gi) ?? []).map((e) => e.toLowerCase());
      return compareLists(emails(sheetValue), emails(ribitValue), 'emails');
    }
    case 'address': {
      // One may add the postal code or country: "1788 W 4th Ave, Vancouver,
      // BC" matches "1788 W 4th Ave, Vancouver, BC V6J 1M1".
      const clean = (text: string) => normalizeText(text).replace(/[^a-z0-9]+/g, ' ').trim();
      const a = clean(sheetValue);
      const b = clean(ribitValue);
      if (a === b) return { match: true };
      if (a.startsWith(b) || b.startsWith(a)) return { match: true, problem: 'one includes extra detail (postal code or country)' };
      return { match: false };
    }
    case 'timezone': {
      // Ribit shows "PDT (Dec 23, 2026 02:17 PM)"; the sheet "PST/PDT".
      const tokens = (text: string) => normalizeText(text.replace(/\(.*\)/, '')).split(/[^a-z]+/).filter(Boolean);
      const sheetGroups = new Set(tokens(sheetValue).map(zoneGroup).filter((g) => g >= 0));
      const ribitGroups = tokens(ribitValue).map(zoneGroup).filter((g) => g >= 0);
      if (!sheetGroups.size || !ribitGroups.length) return { match: normalizeText(sheetValue) === normalizeText(ribitValue) };
      return { match: ribitGroups.some((g) => sheetGroups.has(g)) };
    }
    case 'timerange': {
      const a = parseTimeRange(sheetValue);
      const b = parseTimeRange(ribitValue);
      if (a === null) return { match: false, problem: 'sheet value is not a time range' };
      if (b === null) return { match: false, problem: 'Ribit value is not a time range' };
      return { match: a[0] === b[0] && a[1] === b[1] };
    }
    case 'dealer': {
      // "JLR Vancouver" = "Jaguar & Land Rover of Vancouver".
      const a = nameWords(sheetValue);
      const b = nameWords(ribitValue);
      if (a.join(' ') === b.join(' ')) return { match: true };
      if (abbreviates(a, b) || abbreviates(b, a)) return { match: true, problem: 'one uses initials' };
      return { match: false };
    }
    default:
      return { match: normalizeText(sheetValue) === normalizeText(ribitValue) };
  }
}
