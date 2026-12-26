import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

// Data files are placed by DATA_DIR when the modules load.
const dataDir = mkdtempSync(join(tmpdir(), 'ribit-alerts-'));
process.env.DATA_DIR = dataDir;

type Row = [string, string, string, string, 'OK' | 'WRONG' | 'FIELD NOT FOUND' | 'ERROR', string];
const ok: Row = ['Tab A', 'Campaign Type', 'Sales', 'Sales', 'OK', ''];
const wrongBudget: Row = ['Tab A', 'Daily Budget', '1000', '1200', 'WRONG', ''];
const wrongEmail: Row = ['Tab B', 'Email Notifications', 'a@x.ca', '', 'WRONG', 'not in Ribit: a@x.ca'];

test('alerts report changes only, and Slack only for scheduled checks', async () => {
  const slack: string[] = [];
  const webhook = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      slack.push(JSON.parse(body).text);
      res.end('ok');
    });
  });
  await new Promise<void>((done) => webhook.listen(0, done));
  process.env.SLACK_WEBHOOK_URL = `http://127.0.0.1:${(webhook.address() as AddressInfo).port}/hook`;
  const { afterCheck, readAlerts, readState, channels } = await import('../src/alerts.js');
  try {
    assert.deepEqual(channels(), ['slack']);

    await afterCheck('schedule', { rows: [ok, wrongBudget] });
    assert.equal(slack.length, 1, 'first problems are reported');
    assert.match(slack[0], /1 new problem found/);
    assert.match(slack[0], /Tab A - Daily Budget: wrong \(sheet "1000" vs Ribit "1200"\)/);

    await afterCheck('schedule', { rows: [ok, wrongBudget, ['Tab A', 'Country', 'CANADA', '', 'INFO', 'Ribit has no matching field']] });
    assert.equal(slack.length, 1, 'the same problems again (sheet-only items are not problems): no alert');

    await afterCheck('manual', { rows: [ok, wrongBudget, wrongEmail] });
    assert.equal(slack.length, 1, 'manual checks are not sent to Slack');
    assert.equal((await readAlerts())[0].title, '1 new problem found', 'but are listed in the app');

    await afterCheck('schedule', { rows: [ok, wrongEmail] });
    assert.equal(slack.length, 2);
    assert.match(slack[1], /1 problem fixed/);

    await afterCheck('schedule', { error: new Error('Google needs you to sign in.') });
    await afterCheck('schedule', { error: new Error('Google needs you to sign in.') });
    assert.equal(slack.length, 3, 'a failure is reported once');
    assert.match(slack[2], /could not run/);
    assert.equal((await readState()).lastOutcome, 'failed');

    await afterCheck('schedule', { rows: [ok, wrongEmail] });
    assert.equal(slack.length, 4);
    assert.match(slack[3], /The check works again/);
    assert.equal((await readState()).lastOutcome, 'problems');
  } finally {
    delete process.env.SLACK_WEBHOOK_URL;
    webhook.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});
