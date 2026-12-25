// Where data lives: sessions (.auth/), the sheet, the report and the field
// mapping. DATA_DIR keeps them outside the code on a server, so redeploying
// never touches them; by default it is the folder the backend runs from.

import { resolve } from 'node:path';

export const DATA_DIR = resolve(process.env.DATA_DIR || process.cwd());
export const AUTH_DIR = resolve(DATA_DIR, '.auth');

export function dataFile(name: string): string {
  return resolve(DATA_DIR, name);
}
