// Automatic matching of sheet columns to Ribit fields, used when no field
// mapping has been saved. Plain rules, no AI: a column matches a field when
// their names are the same after normalising, or contain the same words.

import { compareValues, normalizeText, parseBoolean, parseDate, parseNumber, type CompareOptions, type CompareResult, type FieldType } from './compare.js';

/** A field or label/value pair found on a campaign page. */
export interface PageItem {
  label: string;
  value: string;
  /** "Tab: Budget", "Step: Targeting (...)" or "Page". */
  section: string;
}

export interface ColumnMatch {
  item: PageItem;
  how: 'same name' | 'same words' | 'similar name';
  /** Other page items that matched equally well. */
  alternatives: number;
}

// Words that do not tell fields apart. "Campaign" is on everything in a
// campaign tool: "Campaign Budget" in the sheet is "Budget" in Ribit.
const STOP_WORDS = new Set(['the', 'a', 'an', 'of', 'for', 'to', 'in', 'on', 'campaign', 'campaigns', 'ad', 'ads']);

function words(text: string): string[] {
  return normalizeText(text)
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(' ')
    .filter(Boolean)
    // Plural and singular count as the same word.
    .map((word) => (word.length > 3 && word.endsWith('s') && !word.endsWith('ss') ? word.slice(0, -1) : word));
}

function key(text: string): string {
  return words(text).join(' ');
}

function contentWords(text: string): Set<string> {
  const all = words(text);
  const content = all.filter((word) => !STOP_WORDS.has(word));
  return new Set(content.length ? content : all);
}

function sameSet(a: Set<string>, b: Set<string>): boolean {
  return a.size === b.size && [...a].every((word) => b.has(word));
}

function isSubset(small: Set<string>, large: Set<string>): boolean {
  return small.size > 0 && small.size < large.size && [...small].every((word) => large.has(word));
}

/**
 * The page item that best matches a sheet column, or null. Tried in order:
 * the same name ("Start date" = "Start Date:"), the same words in any order
 * ("Budget (Daily)" = "Daily budget"), then one name inside the other
 * ("Budget" ~ "Daily budget"), which is only used when exactly one field fits.
 */
export function matchColumn(column: string, items: PageItem[]): ColumnMatch | null {
  const labelled = items.filter((item) => key(item.label));
  const columnKey = key(column);
  const columnWords = contentWords(column);

  const exact = labelled.filter((item) => key(item.label) === columnKey);
  if (exact.length) return { item: exact[0], how: 'same name', alternatives: distinctLabels(exact) - 1 };

  const sameWords = labelled.filter((item) => sameSet(contentWords(item.label), columnWords));
  if (sameWords.length) return { item: sameWords[0], how: 'same words', alternatives: distinctLabels(sameWords) - 1 };

  // Long labels are sentences or help text, not field names.
  const similar = labelled.filter((item) => {
    const labelWords = contentWords(item.label);
    return labelWords.size <= 5 && (isSubset(columnWords, labelWords) || isSubset(labelWords, columnWords));
  });
  if (distinctLabels(similar) === 1) return { item: similar[0], how: 'similar name', alternatives: 0 };
  return null;
}

// Fields outside the tab panels stay visible on every tab, so the same field
// is read once per tab. The same label with the same value is one field.
function distinctLabels(items: PageItem[]): number {
  return new Set(items.map((item) => `${key(item.label)}|${normalizeText(item.value)}`)).size;
}

/** The comparison type suggested by a sheet value. */
export function inferType(sheetValue: string): FieldType {
  const value = sheetValue.trim();
  if (!value) return 'text';
  if (/^\d{4}-\d{2}-\d{2}$/.test(value) || (/[/.-]/.test(value) && parseDate(value) !== null && !/^\d+([.,]\d+)?$/.test(value))) return 'date';
  if (/^(true|false|yes|no)$/i.test(value) && parseBoolean(value) !== null) return 'boolean';
  if (parseNumber(value) !== null) return 'number';
  return 'text';
}

/**
 * Compares as the sheet value's type; when the Ribit value cannot be read as
 * that type (for example "Unlimited" for a budget), compares as text instead.
 */
export function autoCompare(sheetValue: string, ribitValue: string, options: Omit<CompareOptions, 'type'>): CompareResult & { type: FieldType } {
  const type = inferType(sheetValue);
  const typed = compareValues(sheetValue, ribitValue, { ...options, type });
  if (type !== 'text' && typed.problem) {
    return { ...compareValues(sheetValue, ribitValue, { ...options, type: 'text' }), type: 'text' };
  }
  return { ...typed, type };
}

/** Guesses the URL column: the configured one, else a column of Ribit links. */
export function findUrlColumn(columns: string[], rows: Record<string, string>[], links: Record<string, string>[], configured?: string): string | null {
  if (configured && columns.includes(configured)) return configured;
  // Ribit links count double, so a column of Ribit URLs beats other links.
  const score = (value: string | undefined) => {
    const text = value?.trim() ?? '';
    if (/^https?:\/\/([^/]*\.)?ribit\.ai\//i.test(text)) return 2;
    return /^https?:\/\//i.test(text) ? 1 : 0;
  };
  const scored = columns
    .map((column) => ({
      column,
      hits: rows.reduce((sum, row, i) => sum + Math.max(score(row[column]), score(links[i]?.[column])), 0)
    }))
    .filter((entry) => entry.hits > 0)
    .sort((a, b) => b.hits - a.hits);
  return scored[0]?.column ?? null;
}

/** Guesses the campaign name column: the configured one, else by header. */
export function findNameColumn(columns: string[], urlColumn: string | null, configured?: string): string | null {
  if (configured && columns.includes(configured)) return configured;
  const candidates = columns.filter((column) => column !== urlColumn);
  const byKey = (pattern: RegExp) => candidates.find((column) => pattern.test(key(column)));
  return byKey(/^campaign name$/) ?? byKey(/^name$/) ?? byKey(/\bname\b/) ?? byKey(/^campaign$/) ?? byKey(/\bcampaign\b/) ?? null;
}
