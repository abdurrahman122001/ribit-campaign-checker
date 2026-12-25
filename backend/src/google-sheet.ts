// Downloads the campaign sheet straight from Google Sheets, so it never has
// to be uploaded by hand. The sheet is private, so the download uses a Google
// session the user creates once by signing in to Google in a visible browser.
// Only the sheet's export link is ever requested; nothing in Google is changed.

import { createSign } from 'node:crypto';
import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { AUTH_DIR } from './paths.js';
import { chromium, request, type Browser } from 'playwright';

export const GOOGLE_SESSION_FILE = resolve(AUTH_DIR, 'google-session.json');
/**
 * A Google service account ("robot" account) key. When present, the sheet is
 * downloaded through the Drive API: the sheet only has to be shared with the
 * service account's email, and nothing expires.
 */
export const SERVICE_ACCOUNT_FILE = process.env.GOOGLE_SERVICE_ACCOUNT_FILE || resolve(AUTH_DIR, 'google-service-account.json');

interface ServiceAccount {
  client_email: string;
  private_key: string;
  token_uri?: string;
}

async function readServiceAccount(): Promise<ServiceAccount | null> {
  try {
    const key = JSON.parse(await readFile(SERVICE_ACCOUNT_FILE, 'utf8')) as ServiceAccount;
    return key.client_email && key.private_key ? key : null;
  } catch {
    return null;
  }
}

/** The service account's email, which the sheet must be shared with; null when none is installed. */
export async function serviceAccountEmail(): Promise<string | null> {
  return (await readServiceAccount())?.client_email ?? null;
}

/** An access token for the service account (OAuth 2.0 JWT bearer flow), read-only Drive access. */
async function serviceAccountToken(key: ServiceAccount): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const tokenUri = key.token_uri || 'https://oauth2.googleapis.com/token';
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const unsigned = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({
    iss: key.client_email,
    scope: 'https://www.googleapis.com/auth/drive.readonly',
    aud: tokenUri,
    iat: now,
    exp: now + 3600
  })}`;
  const signature = createSign('RSA-SHA256').update(unsigned).sign(key.private_key).toString('base64url');
  const response = await fetch(tokenUri, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${unsigned}.${signature}` })
  });
  const body = (await response.json().catch(() => ({}))) as { access_token?: string; error_description?: string };
  if (!response.ok || !body.access_token) throw new Error(`Google refused the service account key: ${body.error_description || response.status}`);
  return body.access_token;
}

const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

/** Downloads the sheet as .xlsx with the service account. */
async function downloadWithServiceAccount(key: ServiceAccount, id: string): Promise<Buffer> {
  const token = await serviceAccountToken(key);
  const response = await fetch(`https://www.googleapis.com/drive/v3/files/${id}/export?mimeType=${encodeURIComponent(XLSX_TYPE)}`, {
    headers: { Authorization: `Bearer ${token}` }
  });
  if (response.status === 404 || response.status === 403) {
    throw new GoogleSignInError(`The sheet is not shared with the checker. In Google Sheets click Share and add ${key.client_email} as a Viewer.`);
  }
  if (!response.ok) throw new Error(`Downloading the sheet failed (Google answered ${response.status}).`);
  return Buffer.from(await response.arrayBuffer());
}
const SIGN_IN_TIMEOUT_MS = 10 * 60 * 1000;

/** Thrown when Google needs the user to sign in (again). */
export class GoogleSignInError extends Error {
  constructor(message = 'Google needs you to sign in. Click "Connect Google account" and sign in with an account that can open the sheet.') {
    super(message);
    this.name = 'GoogleSignInError';
  }
}

/** The spreadsheet id in a Google Sheets link, or null when it is not one. */
export function sheetId(url: string): string | null {
  const match = url.trim().match(/^https:\/\/docs\.google\.com\/spreadsheets\/d\/([a-zA-Z0-9_-]{20,})/);
  return match ? match[1] : null;
}

/** The whole workbook (every tab) as .xlsx. */
function exportUrl(id: string): string {
  return `https://docs.google.com/spreadsheets/d/${id}/export?format=xlsx`;
}

export async function googleSessionTime(): Promise<string | null> {
  return stat(GOOGLE_SESSION_FILE).then((s) => s.mtime.toISOString(), () => null);
}

/**
 * Google refuses sign-in from browsers that announce automation, so the
 * user's installed Chrome is used when there is one, without that flag.
 */
async function launchForSignIn(): Promise<Browser> {
  const options = {
    headless: false,
    ignoreDefaultArgs: ['--enable-automation'],
    args: ['--disable-blink-features=AutomationControlled']
  };
  try {
    return await chromium.launch({ ...options, channel: 'chrome' });
  } catch {
    return chromium.launch(options);
  }
}

/**
 * Opens the sheet in a visible browser for the user to sign in to Google.
 * Finishes, saving the session, once the sheet itself is showing.
 */
export async function connectGoogle(sheetUrl: string): Promise<void> {
  const id = sheetId(sheetUrl);
  if (!id) throw new Error('That is not a Google Sheets link. It should start with https://docs.google.com/spreadsheets/d/');
  const browser = await launchForSignIn();
  try {
    const context = await browser.newContext({ viewport: null });
    const page = await context.newPage();
    await page.goto(sheetUrl);
    const deadline = Date.now() + SIGN_IN_TIMEOUT_MS;
    let openChecks = 0;
    while (Date.now() < deadline) {
      if (page.isClosed()) throw new Error('The Google window was closed before signing in finished.');
      const url = new URL(page.url());
      const onSheet = url.hostname === 'docs.google.com' && url.pathname.includes(`/spreadsheets/d/${id}`);
      // The sheet's grid only renders for someone allowed to open it.
      const gridShown = onSheet && (await page.locator('#docs-editor, .grid-container, [role="grid"]').first().isVisible().catch(() => false));
      openChecks = gridShown ? openChecks + 1 : 0;
      if (openChecks >= 2) {
        await mkdir(dirname(GOOGLE_SESSION_FILE), { recursive: true });
        await context.storageState({ path: GOOGLE_SESSION_FILE });
        await chmod(GOOGLE_SESSION_FILE, 0o600);
        return;
      }
      await page.waitForTimeout(1500).catch(() => {});
    }
    throw new Error('Signing in to Google took longer than 10 minutes. Try again.');
  } finally {
    await browser.close().catch(() => {});
  }
}

/**
 * Downloads the latest copy of the sheet to `destination` (.xlsx). The file
 * is replaced only when the download really is a spreadsheet.
 */
export async function downloadSheet(sheetUrl: string, destination: string): Promise<void> {
  const id = sheetId(sheetUrl);
  if (!id) throw new Error(`The saved sheet link is not a Google Sheets link: ${sheetUrl}`);
  const key = await readServiceAccount();
  if (key) {
    const body = await downloadWithServiceAccount(key, id);
    if (!(body.length > 4 && body[0] === 0x50 && body[1] === 0x4b)) throw new Error('Google did not return a spreadsheet.');
    const temporary = `${destination}.download`;
    await writeFile(temporary, body);
    await rename(temporary, destination);
    return;
  }
  const hasSession = Boolean(await googleSessionTime());
  const context = await request.newContext(hasSession ? { storageState: GOOGLE_SESSION_FILE } : {});
  try {
    const response = await context.get(exportUrl(id), { timeout: 120_000, maxRedirects: 10 });
    const body = await response.body();
    // An .xlsx file is a zip archive, which starts with "PK". Anything else
    // is Google's sign-in or "no access" page.
    const isXlsx = body.length > 4 && body[0] === 0x50 && body[1] === 0x4b;
    if (!response.ok() || !isXlsx) {
      if ([401, 403].includes(response.status()) || /accounts\.google\.com/.test(response.url()) || !isXlsx) {
        throw new GoogleSignInError(hasSession
          ? 'Google did not let the saved account download the sheet: the sign-in has expired or that account cannot open the sheet. Click "Connect Google account" and sign in again.'
          : undefined);
      }
      throw new Error(`Downloading the sheet failed (HTTP ${response.status()}).`);
    }
    const temporary = `${destination}.download`;
    await writeFile(temporary, body);
    await rename(temporary, destination);
  } finally {
    await context.dispose();
    await rm(`${destination}.download`, { force: true });
  }
}
