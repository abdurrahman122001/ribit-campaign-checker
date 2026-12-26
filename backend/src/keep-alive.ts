// Keeps the saved Ribit login alive. Ribit uses a PHP session (PHPSESSID)
// that its server ends after a period without activity, far shorter than the
// 6 hours between automatic checks. Opening the dashboard with the session
// every few minutes counts as activity. It is one read-only page load (GET),
// with no browser.

import { readFile, writeFile } from 'node:fs/promises';
import { request } from 'playwright';
import { RIBIT_URL, SESSION_FILE } from './browser.js';

export type RibitLoginState = 'ok' | 'expired' | 'unknown';

/**
 * Opens the Ribit dashboard with the saved session. Returns 'expired' when
 * Ribit answers with its login page. Refreshed cookies are saved back.
 */
export async function touchRibitSession(): Promise<RibitLoginState> {
  let saved: string;
  try {
    saved = await readFile(SESSION_FILE, 'utf8');
  } catch {
    return 'unknown';
  }
  const context = await request.newContext({ storageState: JSON.parse(saved) });
  try {
    const response = await context.get(RIBIT_URL, { timeout: 30_000, maxRedirects: 5 });
    const onLoginPage = /\/login/i.test(new URL(response.url()).pathname) || (await response.text()).includes('client_password');
    if (onLoginPage) return 'expired';
    if (!response.ok()) return 'unknown';
    // Only write when Ribit changed a cookie, so "Logged in at" stays meaningful.
    const fresh = JSON.stringify(await context.storageState());
    if (fresh !== JSON.stringify(JSON.parse(saved))) await writeFile(SESSION_FILE, fresh, { mode: 0o600 });
    return 'ok';
  } catch {
    return 'unknown';
  } finally {
    await context.dispose();
  }
}
