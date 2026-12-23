// Local web server for the React UI. It listens on 127.0.0.1 only and wraps
// the same read-only commands the CLI uses. Logging in opens a visible
// browser on this computer; when it finishes, every campaign is checked.

import { createReadStream } from 'node:fs';
import { rename, rm, stat, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { basename, extname, resolve, sep } from 'node:path';
import { SESSION_FILE } from './browser.js';
import { REPORT_FILE, inspectCampaign, interactiveLogin, runCheck, type CheckProgress } from './commands.js';
import { connectGoogle, googleSessionTime, sheetId } from './google-sheet.js';
import { readConfigFile, saveConfig, validateConfig, type Config } from './config.js';
import { readCsv } from './csv.js';
import { SHEET_CSV, SHEET_XLSX, findSheetFile, readSheet, readXlsx } from './sheet.js';
import { readBuildSheet } from './buildsheet.js';

const PORT = Number(process.env.PORT || 4400);
const UI_DIR = resolve(process.cwd(), 'ui', 'dist');
const MAX_BODY_BYTES = 25 * 1024 * 1024;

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
    googleSheetUrl: config?.googleSheetUrl ?? null,
    googleConnectedAt: await googleSessionTime(),
    sessionSavedAt: await fileTime(SESSION_FILE),
    sheet,
    sheetError,
    sheetUpdatedAt: sheetFile ? await fileTime(sheetFile) : null,
    mappingProblems,
    reportUpdatedAt: await fileTime(REPORT_FILE),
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
function startCheck(name?: string): Job {
  const current = startJob('check');
  runCheck(name, (progress) => {
    current.progress = progress;
  }).then(() => finishJob(current), (error: Error) => finishJob(current, error));
  return current;
}

/** Starts a check of every campaign when there is a Ribit login and a sheet. */
async function checkAllIfReady(): Promise<boolean> {
  if (job?.running || !(await fileTime(SESSION_FILE))) return false;
  const config = await readConfigFile().catch(() => null);
  const linked = Boolean(config?.googleSheetUrl && (await googleSessionTime()));
  if (!linked && !(await findSheetFile())) return false;
  startCheck();
  return true;
}

async function api(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
  const method = req.method || 'GET';

  if (method === 'GET' && path === '/api/status') return send(res, 200, await status());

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
      const checking = await checkAllIfReady();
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
    const checking = link && (await googleSessionTime()) ? await checkAllIfReady() : false;
    return send(res, 200, { googleSheetUrl: link || null, checking });
  }

  // Opens the sheet in a browser window for the user to sign in to Google;
  // then every campaign is checked with a fresh copy of the sheet.
  if (method === 'POST' && path === '/api/google-connect') {
    const config = await readConfigFile();
    if (!config.googleSheetUrl) return send(res, 400, { error: 'Save the Google Sheets link first.' });
    const current = startJob('google');
    connectGoogle(config.googleSheetUrl).then(async () => {
      finishJob(current);
      await checkAllIfReady();
    }, (error: Error) => finishJob(current, error));
    return send(res, 202, current);
  }

  // Opens a browser window on this computer for the user to log in. When
  // they are in, the session is saved and every campaign is checked.
  if (method === 'POST' && path === '/api/login') {
    const current = startJob('login');
    interactiveLogin().then(async () => {
      finishJob(current);
      await checkAllIfReady();
    }, (error: Error) => finishJob(current, error));
    return send(res, 202, current);
  }

  return send(res, 404, { error: 'Not found' });
}

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

async function serveUi(res: ServerResponse, path: string): Promise<void> {
  const target = resolve(UI_DIR, `.${decodeURIComponent(path)}`);
  const file = target.startsWith(UI_DIR + sep) && (await stat(target).then((s) => s.isFile(), () => false))
    ? target
    : resolve(UI_DIR, 'index.html');
  try {
    await stat(file);
  } catch {
    res.writeHead(503, { 'Content-Type': 'text/plain' });
    res.end('The UI is not built yet. Run "npm run ui".');
    return;
  }
  // The page is never cached, so a refresh always loads the latest version;
  // its scripts and styles have content hashes in their names.
  const cache = extname(file) === '.html' ? 'no-store' : 'public, max-age=31536000, immutable';
  res.writeHead(200, { 'Content-Type': CONTENT_TYPES[extname(file)] || 'application/octet-stream', 'Cache-Control': cache });
  createReadStream(file).pipe(res);
}

// Other websites open in the same browser can send requests to localhost.
// Only localhost Host headers are served (against DNS rebinding), and every
// request that changes something must carry a custom header, which a page on
// another site cannot add without a CORS preflight this server never allows.
const LOCAL_HOST = /^(localhost|127\.0\.0\.1)(:\d+)?$/;
const UI_HEADER = 'x-ribit-checker';

const server = createServer(async (req, res) => {
  const path = new URL(req.url || '/', 'http://localhost').pathname;
  if (!LOCAL_HOST.test(req.headers.host || '')) {
    return send(res, 403, { error: 'Forbidden' });
  }
  if (req.method !== 'GET' && req.headers[UI_HEADER] !== '1') {
    return send(res, 403, { error: 'Forbidden' });
  }
  try {
    if (path.startsWith('/api/')) return await api(req, res, path);
    return await serveUi(res, path);
  } catch (error) {
    const status = (error as { status?: number }).status || (error instanceof SyntaxError ? 400 : 500);
    send(res, status, { error: (error as Error).message });
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`Ribit campaign checker UI: http://localhost:${PORT}`);
});
