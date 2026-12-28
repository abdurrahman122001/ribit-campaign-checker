// Alerts after a check: kept in the app's alert list, and sent to Slack and
// email when those are set up (all settings come from the environment):
//
//   SLACK_WEBHOOK_URL   Slack "Incoming Webhook" address
//   SMTP_HOST, SMTP_PORT (default 587), SMTP_USER, SMTP_PASS
//   ALERT_EMAIL_FROM, ALERT_EMAIL_TO (comma-separated)
//   APP_URL             the app's address, linked from alerts
//
// Only changes are reported (new problems, problems fixed, a check that
// started or stopped failing), so the same message never repeats every run.

import { readFile, writeFile } from 'node:fs/promises';
import nodemailer from 'nodemailer';
import type { ReportRow } from './commands.js';
import { dataFile } from './paths.js';

const STATE_FILE = dataFile('check-state.json');
const ALERTS_FILE = dataFile('alerts.json');
const KEEP_ALERTS = 50;
const MAX_LINES = 25;

export type Trigger = 'schedule' | 'manual' | 'login' | 'sheet';

export interface Alert {
  at: string;
  trigger: Trigger;
  level: 'problem' | 'failure' | 'fixed';
  title: string;
  lines: string[];
  /** Channels it was sent to, or why sending failed. */
  sent: string[];
}

export interface CheckState {
  lastRunAt?: string;
  lastTrigger?: Trigger;
  lastOutcome?: 'all correct' | 'problems' | 'failed';
  /** Problems found by the last completed check: key -> description. */
  problems: Record<string, string>;
  /** Message of the failure that is still going on, if any. */
  failure?: string;
}

export async function readState(): Promise<CheckState> {
  try {
    return { problems: {}, ...JSON.parse(await readFile(STATE_FILE, 'utf8')) };
  } catch {
    return { problems: {} };
  }
}

export async function readAlerts(): Promise<Alert[]> {
  try {
    return JSON.parse(await readFile(ALERTS_FILE, 'utf8'));
  } catch {
    return [];
  }
}

/** Every non-OK row, keyed so a changed value counts as a new problem. */
export function problemsOf(rows: ReportRow[]): Record<string, string> {
  const problems: Record<string, string> = {};
  for (const [campaign, field, sheetValue, ribitValue, status, note] of rows) {
    // Not confirmed yet is not wrong; confirmed items are fine.
    if (status === 'OK' || status === 'INFO' || status === 'CONFIRMED' || status === 'NOT CONFIRMED') continue;
    const key = [campaign, field, status, sheetValue, ribitValue].join(' | ');
    const values = status === 'WRONG' ? `sheet "${sheetValue}" vs Ribit "${ribitValue || '(empty)'}"` : note;
    problems[key] = `${campaign} - ${field || 'campaign'}: ${status === 'WRONG' ? 'wrong' : status.toLowerCase()} (${values})`;
  }
  return problems;
}

export function channels(): string[] {
  const list: string[] = [];
  if (process.env.SLACK_WEBHOOK_URL) list.push('slack');
  if (process.env.SMTP_HOST && process.env.ALERT_EMAIL_TO) list.push('email');
  return list;
}

function clip(lines: string[]): string[] {
  return lines.length > MAX_LINES ? [...lines.slice(0, MAX_LINES), `…and ${lines.length - MAX_LINES} more`] : lines;
}

async function deliver(alert: Omit<Alert, 'sent'>): Promise<string[]> {
  const link = process.env.APP_URL ? `\nOpen the checker: ${process.env.APP_URL}` : '';
  const text = `${alert.title}\n\n${clip(alert.lines).map((line) => `• ${line}`).join('\n')}${link}`;
  const sent: string[] = [];

  if (process.env.SLACK_WEBHOOK_URL) {
    try {
      const response = await fetch(process.env.SLACK_WEBHOOK_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text })
      });
      sent.push(response.ok ? 'slack' : `slack failed (${response.status})`);
    } catch (error) {
      sent.push(`slack failed (${(error as Error).message})`);
    }
  }

  if (process.env.SMTP_HOST && process.env.ALERT_EMAIL_TO) {
    try {
      const port = Number(process.env.SMTP_PORT || 587);
      const transport = nodemailer.createTransport({
        host: process.env.SMTP_HOST,
        port,
        secure: port === 465,
        auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS } : undefined
      });
      await transport.sendMail({
        from: process.env.ALERT_EMAIL_FROM || process.env.SMTP_USER,
        to: process.env.ALERT_EMAIL_TO,
        subject: `Ribit checker: ${alert.title}`,
        text
      });
      sent.push('email');
    } catch (error) {
      sent.push(`email failed (${(error as Error).message})`);
    }
  }
  return sent;
}

/** Records a one-off alert (e.g. the Ribit login expired), sent to Slack/email when `send`. */
export async function notify(trigger: Trigger, level: Alert['level'], title: string, lines: string[], send: boolean): Promise<void> {
  await record({ at: new Date().toISOString(), trigger, level, title, lines }, send);
}

async function record(alert: Omit<Alert, 'sent'>, send: boolean): Promise<void> {
  const sent = send ? await deliver(alert) : [];
  const alerts = [{ ...alert, sent }, ...(await readAlerts())].slice(0, KEEP_ALERTS);
  await writeFile(ALERTS_FILE, JSON.stringify(alerts, null, 2));
}

/**
 * Compares a finished check with the previous one, records what changed and
 * sends alerts for it. Slack and email are used for checks nobody is
 * watching (the schedule); changes from other checks are only listed in the app.
 */
export async function afterCheck(trigger: Trigger, outcome: { rows: ReportRow[] } | { error: Error }): Promise<void> {
  const state = await readState();
  const at = new Date().toISOString();
  const send = trigger === 'schedule';

  if ('error' in outcome) {
    const message = outcome.error.message;
    // A failure is reported once, not again on every run until it is fixed.
    if (state.failure !== message) {
      await record({ at, trigger, level: 'failure', title: 'The check could not run', lines: [message] }, send);
    }
    await writeFile(STATE_FILE, JSON.stringify({ ...state, lastRunAt: at, lastTrigger: trigger, lastOutcome: 'failed', failure: message }, null, 2));
    return;
  }

  const current = problemsOf(outcome.rows);
  const added = Object.keys(current).filter((key) => !(key in state.problems)).map((key) => current[key]);
  const fixed = Object.keys(state.problems).filter((key) => !(key in current)).map((key) => state.problems[key]);

  if (added.length) {
    await record({ at, trigger, level: 'problem', title: `${added.length} new problem${added.length > 1 ? 's' : ''} found`, lines: added }, send);
  }
  if (fixed.length || state.failure) {
    const lines = [...(state.failure ? [`The check runs again (was failing: ${state.failure})`] : []), ...fixed.map((line) => `Fixed: ${line}`)];
    await record({ at, trigger, level: 'fixed', title: fixed.length ? `${fixed.length} problem${fixed.length > 1 ? 's' : ''} fixed` : 'The check works again', lines }, send);
  }
  const outcomeLabel = Object.keys(current).length ? 'problems' : 'all correct';
  await writeFile(STATE_FILE, JSON.stringify({ lastRunAt: at, lastTrigger: trigger, lastOutcome: outcomeLabel, problems: current }, null, 2));
}
