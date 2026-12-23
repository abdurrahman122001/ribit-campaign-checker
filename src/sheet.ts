// Reads the campaign sheet: an .xlsx downloaded from Google Sheets
// (File > Download > Microsoft Excel), or a .csv as a fallback.
//
// Excel cells hold typed values, not the text shown in the sheet, so each
// cell is turned back into displayed text: dates become YYYY-MM-DD (which the
// date comparison reads without ambiguity), percentages get their % back,
// formulas give their result, and rich text is joined.

import { stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import ExcelJS from 'exceljs';
import { readCsv, type Row } from './csv.js';

export const SHEET_XLSX = resolve(process.cwd(), 'campaigns.xlsx');
export const SHEET_CSV = resolve(process.cwd(), 'campaigns.csv');

export interface Sheet {
  file: string;
  /** Worksheet the rows came from (xlsx only). */
  worksheet?: string;
  columns: string[];
  rows: Row[];
  /** Hyperlink targets per row and column, for cells that are links. */
  links: Row[];
}

/** The sheet file to read: campaigns.xlsx, else campaigns.csv. */
export async function findSheetFile(): Promise<string | null> {
  for (const file of [SHEET_XLSX, SHEET_CSV]) {
    if (await stat(file).then(() => true, () => false)) return file;
  }
  return null;
}

function isoDate(date: Date): string {
  // Excel dates carry no time zone; ExcelJS returns them as UTC midnight.
  return date.toISOString().slice(0, 10);
}

/** The text a person sees in the cell. */
export function cellText(cell: ExcelJS.Cell): string {
  const value = cell.value;
  if (value === null || value === undefined) return '';
  const format = cell.numFmt || '';

  const plain = (v: unknown): string => {
    if (v === null || v === undefined) return '';
    if (v instanceof Date) return isoDate(v);
    if (typeof v === 'number') {
      if (format.includes('%')) return `${Number((v * 100).toFixed(10))}%`;
      return String(v);
    }
    if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
    return String(v);
  };

  if (typeof value !== 'object' || value instanceof Date) return plain(value).trim();
  if ('richText' in value) return value.richText.map((part) => part.text).join('').trim();
  if ('formula' in value || 'sharedFormula' in value) return plain((value as ExcelJS.CellFormulaValue).result).trim();
  if ('hyperlink' in value) {
    const text = (value as ExcelJS.CellHyperlinkValue).text as unknown;
    if (text && typeof text === 'object' && 'richText' in (text as object)) {
      return (text as ExcelJS.CellRichTextValue).richText.map((part) => part.text).join('').trim();
    }
    return plain(text).trim();
  }
  if ('error' in value) return '';
  return cell.text.trim();
}

function cellLink(cell: ExcelJS.Cell): string {
  const value = cell.value;
  if (value && typeof value === 'object' && 'hyperlink' in value) return String((value as ExcelJS.CellHyperlinkValue).hyperlink || '');
  return '';
}

/**
 * Reads the first worksheet that has data, or `worksheetName` when given.
 * The first non-empty row is the header row.
 */
export async function readXlsx(file: string, worksheetName?: string): Promise<Sheet> {
  const workbook = new ExcelJS.Workbook();
  try {
    await workbook.xlsx.readFile(file);
  } catch (error) {
    throw new Error(`Could not read ${file} as an Excel file: ${(error as Error).message}`);
  }

  const sheets = workbook.worksheets;
  const worksheet = worksheetName
    ? workbook.getWorksheet(worksheetName)
    : sheets.find((sheet) => sheet.actualRowCount > 0);
  if (!worksheet) {
    throw new Error(worksheetName
      ? `No worksheet named "${worksheetName}". Worksheets: ${sheets.map((s) => `"${s.name}"`).join(', ')}`
      : `${file} has no data.`);
  }

  let headerRow = 0;
  worksheet.eachRow((row, number) => {
    if (!headerRow && row.values && (row.values as unknown[]).some((v) => v !== null && v !== undefined && String(v).trim())) headerRow = number;
  });
  if (!headerRow) throw new Error(`Worksheet "${worksheet.name}" is empty.`);

  // Column number -> header name, skipping unnamed columns.
  const header = new Map<number, string>();
  worksheet.getRow(headerRow).eachCell({ includeEmpty: false }, (cell, col) => {
    const name = cellText(cell).replace(/\s+/g, ' ').trim();
    if (name) header.set(col, name);
  });
  const duplicates = [...header.values()].filter((name, i, all) => all.indexOf(name) !== i);
  if (duplicates.length) {
    throw new Error(`The header row has duplicate column names: ${[...new Set(duplicates)].map((d) => `"${d}"`).join(', ')}. Rename them so each is unique.`);
  }

  const rows: Row[] = [];
  const links: Row[] = [];
  for (let number = headerRow + 1; number <= worksheet.rowCount; number += 1) {
    const row = worksheet.getRow(number);
    const values: Row = {};
    const rowLinks: Row = {};
    let empty = true;
    header.forEach((name, col) => {
      const cell = row.getCell(col);
      values[name] = cellText(cell);
      const link = cellLink(cell);
      if (link) rowLinks[name] = link;
      if (values[name]) empty = false;
    });
    if (!empty) {
      rows.push(values);
      links.push(rowLinks);
    }
  }
  return { file, worksheet: worksheet.name, columns: [...header.values()], rows, links };
}

/** Reads campaigns.xlsx (or campaigns.csv). */
export async function readSheet(worksheetName?: string): Promise<Sheet> {
  const file = await findSheetFile();
  if (!file) {
    throw new Error('No campaigns.xlsx found. In Google Sheets choose File > Download > Microsoft Excel (.xlsx), then upload it in the UI or save it in this folder as campaigns.xlsx.');
  }
  if (file === SHEET_XLSX) return readXlsx(file, worksheetName);
  const { columns, rows } = await readCsv(file);
  return { file, columns, rows, links: rows.map(() => ({})) };
}
