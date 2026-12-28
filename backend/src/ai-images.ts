// AI reading of images placed on a build sheet tab. Email and mailer designs
// are often pasted in as pictures, so their offers, dates and branding are
// invisible to the cell checks. A vision model transcribes each image and
// pulls out those facts.
//
// Every fact must appear in the model's own transcription of the image
// (checked here), each result names the image it came from ("image at
// D79"), and results are cached by image content, so an image is read once.

import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { aiEnabled, type AiValue } from './ai-extract.js';
import type { BuildSheetTab } from './buildsheet.js';
import { normalizeText } from './compare.js';
import { dataFile } from './paths.js';

const CACHE_FILE = dataFile('ai-image-cache.json');
// Only empty or broken images are skipped; even small ones are read once
// (cheap, and cached), so no content can be missed for being small.
const MIN_IMAGE_BYTES = 1024;
// The API takes images up to about 20 MB; build sheet images are far smaller.
const MAX_IMAGE_BYTES = 15 * 1024 * 1024;

export interface ImageReading {
  kind: 'email' | 'mailer' | 'sms' | 'flyer' | 'social' | 'inspiration' | 'decoration';
  text: string;
  brand?: string;
  eventName?: string;
  offers: string[];
  taglines: string[];
  eventDates: string[];
}

interface ImageContext {
  tab: string;
  dealer: string;
  event: string;
  nearby: string;
}

function prompt(context: ImageContext): string {
  return `This image was pasted into the campaign "build sheet" tab "${context.tab}" for the car dealer "${context.dealer || 'unknown'}"${context.event ? `, campaign "${context.event}"` : ''}. Decide what it is and read it.

The nearest note in the sheet above the image: "${context.nearby || '(none)'}"

Judge by what the image shows:
- "email", "mailer", "sms", "flyer" or "social": a message or ad design for THIS campaign. It names this dealer (or a short form of its name, e.g. initials) and fits this campaign (its event, month or offers). A design the sheet calls a "template to work with" for this campaign counts here.
- "inspiration": an example or style reference that is NOT this campaign's content: it names another dealer, city or country, uses another currency, or is for another event or season; or the note above says it is image or style inspiration and nothing in it names this dealer and campaign.
- "decoration": photos of cars, logos, QR codes, slides about the vendor, anything else.

For campaign content:
- text: the full text, transcribed exactly.
- brand: the dealership/brand name the design uses.
- eventName: the event's name, e.g. "VIP Sales Event".
- offers: each offer exactly as printed in the offer list or headline (e.g. "Savings up to $50,000"), without footnote marks and without adding details from the fine print.
- taglines: short slogans, if any.
- eventDates: when the event takes place (e.g. "November 19–22, 2026"). Not RSVP or reply-by dates.
Copy everything exactly from the image; never invent anything.

Reply with JSON only: {"kind": "...", "text": "...", "brand": "...", "eventName": "...", "offers": [], "taglines": [], "eventDates": []}`;
}

async function readImage(data: Buffer, extension: string, context: ImageContext): Promise<unknown> {
  const key = process.env.OPENAI_API_KEY;
  if (!key) throw new Error('OPENAI_API_KEY is not set');
  const base = (process.env.OPENAI_API_BASE || 'https://api.openai.com/v1').replace(/\/$/, '');
  const type = extension === 'jpg' ? 'jpeg' : extension;
  const models = [process.env.OPENAI_CHAT_MODEL, process.env.OPENAI_CHAT_FALLBACK_MODEL].filter(Boolean) as string[];
  let lastError: Error | null = null;
  for (const model of models.length ? models : ['gpt-6.3-astra']) {
    try {
      const response = await fetch(`${base}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
        body: JSON.stringify({
          model,
          response_format: { type: 'json_object' },
          max_completion_tokens: 4000,
          messages: [{ role: 'user', content: [{ type: 'text', text: prompt(context) }, { type: 'image_url', image_url: { url: `data:image/${type};base64,${data.toString('base64')}` } }] }]
        }),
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

/** Keeps only facts that appear in the model's own transcription of the image. */
export function verifyReading(raw: unknown): ImageReading {
  const data = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const kinds = ['email', 'mailer', 'sms', 'flyer', 'social', 'inspiration', 'decoration'];
  const kind = (kinds.includes(String(data.kind)) ? data.kind : 'decoration') as ImageReading['kind'];
  const text = typeof data.text === 'string' ? data.text : '';
  const squash = (value: string) => normalizeText(value).replace(/[^a-z0-9$%@]+/g, '');
  const body = squash(text);
  const inText = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0 && body.includes(squash(value));
  const list = (values: unknown) => (Array.isArray(values) ? values.filter(inText).map((v) => v.trim()) : []);
  return {
    kind,
    text,
    brand: inText(data.brand) ? data.brand.trim() : undefined,
    eventName: inText(data.eventName) ? data.eventName.trim() : undefined,
    offers: list(data.offers),
    taglines: list(data.taglines),
    eventDates: list(data.eventDates)
  };
}

type Cache = Record<string, ImageReading>;

async function readCache(): Promise<Cache> {
  try {
    return JSON.parse(await readFile(CACHE_FILE, 'utf8'));
  } catch {
    return {};
  }
}

/** The dealer, and the sheet text just above or beside an image (e.g. "See below for image inspiration"). */
export function imageContext(tab: BuildSheetTab, anchor: string): ImageContext {
  const row = Number(anchor.replace(/^[A-Z]+/, ''));
  const rowOf = (address: string) => Number(address.replace(/^[A-Z]+/, ''));
  // The closest note above the image (or on its row), however far up it is.
  const notes = (tab.allCells ?? [])
    .filter((cell) => rowOf(cell.address) <= row && /inspiration|example|template|reference|mock|design|email|mailer|flyer|social|image/i.test(cell.text))
    .sort((a, b) => rowOf(b.address) - rowOf(a.address));
  const event = tab.right.get('campaign name') || tab.cells.find((cell, i, all) => /^scripting details/i.test(all[i - 1]?.text ?? '') )?.text || '';
  return { tab: tab.name, dealer: tab.right.get('dealer name') ?? '', event, nearby: (notes[0]?.text ?? '').slice(0, 300) };
}

/** The campaign facts found in a tab's images, each naming its image ("image at D79"). */
export async function imageFindings(tab: BuildSheetTab): Promise<{
  brand?: AiValue;
  eventName?: AiValue;
  email?: AiValue;
  offers: AiValue[];
  taglines: AiValue[];
  eventDates: AiValue[];
  readings: { anchor: string; kind: ImageReading['kind'] }[];
}> {
  const found = { offers: [] as AiValue[], taglines: [] as AiValue[], eventDates: [] as AiValue[], readings: [] as { anchor: string; kind: ImageReading['kind'] }[] } as Awaited<ReturnType<typeof imageFindings>>;
  if (!aiEnabled() || !tab.images?.length) return found;
  const cache = await readCache();
  let changed = false;
  for (const image of tab.images) {
    if (image.data.length < MIN_IMAGE_BYTES || image.data.length > MAX_IMAGE_BYTES) continue;
    const context = imageContext(tab, image.anchor);
    const key = createHash('sha256').update(`${process.env.OPENAI_CHAT_MODEL ?? ''}\n${JSON.stringify(context)}`).update(image.data).digest('hex');
    let reading = cache[key];
    if (!reading) {
      try {
        reading = verifyReading(await readImage(image.data, image.extension, context));
        cache[key] = reading;
        changed = true;
      } catch (error) {
        console.warn(`AI reading of the image at ${image.anchor} in "${tab.name}" failed: ${(error as Error).message}`);
        continue;
      }
    }
    found.readings.push({ anchor: image.anchor, kind: reading.kind });
    // Examples from other dealers and decoration are not this campaign's content.
    if (reading.kind === 'decoration' || reading.kind === 'inspiration') continue;
    const source = `the ${reading.kind} image at ${image.anchor}`;
    const value = (v: string): AiValue => ({ value: v, cell: source });
    if (reading.brand && !found.brand) found.brand = value(reading.brand);
    // The email design's text, shown as the sheet's email (an email image wins over a mailer).
    if ((reading.kind === 'email' || (reading.kind === 'mailer' && !found.email)) && reading.text.trim()) found.email = value(reading.text.trim());
    if (reading.eventName && !found.eventName) found.eventName = value(reading.eventName);
    found.offers.push(...reading.offers.map(value));
    found.taglines.push(...reading.taglines.map(value));
    found.eventDates.push(...reading.eventDates.map(value));
  }
  if (changed) await writeFile(CACHE_FILE, JSON.stringify(cache));
  return found;
}
