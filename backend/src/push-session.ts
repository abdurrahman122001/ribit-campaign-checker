// "npm run push-session -- ribit|google": logs in on this computer (which has
// a screen) and sends the saved browser session to the deployed server,
// which cannot show a login window itself. Passwords are typed into Ribit or
// Google only; what is sent is the session, over HTTPS, after signing in to
// the server with the app password.

import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline/promises';
import { SESSION_FILE } from './browser.js';
import { interactiveLogin } from './commands.js';
import { readConfigFile } from './config.js';
import { GOOGLE_SESSION_FILE, connectGoogle } from './google-sheet.js';

async function ask(question: string): Promise<string> {
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await prompt.question(question)).trim();
  } finally {
    prompt.close();
  }
}

async function call<T>(url: string, init: RequestInit): Promise<T> {
  const response = await fetch(url, init);
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`${response.status}: ${body.error || response.statusText}`);
  return body as T;
}

export async function pushSession(kind: string, options: { server?: string }): Promise<void> {
  if (kind !== 'ribit' && kind !== 'google') throw new Error('Say which session: npm run push-session -- ribit   (or google)');
  const server = (options.server || process.env.REMOTE_URL || (await ask('Server address (e.g. https://159-223-190-191.sslip.io): '))).replace(/\/$/, '');
  const password = process.env.REMOTE_PASSWORD || (await ask('App password: '));

  const { token } = await call<{ token: string }>(`${server}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password })
  });
  const auth = { Authorization: `Bearer ${token}` };

  if (kind === 'ribit') {
    console.log('A browser window is opening. Log in to Ribit there; it closes by itself when you are in.');
    await interactiveLogin();
  } else {
    // The sheet link saved on the server, else the one on this computer.
    const status = await call<{ googleSheetUrl: string | null }>(`${server}/api/status`, { headers: auth });
    const sheetUrl = status.googleSheetUrl || (await readConfigFile().catch(() => null))?.googleSheetUrl;
    if (!sheetUrl) throw new Error('Save the Google Sheets link in the app first.');
    console.log('A browser window is opening on the sheet. Sign in to Google there; it closes by itself once the sheet shows.');
    await connectGoogle(sheetUrl);
  }

  const session = await readFile(kind === 'ribit' ? SESSION_FILE : GOOGLE_SESSION_FILE, 'utf8');
  const result = await call<{ checking: boolean }>(`${server}/api/session/${kind}`, {
    method: 'PUT',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: session
  });
  console.log(`${kind === 'ribit' ? 'Ribit' : 'Google'} session sent to ${server}.${result.checking ? ' Every campaign is being checked now.' : ''}`);
}
