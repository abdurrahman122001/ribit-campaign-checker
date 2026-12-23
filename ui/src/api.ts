// Types mirror src/browser.ts, src/config.ts and src/server.ts.

export type FieldType = 'text' | 'number' | 'date' | 'boolean';
export type DateOrder = 'DMY' | 'MDY' | 'YMD';

export interface FieldMapping {
  column: string;
  label?: string;
  labelIndex?: number;
  selector?: string;
  tab?: string;
  step?: string;
  type?: FieldType;
}

export interface Config {
  campaignNameColumn: string;
  urlColumn: string;
  worksheet?: string | null;
  ignoredColumns?: string[];
  waitForSelector?: string | null;
  dateOrder: { sheet: DateOrder; ribit: DateOrder };
  decimalSeparator: '.' | ',';
  numberTolerance: number;
  fields: FieldMapping[];
}

export interface Job {
  kind: 'login' | 'google' | 'check' | 'inspect';
  running: boolean;
  progress?: { done: number; total: number; current: string };
  error?: string;
  loginExpired?: boolean;
  googleSignIn?: boolean;
  startedAt: string;
  finishedAt?: string;
}

export interface Status {
  googleSheetUrl: string | null;
  googleConnectedAt: string | null;
  sessionSavedAt: string | null;
  sheet: { file: string; worksheet?: string; columns: string[]; rowCount: number } | null;
  sheetError: string | null;
  sheetUpdatedAt: string | null;
  mappingProblems: string[];
  reportUpdatedAt: string | null;
  job: Job | null;
}

export interface Campaign {
  row: number;
  name: string;
  url: string;
  values: Record<string, string>;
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

export interface InspectResult {
  url: string;
  title: string;
  sections: {
    section: string;
    snapshot: {
      fields: PageField[];
      pairs: { label: string; value: string; kind: string }[];
      tabs: { name: string; selected: boolean }[];
      headings: string[];
    };
  }[];
  skipped: string[];
  blockedRequests: string[];
}

export type ReportStatus = 'OK' | 'WRONG' | 'FIELD NOT FOUND' | 'ERROR';

export interface ReportRow {
  Campaign: string;
  /** Build sheets: the Ribit campaign the tab was compared with, and its link. */
  'Ribit campaign'?: string;
  'Ribit link'?: string;
  Field: string;
  'Sheet value': string;
  'Ribit value': string;
  Status: ReportStatus;
  Note: string;
}

export class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly body: Record<string, unknown>) {
    super(message);
  }
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(path, {
    ...init,
    // Required by the server on every request that changes something.
    headers: { 'Content-Type': 'application/json', 'X-Ribit-Checker': '1', ...init.headers }
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new ApiError(body.error || `Request failed (${response.status})`, response.status, body);
  return body as T;
}

export const api = {
  status: () => request<Status>('/api/status'),
  campaigns: () => request<Campaign[]>('/api/campaigns'),
  report: () => request<{ rows: ReportRow[]; updatedAt: string | null }>('/api/report'),
  mapping: () => request<{ config: Config; problems: string[] }>('/api/mapping'),
  saveMapping: (config: Config) => request<{ config: Config }>('/api/mapping', { method: 'PUT', body: JSON.stringify(config) }),
  uploadSheet: (xlsx: ArrayBuffer) => request<{ worksheet?: string; columns: string[]; rowCount: number; checking: boolean }>('/api/sheet', {
    method: 'PUT',
    body: xlsx,
    headers: { 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }
  }),
  inspect: (url: string) => request<InspectResult>('/api/inspect', { method: 'POST', body: JSON.stringify({ url }) }),
  check: (name?: string) => request<Job>('/api/check', { method: 'POST', body: JSON.stringify({ name }) }),
  login: () => request<Job>('/api/login', { method: 'POST', body: '{}' }),
  saveGoogleSheet: (url: string) => request<{ googleSheetUrl: string | null; checking: boolean }>('/api/google-sheet', { method: 'PUT', body: JSON.stringify({ url }) }),
  connectGoogle: () => request<Job>('/api/google-connect', { method: 'POST', body: '{}' })
};
