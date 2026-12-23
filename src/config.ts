import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { DateOrder, FieldType } from './compare.js';

/**
 * One sheet column and where its value is shown in Ribit. A field is found by
 * its visible label (as printed by "inspect") or by a CSS selector from
 * "inspect", never both.
 */
export interface FieldMapping {
  column: string;
  label?: string;
  /** Which match to use when several fields share the label (0 = first). */
  labelIndex?: number;
  selector?: string;
  /** Tab to open first (role="tab" name, as printed by "inspect"). */
  tab?: string;
  /** Wizard step link to visit first (link text, as printed by "inspect"). */
  step?: string;
  type?: FieldType;
}

/**
 * Everything is optional: the name and URL columns are detected from the
 * sheet, and with no "fields" every column is matched to the Ribit field with
 * the same name.
 */
export interface Config {
  campaignNameColumn: string;
  urlColumn: string;
  /** Worksheet to read in campaigns.xlsx; the first one with data when unset. */
  worksheet?: string | null;
  /** Sheet columns never checked (notes, owner, ...). */
  ignoredColumns?: string[];
  /**
   * Values that mean the same thing for a field although they are written
   * differently, e.g. { "Appointment Type": [["IN-STORE/PHONE", "In Store"]] }.
   * Each inner list is one group; case and spacing do not matter.
   */
  equivalentValues?: Record<string, string[][]>;
  /** Google Sheets link; when set, the sheet is downloaded fresh before every check. */
  googleSheetUrl?: string | null;
  /** Build sheets: tab name -> Ribit campaign link, for tabs not matched automatically. */
  campaignLinks?: Record<string, string>;
  /** Selector that appears once the campaign has loaded. */
  waitForSelector?: string | null;
  dateOrder: { sheet: DateOrder; ribit: DateOrder };
  decimalSeparator: '.' | ',';
  numberTolerance: number;
  fields: FieldMapping[];
}

export const CONFIG_FILE = resolve(process.cwd(), 'field-mapping.json');

const TYPES = new Set(['text', 'number', 'date', 'boolean', 'phone', 'emails', 'phones', 'address', 'timezone', 'timerange', 'dealer']);
const ORDERS = new Set(['DMY', 'MDY', 'YMD']);

export async function readConfigFile(): Promise<Config> {
  try {
    return JSON.parse(await readFile(CONFIG_FILE, 'utf8'));
  } catch (error) {
    throw new Error(`Could not read ${CONFIG_FILE}: ${(error as Error).message}`);
  }
}

/** What is wrong with a mapping, as messages; empty when it is usable. */
export function validateConfig(config: Config): string[] {
  const problems: string[] = [];
  if (!ORDERS.has(config.dateOrder?.sheet) || !ORDERS.has(config.dateOrder?.ribit)) problems.push('"dateOrder" needs "sheet" and "ribit", each DMY, MDY or YMD');
  if (!Array.isArray(config.fields)) problems.push('"fields" must be a list (empty: columns are matched to fields by name)');
  (config.fields || []).forEach((field, i) => {
    const where = `fields[${i}]${field.column ? ` ("${field.column}")` : ''}`;
    if (!field.column) problems.push(`${where}: missing "column"`);
    if (Boolean(field.label) === Boolean(field.selector)) problems.push(`${where}: give exactly one of "label" or "selector"`);
    if (field.type && !TYPES.has(field.type)) problems.push(`${where}: "type" must be text, number, date or boolean`);
  });
  return problems;
}

export async function loadConfig(): Promise<Config> {
  const config = await readConfigFile();
  const problems = validateConfig(config);
  if (problems.length) throw new Error(`field-mapping.json needs fixing:\n  - ${problems.join('\n  - ')}`);
  return { ...config, fields: config.fields ?? [], decimalSeparator: config.decimalSeparator ?? '.', numberTolerance: config.numberTolerance ?? 0.005 };
}

export async function saveConfig(config: Config): Promise<void> {
  await writeFile(CONFIG_FILE, `${JSON.stringify(config, null, 2)}\n`);
}
