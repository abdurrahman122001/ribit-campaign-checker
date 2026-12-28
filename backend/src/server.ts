// API server for the React frontend, wrapping the same read-only commands the
// CLI uses. Two modes:
//
// - On your own computer (no APP_PASSWORD): only localhost may call it, and
//   "Log in" buttons open a browser window on this computer.
// - Deployed (DEPLOYED=true): only the frontend's site (CORS_ORIGIN) may call
//   it from a browser, and logins happen through the app's own forms (Ribit
//   email/password, Google service account) because a server cannot show a
//   login window. With APP_PASSWORD set, every request also needs the app
//   password's sign-in token.

import { chmod, mkdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { basename } from 'node:path';
import { afterCheck, channels, notify, readAlerts, readState, type Trigger } from './alerts.js';
import { touchRibitSession, type RibitLoginState } from './keep-alive.js';
import { checkPassword, issueToken, recordFailure, tooManyFailures, verifyToken } from './auth.js';
import { SESSION_FILE } from './browser.js';
import { AUTH_DIR, DATA_DIR } from './paths.js';
import { REPORT_FILE, inspectCampaign, interactiveLogin, readSkipped, runCheck, type CheckProgress } from './commands.js';
import { GOOGLE_SESSION_FILE, connectGoogle, googleSessionTime, serviceAccountEmail, sheetId } from './google-sheet.js';
import { loginWithPassword, submitCode } from './ribit-login.js';
import { readConfigFile, saveConfig, validateConfig, type Config } from './config.js';
import { readCsv, writeCsv } from './csv.js';
import { CONFIRMATION_SOURCES, NOT_CONFIRMED_NOTE, confirmationKey, confirmedNote, removeConfirmation, saveConfirmation, type ConfirmationSource } from './confirmations.js';
import { SHEET_CSV, SHEET_XLSX, findSheetFile, readSheet, readXlsx } from './sheet.js';
import { readBuildSheet } from './buildsheet.js';

const PORT = Number(process.env.PORT || 4400);
const HOST = process.env.HOST || '127.0.0.1';
const MAX_BODY_BYTES = 25 * 1024 * 1024;

const APP_PASSWORD = process.env.APP_PASSWORD || '';
const APP_SECRET = process.env.APP_SECRET || '';
const DEPLOYED = process.env.DEPLOYED === 'true' || Boolean(APP_PASSWORD);
// The app password is optional; without it anyone who can reach the API can use it.
const PASSWORD_REQUIRED = Boolean(APP_PASSWORD);
if (PASSWORD_REQUIRED && APP_SECRET.length < 32) {
  console.error('APP_SECRET must be set to a random string of at least 32 characters when APP_PASSWORD is set.');
  process.exit(1);
}
// Sites allowed to call the API from a browser, e.g. https://checker.vercel.app
const CORS_ORIGINS = (process.env.CORS_ORIGIN || '').split(',').map((o) => o.trim().replace(/\/$/, '')).filter(Boolean);
// A server has no screen for a login window, so sessions are uploaded instead.
const INTERACTIVE_LOGIN = process.env.INTERACTIVE_LOGIN ? process.env.INTERACTIVE_LOGIN === 'true' : !DEPLOYED;
// Behind nginx the visitor's address is in X-Real-IP.
const TRUST_PROXY = process.env.TRUST_PROXY === 'true';
// Automatic check of every campaign every N hours (0 = off). On by default
// (every 6 hours) on a deployed server, off on your own computer.
const CHECK_EVERY_HOURS = Number(process.env.CHECK_EVERY_HOURS ?? (DEPLOYED ? 6 : 0)) || 0;
// The first automatic check after the server starts, when it has never checked.
const FIRST_CHECK_DELAY_MS = 5 * 60 * 1000;
// Ribit ends idle logins quickly; the saved one is used this often to keep it.
const KEEP_ALIVE_MS = 10 * 60 * 1000;
let ribitLogin: { state: RibitLoginState; checkedAt: string | null } = { state: 'unknown', checkedAt: null };
// Ribit sometimes shows its login page briefly although the login is still
// valid; a check that hit it is then retried soon instead of 6 hours later.
const RETRY_AFTER_MS = 15 * 60 * 1000;
let retryAt: number | null = null;
const STARTED_AT = Date.now();

interface Job {
  kind: 'login' | 'google' | 'check' | 'inspect';
  running: boolean;
  progress?: CheckProgress;
  error?: string;
  loginExpired?: boolean;
  /** Google needs the user to sign in (again). */
  googleSignIn?: boolean;
  startedAt: string;
  finishedAt?: string;
}

// One browser job at a time: two runs would fight over the same session.
let job: Job | null = null;

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage): Promise<string> {
  return (await readRawBody(req)).toString('utf8');
}

async function readRawBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new Error('Request is too large.');
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

async function fileTime(path: string): Promise<string | null> {
  return stat(path).then((s) => s.mtime.toISOString(), () => null);
}

type SheetSummary = { file: string; worksheet?: string; columns: string[]; rowCount: number };
// Reading a large workbook takes a moment and the UI asks for status every
// few seconds, so the summary is kept until the file changes.
let sheetCache: { key: string; summary: SheetSummary } | null = null;

async function summarizeSheet(config: Config | null): Promise<SheetSummary> {
  const file = await findSheetFile();
  const key = file ? `${file}|${await fileTime(file)}|${config?.worksheet ?? ''}` : '';
  if (sheetCache && key && sheetCache.key === key) return sheetCache.summary;
  // A build sheet has one campaign per tab rather than per row.
  const tabs = file === SHEET_XLSX ? await readBuildSheet(SHEET_XLSX) : null;
  let summary: SheetSummary;
  if (tabs) {
    summary = { file: basename(SHEET_XLSX), worksheet: `${tabs.length} campaign tabs`, columns: [], rowCount: tabs.length };
  } else {
    const { file: read, worksheet, columns, rows } = await readSheet(config?.worksheet || undefined);
    summary = { file: basename(read), worksheet, columns, rowCount: rows.length };
  }
  sheetCache = { key, summary };
  return summary;
}

async function status() {
  let config: Config | null = null;
  let mappingProblems: string[] = [];
  try {
    config = await readConfigFile();
    mappingProblems = validateConfig(config);
  } catch (error) {
    mappingProblems = [(error as Error).message];
  }
  let sheet: SheetSummary | null = null;
  let sheetError: string | null = null;
  try {
    sheet = await summarizeSheet(config);
  } catch (error) {
    sheetError = (error as Error).message;
  }
  const sheetFile = await findSheetFile();
  return {
    interactiveLogin: INTERACTIVE_LOGIN,
    passwordRequired: PASSWORD_REQUIRED,
    googleSheetUrl: config?.googleSheetUrl ?? null,
    googleConnectedAt: await googleSessionTime(),
    // Share the sheet with this address and the link alone is enough.
    googleServiceAccount: await serviceAccountEmail(),
    schedule: await (async () => {
      const state = await readState();
      const next = await nextScheduledCheck();
      return {
        everyHours: CHECK_EVERY_HOURS,
        nextAt: next ? new Date(next).toISOString() : null,
        lastAt: state.lastRunAt ?? null,
        lastTrigger: state.lastTrigger ?? null,
        lastOutcome: state.lastOutcome ?? null
      };
    })(),
    alerts: { channels: channels(), recent: (await readAlerts()).slice(0, 10) },
    sessionSavedAt: await fileTime(SESSION_FILE),
    // 'expired' once Ribit has ended the saved login.
    ribitLogin,
    sheet,
    sheetError,
    sheetUpdatedAt: sheetFile ? await fileTime(sheetFile) : null,
    mappingProblems,
    reportUpdatedAt: await fileTime(REPORT_FILE),
    // Sheet tabs with no campaign in Ribit, which were not checked.
    skipped: await readSkipped(),
    job
  };
}

function startJob(kind: Job['kind']): Job {
  if (job?.running) throw Object.assign(new Error(`A ${job.kind} is already running.`), { status: 409 });
  job = { kind, running: true, startedAt: new Date().toISOString() };
  return job;
}

function finishJob(current: Job, error?: Error): void {
  current.running = false;
  current.finishedAt = new Date().toISOString();
  if (error) {
    current.error = error.message;
    current.loginExpired = error.name === 'LoginExpiredError';
    current.googleSignIn = error.name === 'GoogleSignInError';
  }
}

/** Checks every campaign in the background; the UI polls /api/status. */
function startCheck(name?: string, trigger: Trigger = 'manual'): Job {
  const current = startJob('check');
  runCheck(name, (progress) => {
    current.progress = progress;
  }).then(async (result) => {
    finishJob(current);
    if (!name) retryAt = null;
    // Only full checks are compared with the previous one for alerts.
    if (!name) await afterCheck(trigger, { rows: result.rows }).catch((error) => console.error('Alert failed:', error));
  }, async (error: Error) => {
    finishJob(current, error);
    if (error.name === 'LoginExpiredError' && DEPLOYED) {
      // Test the login again before calling it expired.
      const state = await touchRibitSession();
      ribitLogin = { state, checkedAt: new Date().toISOString() };
      if (state !== 'expired') {
        retryAt = Date.now() + RETRY_AFTER_MS;
        console.warn(`Check hit Ribit's login page but the login is still ${state}; retrying at ${new Date(retryAt).toISOString()}`);
        return;
      }
    } else if (error.name === 'LoginExpiredError') {
      ribitLogin = { state: 'expired', checkedAt: new Date().toISOString() };
    }
    if (!name) await afterCheck(trigger, { error }).catch((e) => console.error('Alert failed:', e));
  });
  return current;
}

/** When the next automatic check is due, or null when they are off. */
async function nextScheduledCheck(): Promise<number | null> {
  if (!CHECK_EVERY_HOURS) return null;
  const { lastRunAt } = await readState();
  // Any full check counts: a manual one resets the clock.
  return lastRunAt ? Date.parse(lastRunAt) + CHECK_EVERY_HOURS * 3600 * 1000 : STARTED_AT + FIRST_CHECK_DELAY_MS;
}

/** Keeps the Ribit login alive; reports once when Ribit has ended it. */
async function keepRibitAlive(): Promise<void> {
  if (job?.running || !(await fileTime(SESSION_FILE))) return;
  const state = await touchRibitSession();
  const wasExpired = ribitLogin.state === 'expired';
  ribitLogin = { state, checkedAt: new Date().toISOString() };
  if (state === 'expired' && !wasExpired) {
    console.log('Ribit login expired');
    await notify('schedule', 'failure', 'Ribit login expired', ['Ribit logged the checker out. Open the app and log in to Ribit again; automatic checks are paused until then.'], true)
      .catch((error) => console.error('Alert failed:', error));
  }
}

/** Runs the automatic check once it is due (checked every minute). */
async function scheduleTick(): Promise<void> {
  if (retryAt !== null && Date.now() >= retryAt && !job?.running && ribitLogin.state !== 'expired') {
    retryAt = null;
    console.log('Retrying the check that hit Ribit\'s login page');
    startCheck(undefined, 'schedule');
    return;
  }
  const due = await nextScheduledCheck();
  if (due === null || Date.now() < due || job?.running) return;
  // A check with an expired Ribit login would only fail; wait for a new login.
  if (ribitLogin.state === 'expired') return;
  try {
    console.log(`Automatic check starting (every ${CHECK_EVERY_HOURS} h)`);
    startCheck(undefined, 'schedule');
  } catch (error) {
    console.error('Automatic check could not start:', (error as Error).message);
  }
}

/** Starts a check of every campaign when there is a Ribit login and a sheet. */
async function checkAllIfReady(trigger: Trigger = 'manual'): Promise<boolean> {
  if (job?.running || !(await fileTime(SESSION_FILE))) return false;
  const config = await readConfigFile().catch(() => null);
  const linked = Boolean(config?.googleSheetUrl && ((await googleSessionTime()) || (await serviceAccountEmail())));
  if (!linked && !(await findSheetFile())) return false;
  startCheck(undefined, trigger);
  return true;
}

async function api(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
  const method = req.method || 'GET';

  if (method === 'GET' && path === '/api/status') return send(res, 200, await status());

  // A session saved on a computer with a screen ("npm run push-session").
  const sessionUpload = path.match(/^\/api\/session\/(ribit|google)$/);
  if (method === 'PUT' && sessionUpload) {
    const kind = sessionUpload[1] as 'ribit' | 'google';
    const state = JSON.parse(await readBody(req)) as { cookies?: { domain?: string }[]; origins?: unknown[] };
    const domain = kind === 'ribit' ? /(^|\.)ribit\.ai$/ : /(^|\.)google\.com$/;
    if (!Array.isArray(state.cookies) || !Array.isArray(state.origins) || !state.cookies.some((c) => domain.test(String(c.domain || '').replace(/^\./, '')))) {
      return send(res, 400, { error: `That is not a ${kind === 'ribit' ? 'Ribit' : 'Google'} browser session.` });
    }
    await mkdir(AUTH_DIR, { recursive: true });
    const file = kind === 'ribit' ? SESSION_FILE : GOOGLE_SESSION_FILE;
    await writeFile(file, JSON.stringify(state));
    await chmod(file, 0o600);
    if (kind === 'ribit') ribitLogin = { state: 'ok', checkedAt: new Date().toISOString() };
    const checking = await checkAllIfReady('login');
    return send(res, 200, { saved: kind, checking });
  }

  if (method === 'GET' && path === '/api/campaigns') {
    const config = await readConfigFile();
    const { rows, links } = await readSheet(config.worksheet || undefined);
    return send(res, 200, rows.map((row, i) => {
      const cellUrl = row[config.urlColumn] ?? '';
      return {
        row: i + 1,
        name: row[config.campaignNameColumn] ?? '',
        url: /^https?:\/\//.test(cellUrl.trim()) ? cellUrl : (links[i]?.[config.urlColumn] ?? cellUrl),
        values: row
      };
    }));
  }

  // The sheet download (.xlsx), uploaded from the browser instead of copied
  // by hand. An .xlsx file is a zip archive, which starts with "PK".
  if (method === 'PUT' && path === '/api/sheet') {
    const data = await readRawBody(req);
    if (data.length < 4 || data[0] !== 0x50 || data[1] !== 0x4b) {
      return send(res, 400, { error: 'That is not an .xlsx file. In Google Sheets choose File > Download > Microsoft Excel (.xlsx).' });
    }
    const upload = `${SHEET_XLSX}.upload`;
    await writeFile(upload, data);
    try {
      const config = await readConfigFile().catch(() => null);
      const tabs = await readBuildSheet(upload);
      const sheet = tabs
        ? { worksheet: `${tabs.length} campaign tabs`, columns: [] as string[], rows: tabs }
        : await readXlsx(upload, config?.worksheet || undefined);
      // Only replace the current sheet once the new one has been read.
      await rename(upload, SHEET_XLSX);
      // An older CSV export would otherwise be shadowed silently; remove it.
      await rm(SHEET_CSV, { force: true });
      const checking = await checkAllIfReady('sheet');
      return send(res, 200, { worksheet: sheet.worksheet, columns: sheet.columns, rowCount: sheet.rows.length, checking });
    } catch (error) {
      return send(res, 400, { error: (error as Error).message });
    } finally {
      await rm(upload, { force: true });
    }
  }

  if (method === 'GET' && path === '/api/mapping') {
    const config = await readConfigFile();
    return send(res, 200, { config, problems: validateConfig(config) });
  }

  if (method === 'PUT' && path === '/api/mapping') {
    const config = JSON.parse(await readBody(req)) as Config;
    const problems = validateConfig(config);
    if (problems.length) return send(res, 400, { error: 'The mapping is not complete yet.', problems });
    await saveConfig(config);
    return send(res, 200, { config, problems: [] });
  }

  if (method === 'GET' && path === '/api/report') {
    const updatedAt = await fileTime(REPORT_FILE);
    if (!updatedAt) return send(res, 200, { rows: [], updatedAt: null });
    const { rows } = await readCsv(REPORT_FILE);
    return send(res, 200, { rows, updatedAt });
  }

  // Inspect is quick enough to answer in the same request.
  if (method === 'POST' && path === '/api/inspect') {
    const { url } = JSON.parse(await readBody(req)) as { url?: string };
    const current = startJob('inspect');
    try {
      const result = await inspectCampaign(String(url || '').trim());
      finishJob(current);
      return send(res, 200, result);
    } catch (error) {
      finishJob(current, error as Error);
      return send(res, (error as Error).name === 'LoginExpiredError' ? 401 : 400, { error: (error as Error).message, loginExpired: current.loginExpired });
    }
  }

  // A check can take minutes: it runs in the background and the UI polls
  // /api/status for progress.
  if (method === 'POST' && path === '/api/check') {
    const { name } = JSON.parse((await readBody(req)) || '{}') as { name?: string };
    return send(res, 202, startCheck(name?.trim() || undefined));
  }

  // Saves the Google Sheets link the sheet is downloaded from.
  if (method === 'PUT' && path === '/api/google-sheet') {
    const { url } = JSON.parse(await readBody(req)) as { url?: string };
    const link = String(url || '').trim();
    if (link && !sheetId(link)) return send(res, 400, { error: 'That is not a Google Sheets link. It should start with https://docs.google.com/spreadsheets/d/' });
    const config = await readConfigFile();
    await saveConfig({ ...config, googleSheetUrl: link || null });
    const checking = link && ((await googleSessionTime()) || (await serviceAccountEmail())) ? await checkAllIfReady('sheet') : false;
    return send(res, 200, { googleSheetUrl: link || null, checking });
  }

  // Confirm (or undo) an item Ribit has but the build sheet does not, with
  // where the dealer got it. Saved, and applied to the current report now.
  if (method === 'POST' && (path === '/api/confirm' || path === '/api/unconfirm')) {
    const body = JSON.parse(await readBody(req)) as { campaign?: string; campaignUrl?: string; field?: string; ribitValue?: string; source?: string; note?: string };
    const campaignUrl = String(body.campaignUrl || '');
    const field = String(body.field || '');
    const ribitValue = String(body.ribitValue ?? '');
    if (!/^https:\/\/app\.ribit\.ai\//.test(campaignUrl) || !field) return send(res, 400, { error: 'Missing the campaign or the item to confirm.' });
    const key = confirmationKey(campaignUrl, field, ribitValue);
    let confirmation = null;
    if (path === '/api/confirm') {
      const source = String(body.source || '') as ConfirmationSource;
      if (!(source in CONFIRMATION_SOURCES)) return send(res, 400, { error: 'Say where the dealer got it from.' });
      const note = String(body.note || '').trim().slice(0, 500);
      if (source === 'other' && !note) return send(res, 400, { error: 'Add a short note on where it came from.' });
      confirmation = { campaign: String(body.campaign || ''), campaignUrl, field, source, note, confirmedAt: new Date().toISOString() };
      await saveConfirmation(key, confirmation);
    } else {
      await removeConfirmation(key);
    }
    // Update the matching row of the current report right away.
    const updatedAt = await fileTime(REPORT_FILE);
    if (updatedAt) {
      const { columns, rows } = await readCsv(REPORT_FILE);
      for (const row of rows) {
        if (row['Ribit link'] !== campaignUrl || row.Field !== field || confirmationKey(campaignUrl, field, row['Ribit value'] ?? '') !== key) continue;
        if (confirmation) {
          row.Status = 'CONFIRMED';
          row.Note = confirmedNote(confirmation);
        } else if (row.Status === 'CONFIRMED') {
          row.Status = 'NOT CONFIRMED';
          row.Note = NOT_CONFIRMED_NOTE;
        }
      }
      await writeCsv(REPORT_FILE, columns, rows.map((row) => columns.map((column) => row[column] ?? '')));
    }
    return send(res, 200, { confirmed: Boolean(confirmation), confirmation });
  }

  // Ribit login from the app's form. The password goes to Ribit's own login
  // page in an invisible browser and is not stored or logged.
  if (method === 'POST' && (path === '/api/ribit-login' || path === '/api/ribit-login/code')) {
    const body = JSON.parse(await readBody(req)) as { email?: string; password?: string; code?: string };
    const current = startJob('login');
    try {
      const result = path === '/api/ribit-login'
        ? await loginWithPassword(String(body.email || ''), String(body.password || ''))
        : await submitCode(String(body.code || ''));
      finishJob(current);
      if (result.status === 'logged-in') ribitLogin = { state: 'ok', checkedAt: new Date().toISOString() };
      const checking = result.status === 'logged-in' ? await checkAllIfReady('login') : false;
      return send(res, 200, { ...result, checking });
    } catch (error) {
      finishJob(current, error as Error);
      return send(res, 400, { error: (error as Error).message });
    }
  }

  // Opens the sheet in a browser window for the user to sign in to Google;
  // then every campaign is checked with a fresh copy of the sheet.
  if (method === 'POST' && (path === '/api/google-connect' || path === '/api/login') && !INTERACTIVE_LOGIN) {
    return send(res, 400, { error: 'This server cannot open a login window. On your computer run: npm run push-session -- ' + (path === '/api/login' ? 'ribit' : 'google') });
  }
  if (method === 'POST' && path === '/api/google-connect') {
    const config = await readConfigFile();
    if (!config.googleSheetUrl) return send(res, 400, { error: 'Save the Google Sheets link first.' });
    const current = startJob('google');
    connectGoogle(config.googleSheetUrl).then(async () => {
      finishJob(current);
      await checkAllIfReady('login');
    }, (error: Error) => finishJob(current, error));
    return send(res, 202, current);
  }

  // Opens a browser window on this computer for the user to log in. When
  // they are in, the session is saved and every campaign is checked.
  if (method === 'POST' && path === '/api/login') {
    const current = startJob('login');
    interactiveLogin().then(async () => {
      finishJob(current);
      await checkAllIfReady('login');
    }, (error: Error) => finishJob(current, error));
    return send(res, 202, current);
  }

  return send(res, 404, { error: 'Not found' });
}

// On your own computer: other websites open in the same browser can send
// requests to localhost. Only localhost Host headers are served (against DNS
// rebinding), and every request that changes something must carry a custom
// header, which a page on another site cannot add without a CORS preflight.
const LOCAL_HOST = /^(localhost|127\.0\.0\.1)(:\d+)?$/;
const UI_HEADER = 'x-ribit-checker';

function clientAddress(req: IncomingMessage): string {
  const forwarded = TRUST_PROXY ? String(req.headers['x-real-ip'] || '') : '';
  return forwarded || req.socket.remoteAddress || 'unknown';
}

/** CORS for the deployed frontend; answers preflight requests. Returns true when handled. */
function cors(req: IncomingMessage, res: ServerResponse): boolean {
  const origin = String(req.headers.origin || '').replace(/\/$/, '');
  if (origin && CORS_ORIGINS.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-Ribit-Checker');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, OPTIONS');
    res.setHeader('Access-Control-Max-Age', '600');
  }
  if (req.method === 'OPTIONS') {
    res.writeHead(origin && CORS_ORIGINS.includes(origin) ? 204 : 403);
    res.end();
    return true;
  }
  return false;
}

const server = createServer(async (req, res) => {
  const path = new URL(req.url || '/', 'http://localhost').pathname;
  try {
    if (path === '/api/health') return send(res, 200, { ok: true });

    if (DEPLOYED) {
      if (cors(req, res)) return;
      if (PASSWORD_REQUIRED && req.method === 'POST' && path === '/api/auth/login') {
        const address = clientAddress(req);
        if (tooManyFailures(address)) return send(res, 429, { error: 'Too many wrong passwords. Try again in 15 minutes.' });
        const { password } = JSON.parse(await readBody(req)) as { password?: string };
        if (!checkPassword(password, APP_PASSWORD)) {
          recordFailure(address);
          return send(res, 401, { error: 'Wrong password.' });
        }
        return send(res, 200, issueToken(APP_SECRET));
      }
      const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      if (PASSWORD_REQUIRED && !verifyToken(token, APP_SECRET)) return send(res, 401, { error: 'Sign in first.', signIn: true });
    } else {
      if (!LOCAL_HOST.test(req.headers.host || '')) return send(res, 403, { error: 'Forbidden' });
      if (req.method !== 'GET' && req.headers[UI_HEADER] !== '1') return send(res, 403, { error: 'Forbidden' });
    }

    if (path.startsWith('/api/')) return await api(req, res, path);
    return send(res, 404, { error: 'Not found' });
  } catch (error) {
    const status = (error as { status?: number }).status || (error instanceof SyntaxError ? 400 : 500);
    send(res, status, { error: (error as Error).message });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Ribit campaign checker API on http://${HOST}:${PORT} (${DEPLOYED ? `deployed, ${PASSWORD_REQUIRED ? 'app password required' : 'no app password'}` : 'local only'}; data in ${DATA_DIR})`);
  if (CHECK_EVERY_HOURS) {
    console.log(`Automatic checks every ${CHECK_EVERY_HOURS} h; alerts via: ${channels().join(', ') || 'the app only'}`);
    setInterval(() => void scheduleTick(), 60 * 1000).unref();
  }
  if (DEPLOYED) {
    void keepRibitAlive();
    setInterval(() => void keepRibitAlive(), KEEP_ALIVE_MS).unref();
  }
});
