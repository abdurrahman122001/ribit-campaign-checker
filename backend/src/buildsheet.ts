// "Build sheet" workbooks: one worksheet (tab) per campaign, laid out as a
// form rather than a table. Labels sit in column A with the value in column
// B, or in another column with the value in the cell below, and some
// sections are lists (Email Notifications, SMS Notifications).
//
// Columns H and I hold login details, including passwords. They are never
// read, except column I in rows whose column H label marks a message script
// ("RVM >>", "SMS >>", "EMAIL >>"), so no password can reach the report.

import ExcelJS from 'exceljs';
import { normalizeText } from './compare.js';
import { cellText } from './sheet.js';

/** Columns that are read. H (8) and I (9) are the login details: skipped. */
const READ_COLUMNS = [1, 2, 3, 4, 5, 6, 7];
const LABEL_COLUMN = 1;
const VALUE_COLUMN = 2;

export interface BuildSheetTab {
  name: string;
  hidden: boolean;
  /** Label in column A -> value in column B. */
  right: Map<string, string>;
  /** Label anywhere (except the login columns) -> value in the cell below. */
  below: Map<string, string>;
  /** Section header (A and B both say it) -> the values listed under it. */
  lists: Map<string, string[]>;
  /** Section header -> label in A -> value in B, for rows under that header. */
  sections: Map<string, Map<string, string>>;
  /** Every non-empty cell in columns D-G (offers, taglines, fine print). */
  cells: SheetCell[];
  /** Every non-empty cell in columns A-G, with its address (what the AI reads). */
  allCells?: { address: string; text: string }[];
  /** Message scripts: column I next to an "RVM >>", "SMS >>" or "EMAIL >>" label in H. */
  scripts: { kind: 'rvm' | 'sms' | 'email'; text: string; aiCell?: string }[];
  /** Images placed on the tab (email or mailer designs, photos), with the cell they sit at. */
  images?: { id: string; anchor: string; extension: string; data: Buffer }[];
  /** What the AI found in cells the rules could not place (see ai-extract.ts). */
  ai?: import('./ai-extract.js').AiFindings;
}

export interface SheetCell {
  column: number;
  row: number;
  text: string;
}

const SCRIPT_LABEL = /^(rvm|sms|email)\s*>>/i;
const SCRIPT_LABEL_COLUMN = 8;
const SCRIPT_TEXT_COLUMN = 9;

/** Normalised label: lower case, no trailing "*" or ":", single spaces. */
export function labelKey(label: string): string {
  return normalizeText(label).replace(/[*:]+$/g, '').replace(/\s*\([^)]*\)\s*$/, '').trim();
}

/**
 * Template hints left in the sheet, such as "( NUMBER AT DEALERSHIP )",
 * "> (email / name)" or "(dealership@ribituser.com)", are not real values.
 */
export function isPlaceholder(value: string): boolean {
  const text = value.trim();
  return !text || /^\(.*\)$/s.test(text) || /^>\s*\(/.test(text) || /^select vendor$/i.test(text) || /^unknown$/i.test(text);
}

/** An email address or a phone number (7 or more digits). */
function looksLikeContact(value: string): boolean {
  return /\S+@\S+\.\S+/.test(value) || value.replace(/\D/g, '').length >= 7;
}

function readImages(worksheet: ExcelJS.Worksheet, workbook: ExcelJS.Workbook): NonNullable<BuildSheetTab['images']> {
  return worksheet.getImages().flatMap((image) => {
    const media = workbook.getImage(Number(image.imageId)) as { buffer?: ArrayBuffer | Buffer; extension?: string } | undefined;
    if (!media?.buffer) return [];
    const corner = image.range.tl as unknown as { nativeCol?: number; nativeRow?: number; col?: number; row?: number };
    const col = Math.floor(corner.nativeCol ?? corner.col ?? 0);
    const row = Math.floor(corner.nativeRow ?? corner.row ?? 0) + 1;
    const anchor = `${String.fromCharCode(65 + Math.min(col, 25))}${row}`;
    return [{ id: String(image.imageId), anchor, extension: media.extension ?? 'png', data: Buffer.from(media.buffer as ArrayBuffer) }];
  });
}

function readTab(worksheet: ExcelJS.Worksheet, workbook?: ExcelJS.Workbook): BuildSheetTab {
  const grid: string[][] = [];
  for (let r = 1; r <= worksheet.rowCount; r += 1) {
    const row = worksheet.getRow(r);
    grid[r] = [];
    for (const c of READ_COLUMNS) grid[r][c] = cellText(row.getCell(c)).replace(/\s+/g, ' ').trim();
  }

  const right = new Map<string, string>();
  const below = new Map<string, string>();
  const lists = new Map<string, string[]>();
  const sections = new Map<string, Map<string, string>>();
  let list: string[] | null = null;
  let sectionRows: Map<string, string> | null = null;

  for (let r = 1; r < grid.length; r += 1) {
    const a = grid[r]?.[LABEL_COLUMN] ?? '';
    const b = grid[r]?.[VALUE_COLUMN] ?? '';

    // Labels with the value in the cell below, from every column (also on
    // header rows: "BOOK APPTS BETWEEN" in D sits on a header row in A/B).
    for (const c of READ_COLUMNS) {
      const label = grid[r]?.[c] ?? '';
      const next = grid[r + 1]?.[c] ?? '';
      if (label && next && !below.has(labelKey(label))) below.set(labelKey(label), next);
    }

    // A row where A and B say the same thing is a section header; the rows
    // under it (until the next header) are a list of name | value. Template
    // hints repeated in A and B ("> (email / name)") are not headers.
    if (a && a === b && !isPlaceholder(a)) {
      list = [];
      lists.set(labelKey(a), list);
      sectionRows = new Map();
      sections.set(labelKey(a), sectionRows);
      continue;
    }
    // The same day names (MONDAY...) appear under several headers, so rows
    // are also kept per section.
    if (sectionRows && a && !sectionRows.has(labelKey(a))) sectionRows.set(labelKey(a), b);
    // List rows are usually "name | email or number", but some tabs put the
    // email or number in A and leave the template hint in B.
    if (list) {
      const entry = !isPlaceholder(b) ? b : looksLikeContact(a) ? a : '';
      if (entry) list.push(entry);
    }
    if (a && b && !right.has(labelKey(a))) right.set(labelKey(a), b);
  }
  const cells: SheetCell[] = [];
  const allCells: { address: string; text: string }[] = [];
  for (let r = 1; r < grid.length; r += 1) {
    for (const c of READ_COLUMNS) {
      const text = grid[r]?.[c] ?? '';
      if (!text) continue;
      allCells.push({ address: `${'ABCDEFG'[c - 1]}${r}`, text });
      if (c >= 4) cells.push({ column: c, row: r, text });
    }
  }

  // Scripts: column I only where column H names a script. Duplicate script
  // cells (the same text in two rows) are kept once.
  const scripts: BuildSheetTab['scripts'] = [];
  for (let r = 1; r <= worksheet.rowCount; r += 1) {
    const row = worksheet.getRow(r);
    const label = cellText(row.getCell(SCRIPT_LABEL_COLUMN)).trim().match(SCRIPT_LABEL);
    if (!label) continue;
    const text = cellText(row.getCell(SCRIPT_TEXT_COLUMN)).replace(/\s+/g, ' ').trim();
    const kind = label[1].toLowerCase() as 'rvm' | 'sms' | 'email';
    if (text && !scripts.some((s) => s.kind === kind && s.text === text)) scripts.push({ kind, text });
  }
  const images = workbook ? readImages(worksheet, workbook) : [];
  return { name: worksheet.name, hidden: worksheet.state !== 'visible', right, below, lists, sections, cells, allCells, scripts, images };
}

/** True when the workbook is a build sheet: "DEALER NAME" in column A near the top. */
export function isBuildSheet(workbook: ExcelJS.Workbook): boolean {
  return workbook.worksheets.some((worksheet) => {
    for (let r = 1; r <= 10; r += 1) {
      if (/^dealer name/i.test(cellText(worksheet.getRow(r).getCell(LABEL_COLUMN)))) return true;
    }
    return false;
  });
}

/** Every campaign tab, skipping templates. Hidden tabs are included and marked. */
export async function readBuildSheet(file: string): Promise<BuildSheetTab[] | null> {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(file);
  if (!isBuildSheet(workbook)) return null;
  return workbook.worksheets
    .filter((worksheet) => !/template/i.test(worksheet.name) && worksheet.actualRowCount > 0)
    .map((worksheet) => readTab(worksheet, workbook))
    .filter((tab) => tab.right.has('dealer name'));
}

/** How a build-sheet value is read. */
export type SheetSource =
  | { right: string }
  | { below: string }
  | { list: string }
  | { section: string; row: string };

/**
 * The value as written, template defaults included ("Select Vendor",
 * "Unknown", "(NAME & EMAIL)"), for listing sheet-only items. A label's
 * value may be up to 3 rows below it (a dropdown under an empty row).
 */
export function readRawValue(tab: BuildSheetTab, source: SheetSource): string {
  if ('right' in source) return tab.right.get(labelKey(source.right)) ?? '';
  if ('below' in source) {
    const key = labelKey(source.below);
    const label = tab.cells.find((cell) => labelKey(cell.text) === key);
    if (label) {
      for (let row = label.row + 1; row <= label.row + 3; row += 1) {
        const value = tab.cells.find((cell) => cell.column === label.column && cell.row === row);
        if (value) return value.text;
      }
    }
    return tab.below.get(key) ?? '';
  }
  return readValue(tab, source);
}

export function readValue(tab: BuildSheetTab, source: SheetSource): string {
  if ('right' in source) {
    const value = tab.right.get(labelKey(source.right)) ?? '';
    return isPlaceholder(value) ? '' : value;
  }
  if ('below' in source) {
    const value = tab.below.get(labelKey(source.below)) ?? '';
    return isPlaceholder(value) ? '' : value;
  }
  if ('section' in source) {
    const value = tab.sections.get(labelKey(source.section))?.get(labelKey(source.row)) ?? '';
    return isPlaceholder(value) ? '' : value;
  }
  return (tab.lists.get(labelKey(source.list)) ?? []).join(', ');
}
