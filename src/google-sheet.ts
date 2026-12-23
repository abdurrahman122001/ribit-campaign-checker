// Downloads the campaign sheet straight from Google Sheets, so it never has
// to be uploaded by hand. The sheet is private, so the download uses a Google
// session the user creates once by signing in to Google in a visible browser.
// Only the sheet's export link is ever requested; nothing in Google is changed.

import { chmod, mkdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, request, type Browser } from 'playwright';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const GOOGLE_SESSION_FILE = resolve(ROOT, '.auth', 'google-session.json');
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
