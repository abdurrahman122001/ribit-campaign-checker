import { readFile, writeFile } from 'node:fs/promises';
import { parse } from 'csv-parse/sync';
import { stringify } from 'csv-stringify/sync';

export type Row = Record<string, string>;

/** Reads a CSV exported from Google Sheets; header names are trimmed. */
export async function readCsv(path: string): Promise<{ columns: string[]; rows: Row[] }> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch {
    throw new Error(`Could not read ${path}. Download the sheet as CSV (File > Download > .csv) and save it there.`);
  }
  const rows: Row[] = parse(text, {
    columns: (header: string[]) => header.map((name) => name.trim()),
    bom: true,
    skip_empty_lines: true,
    relax_column_count: true
  });
  const columns = rows.length ? Object.keys(rows[0]) : [];
  return { columns, rows };
}

export async function writeCsv(path: string, header: string[], rows: string[][]): Promise<void> {
  await writeFile(path, stringify([header, ...rows]));
}
