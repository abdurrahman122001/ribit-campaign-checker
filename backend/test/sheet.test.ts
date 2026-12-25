import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import ExcelJS from 'exceljs';
import { compareValues } from '../src/compare.js';
import { readXlsx } from '../src/sheet.js';

test('reads an xlsx the way the sheet displays it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ribit-sheet-'));
  const file = join(dir, 'campaigns.xlsx');
  try {
    const workbook = new ExcelJS.Workbook();
    workbook.addWorksheet('Notes'); // empty sheet first: skipped
    const sheet = workbook.addWorksheet('Campaigns');
    sheet.addRow(['Campaign tracker']); // title row above the header
    sheet.getRow(1).getCell(1).value = null;
    sheet.addRow(['Campaign Name', ' Campaign  URL ', 'Budget', 'Start Date', 'CTR', 'Total', 'Active']);
    const data = sheet.addRow([
      { richText: [{ text: 'Summer ' }, { text: 'Sale', font: { bold: true } }] },
      { text: 'Open', hyperlink: 'https://app.ribit.ai/campaigns/1' },
      1000,
      new Date(Date.UTC(2026, 2, 4)),
      0.125,
      { formula: 'C3*2', result: 2000 },
      true
    ]);
    data.getCell(3).numFmt = '"$"#,##0.00';
    data.getCell(5).numFmt = '0.0%';
    sheet.addRow([]); // blank row: skipped
    sheet.addRow(['Winter Sale', 'https://app.ribit.ai/campaigns/2']);
    await workbook.xlsx.writeFile(file);

    const result = await readXlsx(file);
    assert.equal(result.worksheet, 'Campaigns');
    assert.deepEqual(result.columns, ['Campaign Name', 'Campaign URL', 'Budget', 'Start Date', 'CTR', 'Total', 'Active']);
    assert.equal(result.rows.length, 2);
    assert.deepEqual(result.rows[0], {
      'Campaign Name': 'Summer Sale',
      'Campaign URL': 'Open',
      Budget: '1000',
      'Start Date': '2026-03-04',
      CTR: '12.5%',
      Total: '2000',
      Active: 'TRUE'
    });
    assert.equal(result.links[0]['Campaign URL'], 'https://app.ribit.ai/campaigns/1');
    assert.equal(result.rows[1]['Campaign URL'], 'https://app.ribit.ai/campaigns/2');

    // Sheet values compare correctly with what Ribit shows.
    const row = result.rows[0];
    assert.ok(compareValues(row['Start Date'], 'Mar 4, 2026', { type: 'date', sheetDateOrder: 'DMY', ribitDateOrder: 'MDY' }).match);
    assert.ok(compareValues(row.Budget, '$1,000.00', { type: 'number' }).match);
    assert.ok(compareValues(row.CTR, '12.5%', { type: 'number' }).match);
    assert.ok(compareValues(row.Active, 'Yes', { type: 'boolean' }).match);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('rejects duplicate column names', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ribit-sheet-'));
  const file = join(dir, 'dup.xlsx');
  try {
    const workbook = new ExcelJS.Workbook();
    workbook.addWorksheet('S').addRow(['Budget', 'Budget']);
    await workbook.xlsx.writeFile(file);
    await assert.rejects(readXlsx(file), /duplicate column names: "Budget"/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('build-sheet lists read the contact from column A or B', async () => {
  const { readBuildSheet, readValue } = await import('../src/buildsheet.js');
  const dir = await mkdtemp(join(tmpdir(), 'ribit-build-'));
  const file = join(dir, 'build.xlsx');
  try {
    const workbook = new ExcelJS.Workbook();
    const ws = workbook.addWorksheet('Dealer - December');
    ws.addRow(['DEALER NAME*', 'Dealer']);
    ws.addRow(['Email Notifications', 'Email Notifications']);
    ws.addRow(['hilbert', 'hwong@x.ca']); // name | email
    ws.addRow(['sgill@x.ca', '> (email / name)']); // email in A, hint in B
    ws.addRow(['> (email / name)', '> (email / name)']); // empty template row
    ws.addRow(['SMS Notifications', 'SMS Notifications']);
    ws.addRow(['Hilbert Wong', '17788830180']);
    await workbook.xlsx.writeFile(file);
    const [tab] = (await readBuildSheet(file))!;
    assert.equal(readValue(tab, { list: 'Email Notifications' }), 'hwong@x.ca, sgill@x.ca');
    assert.equal(readValue(tab, { list: 'SMS Notifications' }), '17788830180');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
