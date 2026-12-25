// Logs in to Ribit with an email and password typed into the app, for a
// server that cannot show Ribit's login page to the user. The password is
// typed into Ribit's own form in an invisible browser and is never saved or
// logged; only the resulting session is kept (like "npm run login" does).
//
// If Ribit asks for a verification code after the password, the browser
// waits (up to 5 minutes) for the code to be entered in the app.

import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import { RIBIT_URL, isLoginPage, saveSession } from './browser.js';

const CODE_WAIT_MS = 5 * 60 * 1000;
const STEP_TIMEOUT_MS = 30_000;

export type LoginResult = { status: 'logged-in' } | { status: 'needs-code'; message: string };

/** A login waiting for its verification code. */
let pending: { browser: Browser; context: BrowserContext; page: Page; timer: NodeJS.Timeout } | null = null;

async function closePending(): Promise<void> {
  if (!pending) return;
  clearTimeout(pending.timer);
  await pending.browser.close().catch(() => {});
  pending = null;
}

/** A visible text box for a one-time code, if the page shows one. */
async function codeInput(page: Page) {
  const candidates = page.locator('input:visible').filter({ hasNot: page.locator('[type="password"], [type="hidden"], [type="checkbox"]') });
  for (const input of await candidates.all()) {
    const attributes = [await input.getAttribute('name'), await input.getAttribute('id'), await input.getAttribute('placeholder'), await input.getAttribute('autocomplete')].join(' ');
    if (/otp|code|verif|token|one-time|2fa|mfa/i.test(attributes)) return input;
  }
  return null;
}

/** Ribit's error message after a failed login, when it shows one. */
async function loginError(page: Page): Promise<string> {
  const text = await page.locator('.alert:visible, .error:visible, .invalid-feedback:visible, .text-danger:visible, .toast:visible, [role="alert"]:visible')
    .allInnerTexts().catch(() => []);
  return text.map((t) => t.trim()).filter(Boolean).join(' ').slice(0, 200);
}

/** Waits until the browser has left the login page, a code is asked for, or time runs out. */
async function waitForOutcome(page: Page): Promise<'logged-in' | 'needs-code' | 'still-on-login'> {
  const deadline = Date.now() + STEP_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await page.waitForTimeout(1000);
    if (await codeInput(page)) return 'needs-code';
    if (!(await isLoginPage(page).catch(() => true))) {
      await page.waitForLoadState('networkidle', { timeout: 10_000 }).catch(() => {});
      return 'logged-in';
    }
  }
  return 'still-on-login';
}

async function finish(context: BrowserContext, page: Page, outcome: Awaited<ReturnType<typeof waitForOutcome>>, browser: Browser): Promise<LoginResult> {
  if (outcome === 'logged-in') {
    await saveSession(context);
    await browser.close().catch(() => {});
    return { status: 'logged-in' };
  }
  if (outcome === 'needs-code') {
    pending = { browser, context, page, timer: setTimeout(() => void closePending(), CODE_WAIT_MS) };
    return { status: 'needs-code', message: 'Ribit sent a verification code. Enter it to finish logging in.' };
  }
  const message = await loginError(page);
  await browser.close().catch(() => {});
  throw new Error(message
    ? `Ribit did not accept the login: ${message}`
    : 'Ribit did not accept the login. Check the email and password. If they are right, Ribit\'s robot check may have blocked the server; then log in from a computer with "npm run push-session -- ribit".');
}

/** Logs in with an email and password. The password is not kept anywhere. */
export async function loginWithPassword(email: string, password: string): Promise<LoginResult> {
  if (!email.trim() || !password) throw new Error('Enter the Ribit email and password.');
  await closePending();
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();
    await page.goto(RIBIT_URL, { waitUntil: 'networkidle', timeout: 60_000 });
    if (!(await isLoginPage(page))) {
      // Already logged in (should not happen with a fresh browser).
      return finish(context, page, 'logged-in', browser);
    }
    await page.locator('#client_email, input[name="client_email"], input[type="email"]').first().fill(email.trim());
    await page.locator('#client_password, input[name="client_password"], input[type="password"]').first().fill(password);
    await page.locator('#startedbtn, button:has-text("Login"), button[type="submit"]').first().click();
    return finish(context, page, await waitForOutcome(page), browser);
  } catch (error) {
    if (!pending) await browser.close().catch(() => {});
    throw error;
  }
}

/** Finishes a login that is waiting for its verification code. */
export async function submitCode(code: string): Promise<LoginResult> {
  if (!pending) throw new Error('No login is waiting for a code. Log in again.');
  const { browser, context, page, timer } = pending;
  clearTimeout(timer);
  pending = null;
  try {
    const input = await codeInput(page);
    if (!input) throw new Error('The code box is no longer on the Ribit page. Log in again.');
    await input.fill(code.trim());
    const submit = page.locator('button[type="submit"]:visible, button:visible:has-text("Verify"), button:visible:has-text("Submit"), button:visible:has-text("Continue"), button:visible:has-text("Login")').first();
    if (await submit.count()) await submit.click();
    else await input.press('Enter');
    return finish(context, page, await waitForOutcome(page), browser);
  } catch (error) {
    await browser.close().catch(() => {});
    throw error;
  }
}
