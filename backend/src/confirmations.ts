// Manual confirmations. When Ribit has something the build sheet does not
// (messages, schedules, values), the check cannot confirm it and reports it
// as NOT CONFIRMED. Someone who knows where it came from (the dealer approved
// it by email, the Ribit team wrote it, ...) confirms it on the dashboard.
//
// A confirmation is saved for exactly what Ribit showed: if the content in
// Ribit changes later, the new version is NOT CONFIRMED again.

import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import type { ReportRow } from './buildsheet-check.js';
import { normalizeText } from './compare.js';
import { dataFile } from './paths.js';

const FILE = dataFile('confirmations.json');

/** Where the dealer got the confirmed content. */
export const CONFIRMATION_SOURCES = {
  dealer: 'The dealer sent or approved it (email, call, meeting)',
  ribit: 'Written by the Ribit team and approved by the dealer',
  template: "From the dealer's own template or brand guidelines",
  other: 'Other'
} as const;

export type ConfirmationSource = keyof typeof CONFIRMATION_SOURCES;

export interface Confirmation {
  campaign: string;
  campaignUrl: string;
  field: string;
  source: ConfirmationSource;
  note: string;
  confirmedAt: string;
}

/** The same campaign, item and Ribit content give the same key. */
export function confirmationKey(campaignUrl: string, field: string, ribitValue: string): string {
  return createHash('sha256').update(`${campaignUrl}\n${field}\n${normalizeText(ribitValue)}`).digest('hex');
}

export async function readConfirmations(): Promise<Record<string, Confirmation>> {
  try {
    return JSON.parse(await readFile(FILE, 'utf8'));
  } catch {
    return {};
  }
}

export async function saveConfirmation(key: string, confirmation: Confirmation): Promise<void> {
  const all = await readConfirmations();
  all[key] = confirmation;
  await writeFile(FILE, JSON.stringify(all, null, 2));
}

export async function removeConfirmation(key: string): Promise<boolean> {
  const all = await readConfirmations();
  if (!all[key]) return false;
  delete all[key];
  await writeFile(FILE, JSON.stringify(all, null, 2));
  return true;
}

export function confirmedNote(confirmation: Confirmation): string {
  const when = confirmation.confirmedAt.slice(0, 10);
  const source = confirmation.source === 'other' ? 'other source' : CONFIRMATION_SOURCES[confirmation.source].toLowerCase();
  return `confirmed on ${when}: ${source}${confirmation.note ? ` (${confirmation.note})` : ''}`;
}

export const NOT_CONFIRMED_NOTE = 'Ribit has this, but the build sheet does not, so it is not confirmed yet';

/**
 * Marks NOT CONFIRMED rows that someone has confirmed as CONFIRMED (and
 * CONFIRMED rows whose confirmation was removed as NOT CONFIRMED again).
 * `urlOf` gives a campaign's Ribit link.
 */
export function applyConfirmations(rows: ReportRow[], urlOf: (campaign: string) => string, confirmations: Record<string, Confirmation>): ReportRow[] {
  return rows.map((row) => {
    const [campaign, field, sheetValue, ribitValue, status, note] = row;
    if (status !== 'NOT CONFIRMED' && status !== 'CONFIRMED') return row;
    const confirmation = confirmations[confirmationKey(urlOf(campaign), field, ribitValue)];
    if (confirmation) return [campaign, field, sheetValue, ribitValue, 'CONFIRMED', confirmedNote(confirmation)];
    return [campaign, field, sheetValue, ribitValue, 'NOT CONFIRMED', status === 'CONFIRMED' ? NOT_CONFIRMED_NOTE : note];
  });
}
