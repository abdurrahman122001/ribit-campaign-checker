import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { guardWrites } from '../src/browser.js';

test('write requests never reach the server', async () => {
  const received: string[] = [];
  const server = createServer((req, res) => {
    if (req.url !== '/') received.push(`${req.method} ${req.url}`);
    req.resume();
    req.on('end', () => res.end('<html><body>ok</body></html>'));
  });
  await new Promise<void>((done) => server.listen(0, done));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const browser = await chromium.launch();
  try {
    const context = await browser.newContext();
    const blocked: string[] = [];
    await guardWrites(context, blocked, []);
    const page = await context.newPage();
    await page.goto(base, { waitUntil: 'domcontentloaded' });
    // A string, not a function: tsx adds helpers to functions that the page lacks.
    await page.evaluate(`(async () => {
      const send = (path, init) => fetch(path, init).then(() => 'sent', () => 'blocked');
      await send('/campaign', { method: 'PUT', body: '{}' });
      await send('/campaign', { method: 'DELETE' });
      await send('/graphql', { method: 'POST', body: JSON.stringify({ query: 'mutation { launchCampaign(id: 1) { id } }' }) });
      await send('/graphql', { method: 'POST', body: JSON.stringify({ query: 'query { campaign(id: 1) { name } }' }) });
      await send('/campaign', { method: 'GET' });
    })()`);
    assert.deepEqual(received, ['POST /graphql', 'GET /campaign'], 'only the reads arrived');
    assert.equal(blocked.length, 3);
  } finally {
    await browser.close();
    server.closeAllConnections();
    server.close();
  }
});
