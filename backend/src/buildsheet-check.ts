// Checks a build-sheet workbook (one tab per campaign) against Ribit: each
// tab is linked to its Ribit campaign through the campaigns list, then the
// tab's values are compared with that campaign's details page.

import type { Page } from 'playwright';
import { openPage } from './browser.js';
import { isPlaceholder, readRawValue, readValue, type BuildSheetTab, type SheetSource } from './buildsheet.js';
import { compareValues, normalizeText, type FieldType } from './compare.js';
import type { Config } from './config.js';
import { checkMessages } from './content-check.js';

const CAMPAIGNS_URL = 'https://app.ribit.ai/campaigns';

/**
 * Build-sheet fields and where Ribit's details page shows them. The Ribit
 * side is "Section > Label" as printed on view-campaign-details pages.
 */
// Campaign Name is not compared or shown: it is only used to find the tab's
// Ribit campaign (see matchTab).
// A Ribit side ending in "*" matches the label by its start: Ribit writes
// "Monday (30)", with the drops per interval in brackets. Days with no drops
// are left off Ribit's page, so a missing day counts as empty (not scheduled).
const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

// "Drops per Interval" is written "30 / 10 mins" in the sheet: drops, then
// the interval. Ribit shows the drops in brackets after each day and the
// interval as "Interval: 10 Minutes".
const firstNumber = (value: string) => value.match(/\d+(?:\.\d+)?/)?.[0] ?? '';
const dropsPart = (index: 0 | 1) => (value: string) => firstNumber(value.split('/')[index] ?? '');

export const BUILD_SHEET_FIELDS: {
  name: string;
  sheet: SheetSource;
  ribit: string;
  type: FieldType;
  emptyWhenMissing?: boolean;
  /** Ribit leaves the field off its page when it is not set; the note to show then. */
  missingNote?: string;
  /** Takes the part of the sheet value to compare. */
  sheetPart?: (value: string) => string;
  /** Takes the part of the Ribit value to compare. */
  ribitPart?: (value: string) => string;
}[] = [
  { name: 'Dealer Name', sheet: { right: 'Dealer Name' }, ribit: 'Dealership Details > Name', type: 'dealer' },
  { name: 'Campaign Type', sheet: { right: 'Campaign Type' }, ribit: 'Campaign Details > Campaign Type', type: 'text' },
  { name: 'AI Category', sheet: { right: 'AI Category' }, ribit: 'Campaign Details > Campaign Category', type: 'text' },
  { name: 'Appointment Type', sheet: { right: 'Appointment Type' }, ribit: 'Campaign Details > Appointment Type', type: 'text' },
  { name: 'Tracking #', sheet: { below: 'Tracking #' }, ribit: 'Campaign Details > Phone ID#', type: 'phone' },
  // Ribit leaves these off the page when none are set (e.g. an email-only
  // campaign has no alert phone numbers): that is a difference, not a missing field.
  { name: 'Appointment Alerts – Email', sheet: { list: 'Email Notifications' }, ribit: 'Campaign Details > Campaign Manager Emails', type: 'emails', emptyWhenMissing: true, missingNote: 'Ribit has no alert emails set for this campaign' },
  { name: 'Appointment Alerts – SMS', sheet: { list: 'SMS Notifications' }, ribit: 'Campaign Details > Campaign Manager Phone Numbers', type: 'phones', emptyWhenMissing: true, missingNote: 'Ribit has no SMS alert numbers set for this campaign' },
  { name: 'Master User Email', sheet: { right: 'Master User Email' }, ribit: 'Dealership Details > Email Address', type: 'text' },
  // Ribit's Dealership Details are the master admin user's: its email is the
  // Master User Email, and its contact number is the Master User Cell.
  { name: 'Master User Cell', sheet: { right: 'Master User Cell' }, ribit: 'Dealership Details > Contact Number', type: 'phone' },
  { name: 'Dealer Address', sheet: { below: 'DEALER ADDRESS' }, ribit: 'Dealership Details > Location', type: 'address' },
  { name: 'Time Zone', sheet: { below: 'TIME ZONE' }, ribit: 'Dealership Details > Timezone', type: 'timezone' },
  { name: 'Sales User Name', sheet: { right: 'Sales User Name' }, ribit: 'Staff User Details > Name', type: 'text' },
  { name: 'Sales User Email', sheet: { right: 'Sales User Email' }, ribit: 'Staff User Details > Email Address', type: 'text' },
  { name: 'Routing Number', sheet: { right: 'Routing Number' }, ribit: 'Staff User Details > Contact Number', type: 'phone' },
  ...DAYS.map((day) => ({
    name: `RVM Drops ${day}`,
    sheet: { section: 'DROP STRATEGY - RVM', row: day.toUpperCase() } as SheetSource,
    ribit: `Scheduler Details > ${day}*`,
    type: 'timerange' as FieldType,
    emptyWhenMissing: true,
    missingNote: `Ribit has no drops scheduled on ${day}`
  })),
  { name: 'RVM Drops per Interval', sheet: { section: 'DROP STRATEGY - RVM', row: 'Drops per Interval' }, ribit: 'scheduler:drops', type: 'number', sheetPart: dropsPart(0) },
  { name: 'RVM Interval (minutes)', sheet: { section: 'DROP STRATEGY - RVM', row: 'Drops per Interval' }, ribit: 'Scheduler Details > Interval', type: 'number', sheetPart: dropsPart(1), ribitPart: firstNumber }
];

/**
 * Sheet items with no matching field in Ribit. They are listed in the report
 * as INFO ("sheet only") so every filled-in item is visible, but they are not
 * compared and never count as correct or wrong.
 */
export const SHEET_ONLY_FIELDS: { name: string; sheet: SheetSource }[] = [
  { name: 'Dealer Code', sheet: { right: 'Dealer Code' } },
  { name: 'Routing To', sheet: { right: 'Routing To' } },
  { name: 'Live Transfer #', sheet: { right: 'Live Transfer #' } },
  { name: 'Master User Name', sheet: { right: 'Master User Name' } },
  { name: 'Country', sheet: { below: 'COUNTRY' } },
  { name: 'Dealer Website', sheet: { below: 'DEALER WEBSITE' } },
  { name: 'Store Hours', sheet: { below: 'STORE HOURS' } },
  { name: 'Book Appts Between (special requests)', sheet: { below: 'BOOK APPTS BETWEEN - Special Requests' } },
  { name: 'ADF XML (CRM lead routing email)', sheet: { below: 'ADFXML - CRM Lead Routing Email' } },
  { name: 'Sub-Admin Needed', sheet: { below: 'SUB-ADMIN NEEDED' } },
  { name: 'RVM Details', sheet: { below: 'RVM Details' } },
  { name: 'Data Source', sheet: { right: 'Data Source' } },
  { name: '3rd Party Automation (direct feed)', sheet: { right: 'If 3rd Party Automation - Direct Feed' } },
  { name: 'Total Contacts (Final Tally)', sheet: { right: 'Total Contacts' } }
];

/** The Ribit value for a field, by exact label or by label start ("Monday*"). */
function ribitField(fields: Map<string, string>, key: string): string | undefined {
  // Drops per interval: the number in brackets after a scheduled day.
  if (key === 'scheduler:drops') {
    for (const label of fields.keys()) {
      const match = label.match(/^Scheduler Details > \w+day \((\d+)\)/);
      if (match) return match[1];
    }
    return undefined;
  }
  if (!key.endsWith('*')) return fields.get(key);
  const prefix = key.slice(0, -1);
  for (const [label, value] of fields) {
    if (label === prefix || label.startsWith(`${prefix} `) || label.startsWith(`${prefix}(`)) return value;
  }
  return undefined;
}

export interface RibitCampaign {
  name: string;
  master: string;
  created: string;
  url: string;
}

/**
 * Lists campaigns whose name contains `search`, by typing it into the
 * campaigns table's own search box. Typing only filters the list; nothing is
 * clicked and nothing is saved.
 */
export async function searchCampaigns(page: Page, search: string): Promise<RibitCampaign[]> {
  await openPage(page, CAMPAIGNS_URL);
  const box = page.locator('.dataTables_filter input[type="search"], .dataTables_filter input').first();
  if (!(await box.count())) throw new Error('The search box on the Ribit campaigns list was not found.');
  await box.fill(search);
  // The table reloads its rows after typing.
  await page.waitForTimeout(800);
  await page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => {});

  // Show as many rows per page as the table allows (a view setting only).
  const length = page.locator('select[name$="_length"]').first();
  if (await length.count()) {
    const options = await length.locator('option').evaluateAll((els) => els.map((el) => (el as HTMLOptionElement).value));
    const largest = options.map(Number).filter(Number.isFinite).sort((a, b) => b - a)[0];
    if (largest) {
      await length.selectOption(String(largest));
      await page.waitForTimeout(800);
      await page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => {});
    }
  }

  return page.evaluate(`(() => {
    const clean = (t) => (t || '').replace(/\\s+/g, ' ').trim();
    const table = document.querySelector('table');
    if (!table) return [];
    const headers = [...table.querySelectorAll('thead th')].map((th) => clean(th.innerText).toLowerCase());
    const col = (name) => headers.indexOf(name);
    return [...table.querySelectorAll('tbody tr')].map((tr) => {
      const cells = [...tr.children];
      const link = tr.querySelector('a[href*="view-campaign-details"]');
      return {
        name: clean(cells[col('campaign name')]?.innerText),
        master: clean(cells[col('master')]?.innerText),
        created: clean(cells[col('campaign created')]?.innerText),
        url: link ? link.href : ''
      };
    }).filter((row) => row.url);
  })()`) as Promise<RibitCampaign[]>;
}

/** The messages a Ribit campaign sends, for the message checks. */
export interface RibitMessages {
  voice: string;
  /** First SMS ("1 message- ..." on the page, prefix removed). */
  sms: string;
  email: string;
  subject: string;
  /** Follow-up messages ("Day: 3 Type: SMS Content: ..."). */
  followUps: { day: number; type: string; content: string }[];
  /** When follow-ups are sent, by day of the week ("Monday" -> "10:00 AM - 6:00 PM"). */
  followSchedule: Record<string, string>;
}

export interface CampaignDetails {
  title: string;
  fields: Map<string, string>;
  messages: RibitMessages;
}

/** Reads the message texts from the page's text, between their labels. */
export function readMessages(text: string, voice: string, subject: string, followText = ''): RibitMessages {
  const between = (start: string, ends: string[]) => {
    const i = text.indexOf(start);
    if (i < 0) return '';
    const rest = text.slice(i + start.length);
    const cut = Math.min(...ends.map((end) => {
      const j = rest.indexOf(end);
      return j < 0 ? rest.length : j;
    }));
    return rest.slice(0, cut).replace(/\s+/g, ' ').trim();
  };
  // Ribit numbers its texts: "1 message- ...", "1 content- ...", "1 subject- ...".
  const unnumber = (value: string) => value.replace(/^\d+\s*(message|content|subject)-\s*/i, '');
  // The Follow Ups section is collapsed on the page, so its text is read
  // separately (all of it, not just what is visible); see readCampaignDetails.
  const followUps = [...followText.matchAll(/Day:\s*(\d+)\s*Type:\s*(\w+)\s*Content:\s*([\s\S]*?)(?=\s*Day:\s*\d+\s*Type:|$)/g)]
    .map((m) => ({ day: Number(m[1]), type: m[2].toUpperCase(), content: m[3].trim() }));
  // The follow-up send times come before the first "Day:" entry.
  const scheduleText = followText.split(/Day:\s*\d+\s*Type:/)[0];
  const followSchedule: Record<string, string> = {};
  for (const m of scheduleText.matchAll(/(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)\s*:\s*(\d{1,2}(?::\d{2})?\s*[AP]M\s*-\s*\d{1,2}(?::\d{2})?\s*[AP]M)/gi)) {
    followSchedule[m[1][0].toUpperCase() + m[1].slice(1).toLowerCase()] = m[2];
  }
  return {
    voice,
    sms: unnumber(between('SMS Content:', ['Email Content:', 'Email Subject:', 'Follow Ups'])),
    email: unnumber(between('Email Content:', ['Email Subject:', 'Follow Ups'])),
    subject: unnumber(subject),
    followUps,
    followSchedule
  };
}

/** Every "Label: value" on a campaign details page, keyed "Section > Label", and its messages. */
export async function readCampaignDetails(page: Page, url: string): Promise<CampaignDetails> {
  await openPage(page, url);
  const result = (await page.evaluate(`(() => {
    const clean = (t) => (t || '').replace(/[\\u25bc\\u25b6]/g, ' ').replace(/\\s+/g, ' ').trim();
    const headings = [...document.querySelectorAll('h2.camp_title')];
    const sectionOf = (el) => {
      let name = '';
      for (const h of headings) {
        if (h.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) name = h.innerText;
      }
      // "Staff User Details (1) ▼ Primary" -> "Staff User Details"
      return clean(name).replace(/\\s*\\(\\d+\\).*$/, '').replace(/\\s+Primary$/, '');
    };
    const fields = [];
    document.querySelectorAll('p.camp_label').forEach((p) => {
      const label = p.querySelector('.stitle');
      if (!label) return;
      const value = clean(p.innerText.replace(label.innerText, ''));
      fields.push([sectionOf(p) + ' > ' + clean(label.innerText).replace(/\\s*:$/, ''), value]);
    });
    const title = clean(document.querySelector('h1')?.innerText || '').replace(/^Campaign Details:\\s*/, '');
    // Follow Ups is collapsed: read its full text, not only what is shown.
    const followHeading = headings.find((h) => /Follow Ups/.test(h.textContent || ''));
    let followText = '';
    for (let el = followHeading ? followHeading.nextElementSibling : null; el && !el.matches('h2.camp_title'); el = el.nextElementSibling) {
      followText += ' ' + el.textContent;
    }
    return { title, fields, text: document.body.innerText, followText: followText.replace(/\\s+/g, ' ').trim() };
  })()`)) as { title: string; fields: [string, string][]; text: string; followText: string };
  // The first occurrence wins (Primary staff user before any others).
  const fields = new Map<string, string>();
  for (const [key, value] of result.fields) if (!fields.has(key)) fields.set(key, value);
  const messages = readMessages(result.text, fields.get('Campaign Details > Voice Message') ?? '', fields.get('Campaign Details > Email Subject') ?? '', result.followText);
  return { title: result.title, fields, messages };
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** Month (0-11) and optional year in a tab name such as "JLR Vancouver - December 2026". */
export function tabPeriod(name: string): { month: number; year?: number } | null {
  const match = normalizeText(name).match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?(?:\s+(\d{4}))?\b/);
  if (!match) return null;
  return { month: MONTHS.indexOf(match[1]), year: match[2] ? Number(match[2]) : undefined };
}

function createdPeriod(created: string): { month: number; year: number } | null {
  const match = normalizeText(created).match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+\d{1,2},?\s+(\d{4})/);
  return match ? { month: MONTHS.indexOf(match[1]), year: Number(match[2]) } : null;
}

/** The event name in a Ribit title: "Boxing Week Sales Event, JLR Vancouver, Dec 21, Jessica". */
export function titleEvent(title: string): string {
  return title.split(',')[0].trim();
}

export interface TabMatch {
  campaign?: RibitCampaign;
  how?: string;
  problem?: string;
  /** No campaign for this tab exists in Ribit: the tab is skipped, not reported. */
  notInRibit?: boolean;
}

/**
 * Picks the tab's Ribit campaign: by campaign name when the tab has one, else
 * by the month (and year) in the tab name against the date it was created.
 * Gives up, listing the candidates, rather than guess between several.
 */
export function matchTab(tab: BuildSheetTab, campaigns: RibitCampaign[]): TabMatch {
  const listNames = (list: RibitCampaign[]) => list.slice(0, 5).map((c) => `"${c.name}" (${c.created})`).join(', ');
  if (!campaigns.length) return { notInRibit: true, problem: 'no Ribit campaign with this dealer name was found' };

  let candidates = campaigns;
  const reasons: string[] = [];
  const campaignName = readValue(tab, { right: 'Campaign Name' });
  if (campaignName) {
    // The same name, else a Ribit name containing every word of the sheet's
    // ("Massive Clearance" ~ "Massive Inventory Clearance (Refreshed)").
    const words = (text: string) => normalizeText(text).replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter(Boolean);
    const wanted = words(campaignName);
    const exact = candidates.filter((c) => normalizeText(titleEvent(c.name)) === normalizeText(campaignName));
    const similar = candidates.filter((c) => {
      const have = new Set(words(titleEvent(c.name)));
      return wanted.length > 0 && wanted.every((word) => have.has(word));
    });
    if (exact.length) {
      candidates = exact;
      reasons.push('campaign name');
    } else if (similar.length) {
      candidates = similar;
      reasons.push('similar campaign name');
    }
  }
  const period = tabPeriod(tab.name);
  if (period && candidates.length > 1) {
    const byDate = candidates.filter((c) => {
      const created = createdPeriod(c.created);
      return created && created.month === period.month && (period.year === undefined || created.year === period.year);
    });
    if (byDate.length) {
      candidates = byDate;
      reasons.push(period.year ? 'month and year' : 'month');
    } else if (!reasons.length) {
      const when = new Date(Date.UTC(2000, period.month, 1)).toLocaleString('en-US', { month: 'long', timeZone: 'UTC' }) + (period.year ? ` ${period.year}` : '');
      return { notInRibit: true, problem: `no Ribit campaign for this dealer was created in ${when}` };
    }
  }
  if (candidates.length === 1 && reasons.length) {
    const noName = campaignName ? '' : ' (the tab has no campaign name)';
    return { campaign: candidates[0], how: `matched by ${reasons.join(' and ')}${noName}` };
  }
  if (candidates.length === 1 && campaigns.length === 1) return { campaign: candidates[0], how: 'only campaign for this dealer' };
  if (candidates.length > 1) return { problem: `${candidates.length} Ribit campaigns could be this tab: ${listNames(candidates)}. Add its link under "campaignLinks" in field-mapping.json.` };
  return { notInRibit: true, problem: `no Ribit campaign matched this tab's ${campaignName ? 'campaign name or ' : ''}month` };
}

export type ReportRow = [campaign: string, field: string, sheetValue: string, ribitValue: string, status: 'OK' | 'WRONG' | 'FIELD NOT FOUND' | 'NOT CONFIRMED' | 'CONFIRMED' | 'ERROR' | 'INFO', note: string];

/** True when both values are in the same equivalentValues group for this field. */
export function areEquivalent(config: Pick<Config, 'equivalentValues'>, field: string, sheetValue: string, ribitValue: string): boolean {
  const groups = Object.entries(config.equivalentValues ?? {})
    .find(([name]) => normalizeText(name) === normalizeText(field))?.[1] ?? [];
  const a = normalizeText(sheetValue);
  const b = normalizeText(ribitValue);
  return groups.some((group) => {
    const values = group.map(normalizeText);
    return values.includes(a) && values.includes(b);
  });
}

/** Which Ribit campaign a tab was compared with (report columns, not a field). */
export interface TabLink {
  title: string;
  how: string;
  url: string;
  /** The build sheet tab the campaign was compared with ('' when it has none). */
  tab: string;
}

/** Compares one tab with its Ribit campaign. */
export async function checkTab(page: Page, config: Config, tab: BuildSheetTab, campaignUrl: string, label: string, how: string): Promise<{ rows: ReportRow[]; link: TabLink }> {
  const details = await readCampaignDetails(page, campaignUrl);
  return { rows: compareTab(config, tab, details, label), link: { title: details.title, how, url: campaignUrl, tab: tab.name } };
}

const isRvmScheduleField = (field: (typeof BUILD_SHEET_FIELDS)[number]) => 'section' in field.sheet && /drop strategy - rvm/i.test(field.sheet.section);

/**
 * Compares a tab with a Ribit campaign's details. Ribit is the source of
 * truth: a value set in Ribit that the sheet leaves blank is reported as
 * NOT CONFIRMED, and the sheet's values are compared with Ribit's.
 */
export function compareTab(config: Config, tab: BuildSheetTab, details: CampaignDetails, label: string): ReportRow[] {
  const rows: ReportRow[] = [];
  // A drop schedule left blank in the sheet is reported once, as a whole.
  // A blank field in the sheet may still be found by the AI (unlabelled cell).
  const aiValue = (field: (typeof BUILD_SHEET_FIELDS)[number]): { value: string; cell: string } | undefined => {
    if (isRvmScheduleField(field) && field.name.startsWith('RVM Drops ')) return tab.ai?.rvmSchedule[field.name.replace('RVM Drops ', '')] ? { value: tab.ai.rvmSchedule[field.name.replace('RVM Drops ', '')].value, cell: tab.ai.rvmSchedule[field.name.replace('RVM Drops ', '')].cell } : undefined;
    const found = tab.ai?.fields[field.name];
    return found ? { value: found.value, cell: found.cell } : undefined;
  };
  const sheetOrAi = (field: (typeof BUILD_SHEET_FIELDS)[number]) => readValue(tab, field.sheet) || aiValue(field)?.value || '';
  const rvmScheduleBlank = BUILD_SHEET_FIELDS.filter(isRvmScheduleField).every((field) => !sheetOrAi(field));
  for (const field of BUILD_SHEET_FIELDS) {
    if (rvmScheduleBlank && isRvmScheduleField(field)) continue;
    const ruled = readValue(tab, field.sheet);
    const ai = ruled ? undefined : aiValue(field);
    const fullValue = ruled || ai?.value || '';
    const sheetValue = field.sheetPart ? field.sheetPart(fullValue) : fullValue;
    const aiNote = ai ? `found by AI in ${ai.cell}` : '';
    const rawRibit = ribitField(details.fields, field.ribit);
    const ribitValue = rawRibit !== undefined && field.ribitPart ? field.ribitPart(rawRibit) : rawRibit;
    // Blank in the sheet (or still a template hint such as "BDC # /
    // RECEPTION #" in a phone field): Ribit's value cannot be verified.
    if (!sheetValue || ((field.type === 'phone' || field.type === 'phones') && !/\d/.test(sheetValue))) {
      if (ribitValue && ribitValue.trim()) {
        rows.push([label, field.name, '', ribitValue, 'NOT CONFIRMED', 'set in Ribit, but the build sheet leaves this blank, so it is not confirmed yet']);
      }
      continue;
    }
    if (ribitValue === undefined && field.emptyWhenMissing) {
      const outreach = details.fields.get('Campaign Details > Outreach Method');
      rows.push([label, field.name, sheetValue, '', 'WRONG', `${field.missingNote ?? 'not set in Ribit'}${outreach ? ` (Ribit outreach method: ${outreach})` : ''}`]);
      continue;
    }
    if (ribitValue === undefined) {
      rows.push([label, field.name, sheetValue, '', 'FIELD NOT FOUND', `"${field.ribit}" is not on the Ribit campaign page`]);
      continue;
    }
    if (areEquivalent(config, field.name, sheetValue, ribitValue)) {
      rows.push([label, field.name, sheetValue, ribitValue, 'OK', `Ribit "${field.ribit}"; counted as the same (equivalentValues in field-mapping.json)`]);
      continue;
    }
    const result = compareValues(sheetValue, ribitValue, {
      type: field.type,
      tolerance: config.numberTolerance,
      decimalSeparator: config.decimalSeparator,
      sheetDateOrder: config.dateOrder.sheet,
      ribitDateOrder: config.dateOrder.ribit
    });
    const where = field.ribit === 'scheduler:drops' ? 'Ribit "Scheduler Details" (number after each day)' : `Ribit "${field.ribit.replace(/\*$/, '')}"`;
    rows.push([label, field.name, sheetValue, ribitValue, result.match ? 'OK' : 'WRONG', [where, result.problem, aiNote].filter(Boolean).join('; ')]);
  }
  // Sheet-only items: shown for completeness, not compared.
  for (const field of SHEET_ONLY_FIELDS) {
    const value = readRawValue(tab, field.sheet);
    if (!value) continue;
    const note = isPlaceholder(value)
      ? 'not filled in (still the template default); Ribit has no matching field'
      : 'Ribit has no matching field, so this is not compared';
    rows.push([label, field.name, value, '', 'INFO', note]);
  }

  if (rvmScheduleBlank) {
    const schedule = [...details.fields].filter(([key]) => key.startsWith('Scheduler Details > ')).map(([key, value]) => `${key.replace('Scheduler Details > ', '')}: ${value}`);
    if (schedule.length) rows.push([label, 'RVM Drop Schedule', '', schedule.join('; '), 'NOT CONFIRMED', 'Ribit schedules RVM drops, but the build sheet has no drop schedule']);
  }

  // Messages: offers, figures, SMS days and event dates against Ribit's texts.
  for (const result of checkMessages(tab, details.messages)) {
    rows.push([label, result.field, result.sheet, result.ribit, result.notInSheet ? 'NOT CONFIRMED' : result.ok ? 'OK' : 'WRONG', result.note]);
  }
  return rows;
}
