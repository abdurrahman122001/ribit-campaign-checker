// AI-assisted reading of a build sheet tab. The rules in buildsheet.ts find
// content by its label and position; when something is not labelled the way
// they expect, an AI model reads the tab and says which cell holds what.
//
// The AI only finds content; comparing it with Ribit stays plain code.
// Every value the AI returns must be copied from the cell it names, which is
// checked here, so nothing it invents can reach the report. Only columns A-G
// and the labelled script cells are sent: never the login columns (H-I).
//
// Results are cached per tab content in DATA_DIR/ai-cache.json, so the
// model is only asked again when the tab changes.

import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import type { BuildSheetTab } from './buildsheet.js';
import { normalizeText } from './compare.js';
import { dataFile } from './paths.js';

const CACHE_FILE = dataFile('ai-cache.json');
const MAX_CELL_CHARS = 1500;
const MIN_CONFIDENCE = 0.6;

/** One value the AI found, with the cell it came from. */
export interface AiValue {
  value: string;
  cell: string;
  reason?: string;
}

export interface AiFindings {
  /** Setup fields by report name ("Campaign Type", "Appointment Alerts – SMS", ...). */
  fields: Record<string, AiValue>;
  brand?: AiValue;
  eventName?: AiValue;
  /** The email (or mailer) design's full text, read from its image. */
  email?: AiValue;
  offers: AiValue[];
  taglines: AiValue[];
  eventDates: AiValue[];
  scripts: { kind: 'rvm' | 'sms' | 'email'; value: string; cell: string }[];
  /** Drop and follow-up schedules: day ("Monday") -> time range. */
  rvmSchedule: Record<string, AiValue>;
  followUpSchedule: Record<string, AiValue>;
}

export const EMPTY_FINDINGS: AiFindings = { fields: {}, offers: [], taglines: [], eventDates: [], scripts: [], rvmSchedule: {}, followUpSchedule: {} };

/** The setup fields the AI may fill, with what each means in Ribit. */
export const AI_FIELDS: Record<string, string> = {
  'Dealer Name': 'the dealership name',
  'Campaign Type': 'campaign type, e.g. Sales or Service',
  'AI Category': 'campaign category, e.g. Trade & Upgrade',
  'Appointment Type': 'how appointments happen, e.g. In-store / Phone',
  'Tracking #': 'the campaign tracking phone number (Ribit "Phone ID#")',
  'Master User Email': 'the master/admin user email (Ribit dealership email)',
  'Master User Cell': 'the master/admin user cell phone (Ribit dealership contact number)',
  'Dealer Address': 'the dealership street address',
  'Time Zone': 'the dealership time zone, e.g. PST/PDT',
  'Sales User Name': 'the name of the person the messages come from (Ribit staff user)',
  'Sales User Email': 'that sales user\'s email',
  'Sales User Title': 'how that person introduces themselves, e.g. "Calling on behalf of ..., General Manager"',
  'Routing Number': 'the number calls are routed to (Ribit staff user contact number)',
  'Appointment Alerts – Email': 'email addresses that get appointment alerts (comma-separated)',
  'Appointment Alerts – SMS': 'phone numbers that get appointment alert texts (comma-separated)'
};

/** The tab as "cell: text" lines: columns A-G and labelled script cells only. */
export function describeTab(tab: BuildSheetTab): string {
  const lines = [
    ...(tab.allCells ?? tab.cells.map((cell) => ({ address: `${'ABCDEFG'[cell.column - 1]}${cell.row}`, text: cell.text }))),
    ...tab.scripts.filter((script) => !script.aiCell).map((script, i) => ({ address: `SCRIPT${i + 1}`, text: script.text }))
  ];
  const seen = new Set<string>();
  return lines
    .filter((line) => line.text && !seen.has(line.address) && seen.add(line.address))
    .map((line) => `${line.address}: ${line.text.length > MAX_CELL_CHARS ? `${line.text.slice(0, MAX_CELL_CHARS)}…` : line.text}`)
    .join('\n');
}

function prompt(tabName: string, cells: string): string {
  return `You read one tab of a car-dealer marketing "build sheet" (a form, one tab per campaign). Find the content below and say which cell holds it.

Rules:
- Copy every value exactly from the cell (or part of the cell) you name. Never invent, reword or combine values from different cells.
- Leave out anything that is not in the tab. Leave out template hints such as "(email / name)", "Select Vendor", "Unknown" or text in brackets that tells people what to fill in.
- A date next to "Tracking #" or starting with "Added" is when the tracking number was added, not the event date.
- Give a confidence from 0 to 1 and a short reason for each field.

Find:
${Object.entries(AI_FIELDS).map(([name, meaning]) => `- fields."${name}": ${meaning}`).join('\n')}
- brand: the brand name the messages should use (often right under "SCRIPTING DETAILS")
- eventName: the event's name, e.g. "Boxing Week Sales Event"
- offers: each offer line, e.g. "Savings up to $50,000" (one entry per offer)
- taglines: each tagline
- eventDates: event dates or date ranges, e.g. "October 22–25"
- scripts: the voice message (rvm), SMS (sms) and email (email) scripts
- rvmSchedule / followUpSchedule: drop and follow-up times by day, e.g. {"Monday": "10 - 6 pm"}

Answer with JSON only:
{"fields": {"<name>": {"value": "...", "cell": "B7", "confidence": 0.9, "reason": "..."}},
 "brand": {...}, "eventName": {...},
 "offers": [{"value": "...", "cell": "F45", "confidence": 0.9}], "taglines": [...], "eventDates": [...],
 "scripts": [{"kind": "sms", "value": "...", "cell": "SCRIPT1", "confidence": 0.9}],
 "rvmSchedule": {"Monday": {"value": "...", "cell": "B49", "confidence": 0.9}}, "followUpSchedule": {...}}

Tab "${tabName}":
${cells}`;
}

/** Calls the OpenAI chat API (model from OPENAI_CHAT_MODEL, then OPENAI_CHAT_FALLBACK_MODEL). */
async function askModel(text: string): Promise<unknown> {
  const key = process.env.OPENAI_API_KEY;
  if (!key) throw new Error('OPENAI_API_KEY is not set');
  const base = (process.env.OPENAI_API_BASE || 'https://api.openai.com/v1').replace(/\/$/, '');
  const models = [process.env.OPENAI_CHAT_MODEL, process.env.OPENAI_CHAT_FALLBACK_MODEL].filter(Boolean) as string[];
  let lastError: Error | null = null;
  for (const model of models.length ? models : ['gpt-6.3-astra']) {
    try {
      const response = await fetch(`${base}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
        body: JSON.stringify({ model, messages: [{ role: 'user', content: text }], response_format: { type: 'json_object' }, max_completion_tokens: 6000 }),
        signal: AbortSignal.timeout(120_000)
      });
      const body = (await response.json().catch(() => ({}))) as { choices?: { message?: { content?: string } }[]; error?: { message?: string } };
      if (!response.ok) throw new Error(body.error?.message || `OpenAI answered ${response.status}`);
      return JSON.parse(body.choices?.[0]?.message?.content || '{}');
    } catch (error) {
      lastError = error as Error;
    }
  }
  throw lastError ?? new Error('No model answered');
}

/**
 * Keeps only what the AI copied from the cell it names, with enough
 * confidence. `cells` maps an address to its text.
 */
export function verifyFindings(raw: unknown, cells: Map<string, string>): AiFindings {
  const data = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const squash = (text: string) => normalizeText(text).replace(/[^a-z0-9$%@.]+/g, '');
  const check = (item: unknown): AiValue | null => {
    if (!item || typeof item !== 'object') return null;
    const { value, cell, confidence, reason } = item as Record<string, unknown>;
    if (typeof value !== 'string' || typeof cell !== 'string' || !value.trim()) return null;
    if (typeof confidence === 'number' && confidence < MIN_CONFIDENCE) return null;
    const source = cells.get(cell.trim().toUpperCase());
    // The value must really be in that cell (ignoring spacing and punctuation).
    if (!source || !squash(source).includes(squash(value))) return null;
    return { value: value.trim(), cell: cell.trim().toUpperCase(), reason: typeof reason === 'string' ? reason : undefined };
  };
  const list = (items: unknown) => (Array.isArray(items) ? items.map(check).filter((v): v is AiValue => v !== null) : []);
  const record = (items: unknown, allowed?: Set<string>) => {
    const out: Record<string, AiValue> = {};
    if (items && typeof items === 'object') {
      for (const [name, item] of Object.entries(items)) {
        if (allowed && !allowed.has(name)) continue;
        const valid = check(item);
        if (valid) out[name] = valid;
      }
    }
    return out;
  };
  const days = new Set(['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday']);
  const scripts = Array.isArray(data.scripts)
    ? data.scripts.flatMap((item) => {
      const valid = check(item);
      const kind = (item as Record<string, unknown>)?.kind;
      return valid && (kind === 'rvm' || kind === 'sms' || kind === 'email') ? [{ kind: kind as 'rvm' | 'sms' | 'email', value: valid.value, cell: valid.cell }] : [];
    })
    : [];
  return {
    fields: record(data.fields, new Set(Object.keys(AI_FIELDS))),
    brand: check(data.brand) ?? undefined,
    eventName: check(data.eventName) ?? undefined,
    offers: list(data.offers),
    taglines: list(data.taglines),
    eventDates: list(data.eventDates),
    scripts,
    rvmSchedule: record(data.rvmSchedule, days),
    followUpSchedule: record(data.followUpSchedule, days)
  };
}

type Cache = Record<string, AiFindings>;

async function readCache(): Promise<Cache> {
  try {
    return JSON.parse(await readFile(CACHE_FILE, 'utf8'));
  } catch {
    return {};
  }
}

/** True when AI reading is switched on and has a key. */
export function aiEnabled(): boolean {
  return Boolean(process.env.OPENAI_API_KEY) && process.env.AI_EXTRACT !== 'false';
}

/**
 * What the AI finds in a tab (cached by content). Failures return no
 * findings, so the rule-based check always runs.
 */
export async function aiFindings(tab: BuildSheetTab): Promise<AiFindings> {
  if (!aiEnabled()) return EMPTY_FINDINGS;
  const description = describeTab(tab);
  const key = createHash('sha256').update(`${process.env.OPENAI_CHAT_MODEL ?? ''}\n${tab.name}\n${description}`).digest('hex');
  const cache = await readCache();
  if (cache[key]) return cache[key];
  const cells = new Map(description.split('\n').map((line) => {
    const at = line.indexOf(': ');
    return [line.slice(0, at), line.slice(at + 2)] as [string, string];
  }));
  try {
    const findings = verifyFindings(await askModel(prompt(tab.name, description)), cells);
    cache[key] = findings;
    // Keep the cache small: only the latest few hundred tab versions.
    const entries = Object.entries(cache).slice(-300);
    await writeFile(CACHE_FILE, JSON.stringify(Object.fromEntries(entries)));
    return findings;
  } catch (error) {
    console.warn(`AI reading of "${tab.name}" failed: ${(error as Error).message}`);
    return EMPTY_FINDINGS;
  }
}
