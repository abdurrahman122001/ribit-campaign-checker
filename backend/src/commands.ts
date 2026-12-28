import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { dataFile } from './paths.js';
import { chromium, type BrowserContext, type Page } from 'playwright';
import {
  RIBIT_URL,
  SESSION_FILE,
  collectPage,
  isLoginPage,
  openPage,
  openSession,
  openTab,
  readSelector,
  saveSession,
  type PageSnapshot
} from './browser.js';
import { autoCompare, findNameColumn, findUrlColumn, matchColumn, type PageItem } from './automap.js';
import { compareValues, normalizeText } from './compare.js';
import { loadConfig, type Config, type FieldMapping } from './config.js';
import { writeCsv, type Row } from './csv.js';
import { readSheet, findSheetFile, SHEET_CSV, SHEET_XLSX } from './sheet.js';
import { aiEnabled, aiFindings, type AiFindings } from './ai-extract.js';
import { applyConfirmations, readConfirmations } from './confirmations.js';
import { imageFindings } from './ai-images.js';
import { downloadSheet, googleSessionTime, serviceAccountEmail } from './google-sheet.js';
import { rm } from 'node:fs/promises';
import { readBuildSheet, readValue, type BuildSheetTab } from './buildsheet.js';
import { checkTab, matchTab, searchCampaigns, type RibitCampaign, type TabLink } from './buildsheet-check.js';

export const REPORT_FILE = dataFile('report.csv');
const INSPECT_DIR = dataFile('inspect-output');

const LOGIN_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * Waits until the user has logged in: the browser is on Ribit and has shown
 * no login form for a few seconds in a row (redirects briefly show the app
 * before the login page, so one look is not enough).
 */
async function waitForLogin(page: Page, context: BrowserContext): Promise<void> {
  const deadline = Date.now() + LOGIN_TIMEOUT_MS;
  let seenLoginForm = false;
  let loggedInChecks = 0;
  while (Date.now() < deadline) {
    if (page.isClosed()) throw new Error('The login window was closed before logging in finished.');
    const onRibit = /(^|\.)ribit\.ai$/i.test(new URL(page.url()).hostname);
    const loginForm = await isLoginPage(page).catch(() => true);
    if (loginForm) seenLoginForm = true;
    loggedInChecks = onRibit && !loginForm ? loggedInChecks + 1 : 0;
    // Needs more checks when the login form was never seen (a slow redirect).
    if (loggedInChecks >= (seenLoginForm ? 3 : 6)) {
      await page.waitForLoadState('networkidle', { timeout: 10_000 }).catch(() => {});
      await saveSession(context);
      return;
    }
    await page.waitForTimeout(1000).catch(() => {});
  }
  throw new Error('Logging in took longer than 10 minutes. Try again.');
}

/**
 * Opens a visible browser for the user to log in and saves the session as
 * soon as they are in. The password is typed into Ribit only, never here.
 */
export async function interactiveLogin(): Promise<void> {
  const browser = await chromium.launch({ headless: false });
  try {
    const context = await browser.newContext({ viewport: null });
    const page = await context.newPage();
    await page.goto(RIBIT_URL);
    await waitForLogin(page, context);
  } finally {
    await browser.close().catch(() => {});
  }
}

/** "login" command. */
export async function login(): Promise<void> {
  console.log('A browser window is opening. Log in to Ribit there; it closes by itself when you are in.');
  await interactiveLogin();
  console.log(`Logged in. Session saved to ${SESSION_FILE}. Your password was not stored.`);
}

function printSnapshot(snapshot: PageSnapshot, section: string): void {
  console.log(`\n=== ${section} ===`);
  if (snapshot.headings.length) console.log(`Headings: ${snapshot.headings.join(' | ')}`);
  if (snapshot.tabs.length) {
    console.log(`Tabs: ${snapshot.tabs.map((tab) => (tab.selected ? `[${tab.name}]` : tab.name)).join(', ')}`);
  }
  if (snapshot.steps.length) {
    console.log(`Steps/links: ${snapshot.steps.map((step) => (step.current ? `[${step.name}]` : step.name)).join(', ')}`);
  }
  if (!snapshot.fields.length && !snapshot.pairs.length) {
    console.log('(no fields found)');
    return;
  }
  for (const field of snapshot.fields) {
    const label = field.label || '(no label)';
    const note = field.labelSource === 'placeholder' ? ' (label is a placeholder)' : field.labelSource === 'nearby' ? ' (label guessed from nearby text: confirm)' : '';
    const selector = field.selectors[0] ? `  selector: ${field.selectors[0]}` : '  selector: none stable, map by label';
    console.log(`  FIELD  ${label}${note}\n         value: "${field.value}"  [${field.element}${field.type ? ` ${field.type}` : ''}${field.disabled ? ', read-only' : ''}]${selector}`);
  }
  for (const pair of snapshot.pairs) {
    console.log(`  SHOWN  ${pair.label}\n         value: "${pair.value}"  [${pair.kind}]`);
  }
}

export interface InspectSection {
  section: string;
  snapshot: PageSnapshot;
}

export interface InspectResult {
  url: string;
  title: string;
  sections: InspectSection[];
  skipped: string[];
  blockedRequests: string[];
  allowedPosts: string[];
  outFile: string;
}

// Step links are only followed when they lead to a sub-page of the campaign,
// and never when they log out.
function isCampaignSubPage(href: string, campaignUrl: string): boolean {
  const target = new URL(href);
  const campaign = new URL(campaignUrl);
  if (target.origin !== campaign.origin || /log-?out|sign-?out/i.test(target.pathname)) return false;
  const base = campaign.pathname.replace(/\/$/, '');
  return target.pathname !== campaign.pathname && target.pathname.startsWith(`${base}/`);
}

/**
 * Reads every tab and sub-page of the campaign open in `page`: tabs are
 * clicked (role="tab" only), sub-pages are visited by address.
 */
async function collectSections(page: Page, url: string): Promise<{ main: PageSnapshot; sections: InspectSection[]; skipped: string[] }> {
  const sections: InspectSection[] = [];
  const skipped: string[] = [];

  const main = await collectPage(page);
  const selectedTab = main.tabs.find((tab) => tab.selected)?.name;
  sections.push({ section: selectedTab ? `Tab: ${selectedTab}` : 'Page', snapshot: main });

  for (const tab of main.tabs.filter((t) => !t.selected && t.name)) {
    try {
      await openTab(page, tab.name);
      sections.push({ section: `Tab: ${tab.name}`, snapshot: await collectPage(page) });
    } catch (error) {
      skipped.push(`Tab "${tab.name}": ${(error as Error).message}`);
    }
  }

  // Wizard steps that are links are visited by address, so nothing is clicked.
  const stepLinks = main.steps.filter((step) => step.href && !step.current && isCampaignSubPage(step.href, url));
  for (const step of stepLinks) {
    await openPage(page, step.href!);
    sections.push({ section: `Step: ${step.name} (${step.href})`, snapshot: await collectPage(page) });
  }
  return { main, sections, skipped };
}

/** Every label, field and value on a campaign page, tab by tab. */
export async function inspectCampaign(url: string, { headed = false } = {}): Promise<InspectResult> {
  if (!/^https?:\/\//.test(url)) throw new Error('Give the full campaign URL, starting with https://');
  const session = await openSession({ headless: !headed });
  try {
    const { page } = session;
    await openPage(page, url);
    const { main, sections, skipped } = await collectSections(page, url);

    await mkdir(INSPECT_DIR, { recursive: true });
    const outFile = resolve(INSPECT_DIR, `${new URL(url).pathname.replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '') || 'page'}.json`);
    const result: InspectResult = {
      url,
      title: main.title,
      sections,
      skipped,
      blockedRequests: session.blockedRequests,
      allowedPosts: session.allowedPosts,
      outFile
    };
    await writeFile(outFile, JSON.stringify(result, null, 2));
    return result;
  } finally {
    await session.close();
  }
}

/** "inspect" command: prints what inspectCampaign found. */
export async function inspect(url: string, options: { headed?: boolean } = {}): Promise<void> {
  const result = await inspectCampaign(url, options);
  console.log(`Campaign page: ${result.title}\n${result.url}`);
  result.sections.forEach(({ section, snapshot }) => printSnapshot(snapshot, section));
  result.skipped.forEach((message) => console.warn(`Skipped ${message}`));
  console.log(`\nFull details saved to ${result.outFile}`);
  if (result.blockedRequests.length) {
    console.log(`Blocked ${result.blockedRequests.length} write request(s) from the page (listed in that file).`);
  }
}

// NOT CONFIRMED: Ribit has it but the build sheet does not, so it cannot be
// confirmed (not wrong); CONFIRMED: someone confirmed it on the dashboard and
// said where it came from. INFO: a sheet item with no matching Ribit field.
export type Status = 'OK' | 'WRONG' | 'FIELD NOT FOUND' | 'NOT CONFIRMED' | 'CONFIRMED' | 'ERROR' | 'INFO';
export type ReportRow = [campaign: string, field: string, sheetValue: string, ribitValue: string, status: Status, note: string];

/** Finds a mapped field's value on the page, or undefined when it is not there. */
async function readField(page: Page, field: FieldMapping, snapshot: PageSnapshot): Promise<{ value?: string; note: string }> {
  if (field.selector) {
    const result = await readSelector(page, field.selector);
    if (!result.found) return { note: `selector ${field.selector} matched nothing` };
    return { value: result.value ?? '', note: result.count > 1 ? `selector matched ${result.count} elements, used the first` : '' };
  }
  const wanted = normalizeText(field.label!);
  const candidates = [
    ...snapshot.fields.filter((f) => normalizeText(f.label) === wanted).map((f) => f.value),
    ...snapshot.pairs.filter((p) => normalizeText(p.label) === wanted).map((p) => p.value)
  ];
  const index = field.labelIndex ?? 0;
  if (candidates.length <= index) return { note: `no field labelled "${field.label}"` };
  return { value: candidates[index], note: candidates.length > 1 && field.labelIndex === undefined ? `${candidates.length} fields share this label, used the first` : '' };
}

async function checkCampaign(page: Page, config: Config, name: string, url: string, row: Row): Promise<ReportRow[]> {
  await openPage(page, url, config.waitForSelector || undefined);
  const base = await collectPage(page);
  const rows: ReportRow[] = [];
  let shownSection = '';

  for (const field of config.fields) {
    let sheetValue = '';
    try {
      sheetValue = row[field.column] ?? '';
      // Open the field's tab or step, unless it is already showing.
      let snapshot = base;
      const section = field.step ? `step:${field.step}` : field.tab ? `tab:${field.tab}` : '';
      if (section && section !== shownSection) {
        if (field.step) {
          const step = base.steps.find((s) => normalizeText(s.name) === normalizeText(field.step!));
          if (!step?.href) throw new Error(`step link "${field.step}" not found`);
          await openPage(page, step.href, config.waitForSelector || undefined);
        } else {
          if (shownSection.startsWith('step:')) await openPage(page, url, config.waitForSelector || undefined);
          await openTab(page, field.tab!);
        }
        shownSection = section;
      }
      if (section) snapshot = await collectPage(page);

      const { value, note } = await readField(page, field, snapshot);
      if (value === undefined) {
        rows.push([name, field.column, sheetValue, '', 'FIELD NOT FOUND', note]);
        continue;
      }
      const result = compareValues(sheetValue, value, {
        type: field.type ?? 'text',
        tolerance: config.numberTolerance,
        decimalSeparator: config.decimalSeparator,
        sheetDateOrder: config.dateOrder.sheet,
        ribitDateOrder: config.dateOrder.ribit
      });
      rows.push([name, field.column, sheetValue, value, result.match ? 'OK' : 'WRONG', [result.problem, note].filter(Boolean).join('; ')]);
    } catch (error) {
      if ((error as Error).name === 'LoginExpiredError') throw error;
      rows.push([name, field.column, sheetValue, '', 'ERROR', (error as Error).message]);
    }
  }
  return rows;
}

/**
 * Checks one campaign without a saved mapping: every sheet column is matched
 * to the Ribit field with the same (or nearly the same) name.
 */
async function autoCheckCampaign(page: Page, config: Config, name: string, url: string, row: Row, columns: string[], skip: Set<string>, nameColumn: string | null): Promise<ReportRow[]> {
  await openPage(page, url, config.waitForSelector || undefined);
  const { sections } = await collectSections(page, url);
  const items: PageItem[] = sections.flatMap(({ section, snapshot }) => [
    ...snapshot.fields.map((field) => ({ label: field.label, value: field.value, section })),
    ...snapshot.pairs.map((pair) => ({ label: pair.label, value: pair.value, section }))
  ]);
  if (!items.some((item) => item.label)) {
    return [[name, '', '', '', 'ERROR', 'no fields could be read on the campaign page']];
  }

  const rows: ReportRow[] = [];
  for (const column of columns) {
    if (skip.has(column)) continue;
    const sheetValue = row[column] ?? '';
    const match = matchColumn(column, items);
    if (!match) {
      // The name only identifies the row; an empty cell has nothing to verify.
      if (column !== nameColumn && sheetValue.trim()) {
        rows.push([name, column, sheetValue, '', 'FIELD NOT FOUND', 'no field with this name on the Ribit campaign page']);
      }
      continue;
    }
    const result = autoCompare(sheetValue, match.item.value, {
      tolerance: config.numberTolerance,
      decimalSeparator: config.decimalSeparator,
      sheetDateOrder: config.dateOrder.sheet,
      ribitDateOrder: config.dateOrder.ribit
    });
    const where = match.item.section === 'Page' ? '' : ` on ${match.item.section.replace(/ \(https?:.*\)$/, '')}`;
    const notes = [
      `Ribit field "${match.item.label}"${where}`,
      match.how === 'same name' ? '' : `matched by ${match.how}`,
      match.alternatives ? `${match.alternatives + 1} fields had this name, used the first` : ''
    ];
    rows.push([name, column, sheetValue, match.item.value, result.match ? 'OK' : 'WRONG', notes.filter(Boolean).join('; ')]);
  }
  return rows;
}

export interface CheckProgress {
  done: number;
  total: number;
  current: string;
}

export interface CheckResult {
  rows: ReportRow[];
  counts: Record<string, number>;
  blockedRequests: number;
  /** Sheet tabs or rows with no campaign in Ribit: not checked. */
  skipped: SkippedEntry[];
}

/**
 * Ribit is what is checked: a sheet tab or row whose campaign does not exist
 * in Ribit is skipped (not reported as a problem) and listed here.
 */
export interface SkippedEntry {
  name: string;
  reason: string;
}

export const SKIPPED_FILE = dataFile('skipped.json');

export async function readSkipped(): Promise<SkippedEntry[]> {
  try {
    return JSON.parse(await readFile(SKIPPED_FILE, 'utf8'));
  } catch {
    return [];
  }
}

async function writeSkipped(skipped: SkippedEntry[]): Promise<void> {
  await writeFile(SKIPPED_FILE, JSON.stringify(skipped, null, 2));
}

/**
 * What the AI finds in a tab: unlabelled cells (ai-extract) and email or
 * mailer images (ai-images). Scripts it finds are added to the tab's scripts
 * when the rules found none of that kind.
 */
async function gatherAiFindings(tab: BuildSheetTab): Promise<AiFindings> {
  const [cells, images] = await Promise.all([aiFindings(tab), imageFindings(tab)]);
  for (const script of cells.scripts) {
    if (!tab.scripts.some((s) => s.kind === script.kind)) tab.scripts.push({ kind: script.kind, text: script.value, aiCell: script.cell });
  }
  return {
    ...cells,
    // Brand and event name only from the campaign's own designs: a name in
    // some other cell (a heading, the fine print) is not an instruction.
    brand: images.brand,
    eventName: images.eventName,
    email: images.email,
    offers: [...cells.offers, ...images.offers],
    // Slogans printed on a design are decoration, not copy Ribit must repeat.
    taglines: cells.taglines,
    eventDates: [...cells.eventDates, ...images.eventDates]
  };
}

/**
 * Checks a build-sheet workbook Ribit-first: the campaigns are read from
 * Ribit (for every dealer named in the sheet), and each one is compared
 * with its build sheet tab. Ribit is the source of truth, so sheet tabs
 * without a Ribit campaign are left out, and a Ribit campaign without a
 * tab is reported.
 */
async function runBuildSheetCheck(tabs: BuildSheetTab[], config: Config, campaignName: string | undefined, onProgress?: (progress: CheckProgress) => void): Promise<CheckResult> {
  const report: ReportRow[] = [];
  // Ribit campaign label -> the tab it was compared with (report columns).
  const links = new Map<string, TabLink>();
  const session = await openSession();
  try {
    // 1. The campaigns in Ribit, for every dealer the sheet names.
    onProgress?.({ done: 0, total: 0, current: 'Reading campaigns from Ribit' });
    const dealers = [...new Set(tabs.map((tab) => readValue(tab, { right: 'Dealer Name' })).filter(Boolean))];
    const byDealer = new Map<string, RibitCampaign[]>();
    const campaigns: RibitCampaign[] = [];
    for (const dealer of dealers) {
      const found = await searchCampaigns(session.page, dealer);
      byDealer.set(normalizeText(dealer), found);
      for (const campaign of found) if (!campaigns.some((c) => c.url === campaign.url)) campaigns.push(campaign);
    }

    // 2. Each Ribit campaign's build sheet tab.
    const tabsFor = new Map<string, { tab: BuildSheetTab; how: string }[]>();
    const pin = (url: string, tab: BuildSheetTab, how: string) => tabsFor.set(url, [...(tabsFor.get(url) ?? []), { tab, how }]);
    for (const tab of tabs) {
      const linked = config.campaignLinks?.[tab.name];
      if (linked) {
        if (!campaigns.some((c) => c.url === linked)) campaigns.push({ name: tab.name, master: '', created: '', url: linked });
        pin(linked, tab, 'linked in field-mapping.json');
        continue;
      }
      const dealer = readValue(tab, { right: 'Dealer Name' });
      const match = dealer ? matchTab(tab, byDealer.get(normalizeText(dealer)) ?? []) : null;
      if (match?.campaign) pin(match.campaign.url, tab, match.how ?? 'matched');
    }

    // 3. Check every Ribit campaign (or the one asked for).
    const wanted = campaignName ? normalizeText(campaignName) : '';
    const selected = wanted
      ? campaigns.filter((c) => normalizeText(c.name).includes(wanted) || (tabsFor.get(c.url) ?? []).some(({ tab }) => normalizeText(tab.name) === wanted))
      : campaigns;
    if (!selected.length) throw new Error(campaignName ? `No Ribit campaign called "${campaignName}".` : 'Ribit has no campaigns for the dealers in this sheet.');

    for (const [i, campaign] of selected.entries()) {
      const label = campaign.name;
      onProgress?.({ done: i, total: selected.length, current: label });
      const matches = tabsFor.get(campaign.url) ?? [];
      try {
        if (!matches.length) {
          links.set(label, { title: campaign.name, how: '', url: campaign.url, tab: '' });
          report.push([label, 'Build sheet tab', '', campaign.name, 'NOT CONFIRMED', 'this Ribit campaign has no tab in the build sheet, so nothing in it is confirmed yet (link one under "campaignLinks" in field-mapping.json if its tab has an unusual name)']);
          continue;
        }
        if (matches.length > 1) {
          links.set(label, { title: campaign.name, how: '', url: campaign.url, tab: '' });
          report.push([label, 'Build sheet tab', matches.map((m) => m.tab.name).join(', '), campaign.name, 'ERROR', `${matches.length} build sheet tabs match this Ribit campaign; link the right one under "campaignLinks" in field-mapping.json`]);
          continue;
        }
        const { tab, how } = matches[0];
        if (aiEnabled() && !tab.ai) {
          onProgress?.({ done: i, total: selected.length, current: `${label} (AI is reading the sheet tab and its images)` });
          tab.ai = await gatherAiFindings(tab);
        }
        const result = await checkTab(session.page, config, tab, campaign.url, label, how);
        links.set(label, result.link);
        report.push(...result.rows);
      } catch (error) {
        if ((error as Error).name === 'LoginExpiredError') {
          await writeReport(report, links);
          throw error;
        }
        report.push([label, '', '', '', 'ERROR', (error as Error).message]);
      }
    }
    onProgress?.({ done: selected.length, total: selected.length, current: '' });
  } finally {
    await session.close();
  }
  // Items someone already confirmed on the dashboard (for this exact content).
  const confirmed = applyConfirmations(report, (campaign) => links.get(campaign)?.url ?? '', await readConfirmations());
  report.splice(0, report.length, ...confirmed);
  await writeReport(report, links);
  // Sheet tabs without a Ribit campaign are not part of the check at all.
  await writeSkipped([]);
  const counts = report.reduce<Record<string, number>>((acc, row) => ({ ...acc, [row[4]]: (acc[row[4]] ?? 0) + 1 }), {});
  return { rows: report, counts, blockedRequests: session.blockedRequests.length, skipped: [] };
}

/** Checks one campaign by name, or every campaign in the sheet, and writes report.csv. */
export async function runCheck(campaignName?: string, onProgress?: (progress: CheckProgress) => void): Promise<CheckResult> {
  const config = await loadConfig();
  // A linked Google Sheet is downloaded fresh, so the check uses the latest
  // copy. Until Google access is set up, an uploaded copy is used instead.
  const googleAccess = Boolean((await serviceAccountEmail()) || (await googleSessionTime()));
  if (config.googleSheetUrl && (googleAccess || !(await findSheetFile()))) {
    onProgress?.({ done: 0, total: 0, current: 'Downloading the latest sheet from Google' });
    await downloadSheet(config.googleSheetUrl, SHEET_XLSX);
    await rm(SHEET_CSV, { force: true });
  }
  // Build sheets (one tab per campaign) are checked tab by tab.
  if ((await findSheetFile()) === SHEET_XLSX) {
    const tabs = await readBuildSheet(SHEET_XLSX);
    if (tabs) return runBuildSheetCheck(tabs, config, campaignName, onProgress);
  }
  const { file, columns, rows, links } = await readSheet(config.worksheet || undefined);
  const urlColumn = findUrlColumn(columns, rows, links, config.urlColumn);
  if (!urlColumn) {
    throw new Error(`No column with Ribit campaign links found in ${file}. Add a "Campaign URL" column with each campaign's https://app.ribit.ai/... address.`);
  }
  const nameColumn = findNameColumn(columns, urlColumn, config.campaignNameColumn);
  const missing = config.fields.map((f) => f.column).filter((column) => !columns.includes(column));
  if (missing.length) {
    throw new Error(`${file} has no column named: ${[...new Set(missing)].map((c) => `"${c}"`).join(', ')}\nColumns in the file: ${columns.map((c) => `"${c}"`).join(', ')}`);
  }
  // Without a saved mapping, columns are matched to fields by name.
  const autoMode = config.fields.length === 0;
  const skip = new Set([urlColumn, ...(config.ignoredColumns ?? [])]);
  const nameOf = (row: Row) => (nameColumn ? row[nameColumn] ?? '' : '');

  const selected = campaignName
    ? rows.filter((row) => normalizeText(nameOf(row)) === normalizeText(campaignName))
    : rows.filter((row, i) => normalizeText(nameOf(row)) || normalizeText(row[urlColumn] ?? '') || links[i]?.[urlColumn]);
  if (!selected.length) {
    throw new Error(campaignName ? `No campaign named "${campaignName}" in ${file}.` : `${file} has no campaigns.`);
  }

  const report: ReportRow[] = [];
  const skipped: SkippedEntry[] = [];
  const session = await openSession();
  try {
    for (const [i, row] of selected.entries()) {
      const name = nameOf(row).trim() || `(campaign ${rows.indexOf(row) + 1})`;
      // A URL cell can be a link with other display text ("Open").
      const cellUrl = row[urlColumn]?.trim() ?? '';
      const url = /^https?:\/\//.test(cellUrl) ? cellUrl : (links[rows.indexOf(row)]?.[urlColumn] ?? cellUrl);
      onProgress?.({ done: i, total: selected.length, current: name });
      if (!/^https?:\/\//.test(url)) {
        // No Ribit link: no campaign in Ribit to check.
        skipped.push({ name, reason: 'no Ribit campaign link in the sheet' });
        continue;
      }
      try {
        report.push(...(autoMode
          ? await autoCheckCampaign(session.page, config, name, url, row, columns, skip, nameColumn)
          : await checkCampaign(session.page, config, name, url, row)));
      } catch (error) {
        if ((error as Error).name === 'LoginExpiredError') {
          // Keep what was checked so far, then stop.
          await writeReport(report);
          throw error;
        }
        report.push([name, '', '', '', 'ERROR', (error as Error).message]);
      }
    }
  } finally {
    await session.close();
  }

  await writeReport(report);
  onProgress?.({ done: selected.length, total: selected.length, current: '' });
  const counts = report.reduce<Record<string, number>>((acc, row) => ({ ...acc, [row[4]]: (acc[row[4]] ?? 0) + 1 }), {});
  await writeSkipped(skipped);
  return { rows: report, counts, blockedRequests: session.blockedRequests.length, skipped };
}

/** "check" command: runs the check and prints progress and totals. */
export async function check(campaignName?: string): Promise<void> {
  const result = await runCheck(campaignName, ({ done, total, current }) => {
    if (current) console.log(`[${done + 1}/${total}] ${current}`);
  });
  console.log(`\nReport written to ${REPORT_FILE}`);
  console.log(Object.entries(result.counts).map(([status, count]) => `${status}: ${count}`).join('  '));
  for (const entry of result.skipped) console.log(`Not in Ribit, not checked: ${entry.name} (${entry.reason})`);
  if (result.blockedRequests) console.log(`Blocked ${result.blockedRequests} write request(s) from the page.`);
}

/**
 * Writes report.csv. For build sheets, two extra columns say which Ribit
 * campaign each tab was compared with; that is not a field, so it never
 * appears as a row (or counts as a correct value).
 */
async function writeReport(report: ReportRow[], links?: Map<string, TabLink>): Promise<void> {
  if (!links) {
    await writeCsv(REPORT_FILE, ['Campaign', 'Field', 'Sheet value', 'Ribit value', 'Status', 'Note'], report);
    return;
  }
  await writeCsv(
    REPORT_FILE,
    ['Campaign', 'Sheet tab', 'Ribit link', 'Field', 'Sheet value', 'Ribit value', 'Status', 'Note'],
    report.map(([campaign, ...rest]) => {
      const link = links.get(campaign);
      return [campaign, link?.tab ? `${link.tab}${link.how ? ` (${link.how})` : ''}` : '', link?.url ?? '', ...rest];
    })
  );
}
