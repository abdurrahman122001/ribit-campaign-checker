import { chmod, mkdir, readFile, stat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AUTH_DIR } from './paths.js';
import { chromium, type Browser, type BrowserContext, type Locator, type Page } from 'playwright';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const SESSION_FILE = resolve(AUTH_DIR, 'ribit-session.json');
export const RIBIT_URL = 'https://app.ribit.ai';

/** Thrown when the saved session no longer logs in. */
export class LoginExpiredError extends Error {
  constructor(message = 'Your Ribit login has expired or is missing. Log in to Ribit again (in the app, or with "npm run login").') {
    super(message);
    this.name = 'LoginExpiredError';
  }
}

// Words on buttons and links that change data. Nothing matching these is ever
// clicked, whatever the caller asks for.
const DANGEROUS_ACTION = /\b(save|submit|launch|send|delete|remove|publish|activate|pause|resume|archive|duplicate|confirm|apply|update|create|pay|approve|start|stop|discard|cancel campaign)\b/i;

// Requests that change data on the server. PUT, PATCH and DELETE never read
// anything, and a GraphQL mutation is a write sent as POST. They are blocked
// at the network layer so no click or script on the page can save changes.
const WRITE_METHODS = new Set(['PUT', 'PATCH', 'DELETE']);
const GRAPHQL_MUTATION = /"query"\s*:\s*"\s*mutation\b|^\s*mutation\b/;

export interface Session {
  browser: Browser;
  context: BrowserContext;
  page: Page;
  /** Write requests that were blocked, for reporting. */
  blockedRequests: string[];
  /** POST requests that were allowed (reads sent as POST), for reviewing. */
  allowedPosts: string[];
  close(): Promise<void>;
}

export async function guardWrites(context: BrowserContext, blocked: string[], allowedPosts: string[]): Promise<void> {
  await context.route('**/*', async (route) => {
    const request = route.request();
    const method = request.method();
    const body = request.postData() || '';
    if (WRITE_METHODS.has(method) || (method === 'POST' && GRAPHQL_MUTATION.test(body))) {
      blocked.push(`${method} ${request.url()}`);
      await route.abort('blockedbyclient');
      return;
    }
    if (method === 'POST') allowedPosts.push(request.url());
    await route.continue();
  });
}

/** Opens a browser with the saved Ribit session, with writes blocked. */
export async function openSession({ headless = true } = {}): Promise<Session> {
  try {
    await stat(SESSION_FILE);
  } catch {
    throw new LoginExpiredError('No saved Ribit login found. Run "npm run login" first.');
  }
  const browser = await chromium.launch({ headless });
  const context = await browser.newContext({ storageState: SESSION_FILE, viewport: { width: 1440, height: 1000 } });
  const blockedRequests: string[] = [];
  const allowedPosts: string[] = [];
  await guardWrites(context, blockedRequests, allowedPosts);
  const page = await context.newPage();
  return {
    browser,
    context,
    page,
    blockedRequests,
    allowedPosts,
    close: () => browser.close()
  };
}

/** True when the page is a login screen rather than the app. */
async function isLoginPage(page: Page): Promise<boolean> {
  if (/\/(login|log-in|signin|sign-in|auth|sso)\b/i.test(new URL(page.url()).pathname)) return true;
  return page.locator('input[type="password"]').first().isVisible().catch(() => false);
}

/**
 * Opens a Ribit page and waits for the app to render it. Throws
 * LoginExpiredError when Ribit sends the browser to its login screen.
 */
export async function openPage(page: Page, url: string, waitForSelector?: string): Promise<void> {
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60_000 });
  // Single-page apps keep loading data after the document is ready.
  await page.waitForLoadState('networkidle', { timeout: 20_000 }).catch(() => {});
  if (await isLoginPage(page)) {
    // Logged for diagnosis: which page Ribit showed instead of the one asked for.
    console.warn(`Ribit showed its login page for ${url} (landed on ${page.url()})`);
    throw new LoginExpiredError();
  }
  if (waitForSelector) {
    await page.waitForSelector(waitForSelector, { timeout: 30_000 });
  }
}

/**
 * Clicks a tab to show its fields. Only elements with role="tab" are clicked,
 * and never one whose text looks like an action that changes data.
 */
export async function openTab(page: Page, tabName: string): Promise<void> {
  const tab: Locator = page.getByRole('tab', { name: tabName, exact: true }).first();
  if (!(await tab.count())) throw new Error(`Tab "${tabName}" not found on ${page.url()}`);
  await clickReadOnly(tab, tabName);
}

async function clickReadOnly(target: Locator, description: string): Promise<void> {
  const text = (await target.innerText().catch(() => '')).trim();
  if (DANGEROUS_ACTION.test(text) || DANGEROUS_ACTION.test(description)) {
    throw new Error(`Refusing to click "${text || description}": it looks like an action that changes data.`);
  }
  if ((await target.getAttribute('type')) === 'submit') {
    throw new Error(`Refusing to click "${text || description}": it is a submit button.`);
  }
  await target.click();
  await target.page().waitForLoadState('networkidle', { timeout: 10_000 }).catch(() => {});
}

export interface PageField {
  label: string;
  labelSource: string;
  value: string;
  element: string;
  type: string;
  disabled: boolean;
  selectors: string[];
}

export interface PagePair {
  label: string;
  value: string;
  kind: string;
}

export interface PageSnapshot {
  url: string;
  title: string;
  headings: string[];
  fields: PageField[];
  pairs: PagePair[];
  tabs: { name: string; selected: boolean }[];
  steps: { name: string; current: boolean; href: string | null }[];
}

let readPageSource: string | undefined;

async function pageScript(): Promise<string> {
  readPageSource ??= await readFile(resolve(ROOT, 'src', 'browser', 'read-page.js'), 'utf8');
  // Drop the leading comment so the source is a single function expression.
  return readPageSource.replace(/^(\s*\/\/.*\n)+/, '');
}

/** Every field, label/value pair, tab and step currently on the page. */
export async function collectPage(page: Page): Promise<PageSnapshot> {
  const script = await pageScript();
  return page.evaluate(`(${script})(${JSON.stringify({ mode: 'collect' })})`) as Promise<PageSnapshot>;
}

/** The displayed value of the element matching a CSS selector. */
export async function readSelector(page: Page, selector: string): Promise<{ found: boolean; count: number; value?: string }> {
  const script = await pageScript();
  return page.evaluate(`(${script})(${JSON.stringify({ mode: 'read', selector })})`) as Promise<{ found: boolean; count: number; value?: string }>;
}

/** Saves the logged-in browser state, readable only by this user. */
export async function saveSession(context: BrowserContext): Promise<void> {
  await mkdir(dirname(SESSION_FILE), { recursive: true });
  await context.storageState({ path: SESSION_FILE });
  await chmod(SESSION_FILE, 0o600);
}

export { isLoginPage };
