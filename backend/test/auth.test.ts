import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { checkPassword, issueToken, verifyToken } from '../src/auth.js';

const SECRET = 'x'.repeat(40);

test('tokens: signed, expiring, tamper-proof', () => {
  const { token } = issueToken(SECRET, 1_000);
  assert.ok(verifyToken(token, SECRET, 2_000));
  assert.ok(!verifyToken(token, SECRET, 1_000 + 31 * 24 * 3600 * 1000), 'expired after 30 days');
  assert.ok(!verifyToken(token, 'y'.repeat(40), 2_000), 'other secret');
  const [payload, signature] = token.split('.');
  const forged = Buffer.from(JSON.stringify({ exp: Date.now() * 2 })).toString('base64url');
  assert.ok(!verifyToken(`${forged}.${signature}`, SECRET), 'changed payload');
  assert.ok(!verifyToken(`${payload}.${signature}.x`, SECRET));
  assert.ok(!verifyToken(undefined, SECRET));
  assert.ok(checkPassword('secret', 'secret'));
  assert.ok(!checkPassword('secre', 'secret'));
  assert.ok(!checkPassword(undefined, 'secret'));
});

test('deployed server: password sign-in, token required, CORS for the frontend only', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'ribit-data-'));
  const port = 4600 + Math.floor(Math.random() * 300);
  const server = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], {
    env: { ...process.env, PORT: String(port), DATA_DIR: dataDir, APP_PASSWORD: 'open sesame', APP_SECRET: SECRET, CORS_ORIGIN: 'https://checker.vercel.app' },
    stdio: 'ignore'
  });
  const base = `http://127.0.0.1:${port}`;
  try {
    // Starting takes a while when other tests run alongside.
    for (let i = 0; i < 150; i += 1) {
      if (await fetch(`${base}/api/health`).then((r) => r.ok, () => false)) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    assert.equal((await fetch(`${base}/api/status`)).status, 401, 'no token');
    assert.equal((await fetch(`${base}/api/status`, { headers: { Authorization: 'Bearer nonsense' } })).status, 401);
    const wrong = await fetch(`${base}/api/auth/login`, { method: 'POST', body: JSON.stringify({ password: 'guess' }) });
    assert.equal(wrong.status, 401);
    const { token } = await (await fetch(`${base}/api/auth/login`, { method: 'POST', body: JSON.stringify({ password: 'open sesame' }) })).json();
    const auth = { Authorization: `Bearer ${token}` };
    const status = await (await fetch(`${base}/api/status`, { headers: auth })).json();
    assert.equal(status.interactiveLogin, false, 'a server cannot open login windows');

    const preflight = (origin: string) => fetch(`${base}/api/status`, { method: 'OPTIONS', headers: { Origin: origin, 'Access-Control-Request-Method': 'GET' } });
    const allowed = await preflight('https://checker.vercel.app');
    assert.equal(allowed.status, 204);
    assert.equal(allowed.headers.get('access-control-allow-origin'), 'https://checker.vercel.app');
    const other = await preflight('https://evil.example');
    assert.equal(other.status, 403);
    assert.equal(other.headers.get('access-control-allow-origin'), null);

    const login = await fetch(`${base}/api/login`, { method: 'POST', headers: auth });
    assert.equal(login.status, 400, 'no login window on a server');

    const badSession = await fetch(`${base}/api/session/ribit`, { method: 'PUT', headers: auth, body: JSON.stringify({ cookies: [{ domain: 'evil.example' }], origins: [] }) });
    assert.equal(badSession.status, 400, 'only a Ribit session is accepted');
    const goodSession = await fetch(`${base}/api/session/ribit`, { method: 'PUT', headers: auth, body: JSON.stringify({ cookies: [{ name: 'a', value: 'b', domain: '.app.ribit.ai' }], origins: [] }) });
    assert.equal(goodSession.status, 200);
    const file = await stat(join(dataDir, '.auth', 'ribit-session.json'));
    assert.equal(file.mode & 0o777, 0o600, 'session readable by the server user only');
  } finally {
    server.kill();
    await rm(dataDir, { recursive: true, force: true });
  }
});
