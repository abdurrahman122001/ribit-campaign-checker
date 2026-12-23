import { useCallback, useEffect, useMemo, useState, type ChangeEvent } from 'react';
import {
  api,
  ApiError,

  type Config,
  type DateOrder,
  type FieldMapping,
  type FieldType,
  type InspectResult,
  type ReportRow,
  type ReportStatus,
  type Status
} from './api';

type View = 'home' | 'report' | 'mapping';

const STATUSES: ReportStatus[] = ['OK', 'WRONG', 'FIELD NOT FOUND', 'ERROR'];
const FIELD_TYPES: FieldType[] = ['text', 'number', 'date', 'boolean'];
const DATE_ORDERS: { value: DateOrder; label: string }[] = [
  { value: 'MDY', label: 'Month/Day/Year (03/04/2026 = Mar 4)' },
  { value: 'DMY', label: 'Day/Month/Year (03/04/2026 = 3 Apr)' },
  { value: 'YMD', label: 'Year-Month-Day' }
];

function formatTime(iso: string | null | undefined): string {
  return iso ? new Date(iso).toLocaleString() : 'never';
}

function statusClass(status: string): string {
  return `pill pill-${status.toLowerCase().replace(/\s+/g, '-')}`;
}

export default function App() {
  const [view, setView] = useState<View>('home');
  const [status, setStatus] = useState<Status | null>(null);
  const [statusError, setStatusError] = useState('');

  const refreshStatus = useCallback(async () => {
    try {
      setStatus(await api.status());
      setStatusError('');
    } catch (error) {
      setStatusError((error as Error).message);
    }
  }, []);

  // Poll quickly while logging in or checking, slowly otherwise.
  const running = Boolean(status?.job?.running);
  useEffect(() => {
    refreshStatus();
    const timer = setInterval(refreshStatus, running ? 1500 : 10000);
    return () => clearInterval(timer);
  }, [refreshStatus, running]);

  const job = status?.job;
  const tabs: { id: View; label: string }[] = [
    { id: 'home', label: 'Results' },
    { id: 'report', label: 'All fields' },
    { id: 'mapping', label: 'Field mapping (optional)' }
  ];

  return (
    <div className="app">
      <header className="header">
        <div>
          <h1>Ribit Campaign Checker</h1>
          <p className="muted">Checks that every campaign in Ribit matches your sheet. Read-only: it never changes a campaign.</p>
        </div>
        <nav className="tabs" role="tablist">
          {tabs.map((tab) => (
            <button key={tab.id} role="tab" aria-selected={view === tab.id} className={view === tab.id ? 'tab active' : 'tab'} onClick={() => setView(tab.id)}>
              {tab.label}
            </button>
          ))}
        </nav>
      </header>

      {statusError && <div className="banner error">Cannot reach the local server: {statusError}. Is "npm run ui" still running?</div>}
      {job && !job.running && job.loginExpired && (
        <div className="banner error">
          <strong>Your Ribit login has expired.</strong> Click <strong>Log in to Ribit</strong> below; the check runs again when you are in.
        </div>
      )}
      {job && !job.running && job.error && !job.loginExpired && !job.googleSignIn && <div className="banner error">{job.kind === 'login' ? 'Login' : job.kind === 'google' ? 'Google sign-in' : job.kind === 'check' ? 'The check' : 'Inspect'} failed: {job.error}</div>}
      {job && !job.running && job.googleSignIn && (
        <div className="banner error">
          <strong>Google sign-in needed.</strong> {job.error}
        </div>
      )}
      {job?.running && job.kind === 'google' && (
        <div className="banner info">
          <strong>A browser window has opened.</strong> Sign in to Google there with an account that can open the sheet. It closes by itself once the sheet shows, and every campaign is then checked.
        </div>
      )}
      {job?.running && job.kind === 'login' && (
        <div className="banner info">
          <strong>A browser window has opened.</strong> Log in to Ribit there. It closes by itself when you are in, and every campaign is then checked automatically.
        </div>
      )}
      {job?.running && job.kind === 'check' && <Progress job={job} />}

      <main>
        {view === 'home' && <HomeView status={status} onChange={refreshStatus} onShowAll={() => setView('report')} />}
        {view === 'report' && <ReportView reportUpdatedAt={status?.reportUpdatedAt ?? null} />}
        {view === 'mapping' && <MappingView status={status} onSaved={refreshStatus} />}
      </main>
    </div>
  );
}

function Progress({ job }: { job: NonNullable<Status['job']> }) {
  const { done = 0, total = 0, current = '' } = job.progress ?? {};
  const percent = total ? Math.round((done / total) * 100) : 0;
  return (
    <div className="banner info">
      <div className="progress-text">
        {total ? `Checking campaign ${Math.min(done + 1, total)} of ${total}${current ? `: ${current}` : ''}` : current ? `${current}…` : 'Checking…'}
      </div>
      <div className="progress" role="progressbar" aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100}>
        <div className="progress-bar" style={{ width: `${percent}%` }} />
      </div>
    </div>
  );
}

interface CampaignResult {
  name: string;
  /** The Ribit campaign a build-sheet tab was compared with. */
  ribit?: { title: string; url: string };
  rows: ReportRow[];
  wrong: number;
  ok: number;
  notInRibit: ReportRow[];
  errors: ReportRow[];
}

function groupByCampaign(rows: ReportRow[]): CampaignResult[] {
  const byName = new Map<string, CampaignResult>();
  for (const row of rows) {
    let result = byName.get(row.Campaign);
    if (!result) {
      result = { name: row.Campaign, rows: [], wrong: 0, ok: 0, notInRibit: [], errors: [] };
      byName.set(row.Campaign, result);
    }
    if (row['Ribit campaign'] && !result.ribit) result.ribit = { title: row['Ribit campaign'], url: row['Ribit link'] ?? '' };
    result.rows.push(row);
    if (row.Status === 'WRONG') result.wrong += 1;
    if (row.Status === 'OK') result.ok += 1;
    if (row.Status === 'FIELD NOT FOUND') result.notInRibit.push(row);
    if (row.Status === 'ERROR') result.errors.push(row);
  }
  return [...byName.values()];
}

function verdictOf(result: CampaignResult): { label: string; className: string } {
  if (result.errors.length) return { label: 'Could not check', className: 'verdict verdict-error' };
  if (result.wrong) return { label: `${result.wrong} wrong`, className: 'verdict verdict-wrong' };
  if (!result.ok) return { label: 'Nothing to compare', className: 'verdict verdict-missing' };
  return { label: 'All correct', className: 'verdict verdict-ok' };
}

const RESULT_LABEL: Record<ReportStatus, string> = {
  OK: 'Correct',
  WRONG: 'Wrong',
  'FIELD NOT FOUND': 'Not in Ribit',
  ERROR: 'Error'
};

function HomeView({ status, onChange, onShowAll }: { status: Status | null; onChange: () => void; onShowAll: () => void }) {
  const [rows, setRows] = useState<ReportRow[]>([]);
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [message, setMessage] = useState('');
  const [showCorrect, setShowCorrect] = useState(false);

  useEffect(() => {
    api.report().then((report) => setRows(report.rows), () => setRows([]));
  }, [status?.reportUpdatedAt]);

  const campaigns = useMemo(() => groupByCampaign(rows), [rows]);
  const busy = Boolean(status?.job?.running);
  const loggedIn = Boolean(status?.sessionSavedAt);
  const googleConnected = Boolean(status?.googleConnectedAt);
  // A linked sheet counts once Google is connected; it is downloaded at check time.
  const hasSheet = Boolean((status?.googleSheetUrl && googleConnected) || (!status?.googleSheetUrl && status?.sheet));
  const [sheetLink, setSheetLink] = useState('');
  const [editingLink, setEditingLink] = useState(false);

  const saveLink = async () => {
    setMessage('');
    try {
      const result = await api.saveGoogleSheet(sheetLink.trim());
      setEditingLink(false);
      setMessage(result.checking ? 'Link saved. Checking every campaign now…' : googleConnected ? 'Link saved.' : 'Link saved. Now click "Connect Google account".');
      onChange();
    } catch (error) {
      setMessage((error as Error).message);
    }
  };

  const connectGoogle = async () => {
    setMessage('');
    try {
      await api.connectGoogle();
      onChange();
    } catch (error) {
      setMessage((error as Error).message);
    }
  };

  const login = async () => {
    setMessage('');
    try {
      await api.login();
      onChange();
    } catch (error) {
      setMessage((error as Error).message);
    }
  };

  const checkAll = async () => {
    setMessage('');
    try {
      await api.check();
      onChange();
    } catch (error) {
      setMessage((error as Error).message);
    }
  };

  const upload = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    setMessage('');
    try {
      const result = await api.uploadSheet(await file.arrayBuffer());
      setMessage(`Sheet saved: ${result.rowCount} campaigns.${result.checking ? ' Checking them now…' : loggedIn ? '' : ' Now log in to Ribit to check them.'}`);
      onChange();
    } catch (error) {
      setMessage((error as Error).message);
    }
  };

  const toggle = (name: string) => {
    const next = new Set(open);
    if (next.has(name)) next.delete(name);
    else next.add(name);
    setOpen(next);
  };

  const correct = campaigns.filter((c) => verdictOf(c).label === 'All correct').length;
  const wrong = campaigns.filter((c) => !c.errors.length && c.wrong).length;
  const failed = campaigns.filter((c) => c.errors.length).length;
  const shown = showCorrect ? campaigns : campaigns.filter((c) => verdictOf(c).label !== 'All correct');

  return (
    <>
      <section className="setup-grid">
        <div className={`card setup-card ${loggedIn ? 'done' : ''}`}>
          <span className="step-mark" aria-hidden>{loggedIn ? '✓' : '1'}</span>
          <div>
            <h2>Ribit login</h2>
            <p className="muted">{loggedIn ? `Logged in ${formatTime(status?.sessionSavedAt)}.` : 'Log in once; you type your password into Ribit only.'}</p>
            <button className={loggedIn ? 'button secondary' : 'button'} disabled={busy} onClick={login}>
              {loggedIn ? 'Log in again' : 'Log in to Ribit'}
            </button>
          </div>
        </div>
        <div className={`card setup-card ${hasSheet ? 'done' : ''}`}>
          <span className="step-mark" aria-hidden>{hasSheet ? '✓' : '2'}</span>
          <div className="grow">
            <h2>Google Sheet</h2>
            {status?.googleSheetUrl ? (
              <>
                <p className="muted">
                  {googleConnected
                    ? `Linked. The latest version is downloaded before every check${status.sheet ? ` (last copy: ${status.sheet.rowCount} campaigns, ${formatTime(status.sheetUpdatedAt)})` : ''}.`
                    : 'Linked. Connect the Google account that can open this sheet.'}
                </p>
                <p className="sheet-link"><a href={status.googleSheetUrl} target="_blank" rel="noreferrer">{status.googleSheetUrl}</a></p>
                <div className="row">
                  <button className={googleConnected ? 'button secondary' : 'button'} disabled={busy} onClick={connectGoogle}>
                    {googleConnected ? 'Reconnect Google account' : 'Connect Google account'}
                  </button>
                  <button className="link" disabled={busy} onClick={() => { setSheetLink(status.googleSheetUrl ?? ''); setEditingLink(true); }}>Change link</button>
                </div>
              </>
            ) : (
              <p className="muted">Paste the link to your Google Sheet. It is downloaded fresh before every check, so you never upload it again.</p>
            )}
            {(!status?.googleSheetUrl || editingLink) && (
              <div className="row">
                <input className="input grow" placeholder="https://docs.google.com/spreadsheets/d/…" value={sheetLink} onChange={(e) => setSheetLink(e.target.value)} />
                <button className="button" disabled={busy || !sheetLink.trim()} onClick={saveLink}>Save link</button>
              </div>
            )}
            <label className={`link small ${busy ? 'disabled' : ''}`}>
              Or upload an .xlsx file instead
              <input type="file" accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" onChange={upload} disabled={busy} hidden />
            </label>
          </div>
        </div>
      </section>
      {message && <p className="hint">{message}</p>}

      <section className="card">
        <div className="card-head">
          <h2>Results</h2>
          <div className="row">
            {status?.reportUpdatedAt && <span className="muted">Checked {formatTime(status.reportUpdatedAt)}</span>}
            <button className="button" disabled={busy || !loggedIn || !hasSheet} onClick={checkAll}>Check all campaigns again</button>
          </div>
        </div>

        {!campaigns.length && (
          <p className="muted">
            {!loggedIn || !hasSheet
              ? 'Link your Google Sheet and log in to Ribit. Every campaign is then checked automatically.'
              : busy ? 'Checking…' : 'No results yet. Click "Check all campaigns again".'}
          </p>
        )}

        {campaigns.length > 0 && (
          <>
            <div className="tiles">
              <div className="tile on static"><span className="muted">Campaigns</span><strong>{campaigns.length}</strong></div>
              <div className="tile on static"><span className="pill pill-ok">All correct</span><strong>{correct}</strong></div>
              <div className="tile on static"><span className="pill pill-wrong">Have wrong values</span><strong>{wrong}</strong></div>
              <div className="tile on static"><span className="pill pill-error">Could not check</span><strong>{failed}</strong></div>
            </div>
            {correct > 0 && (
              <label className="check-toggle">
                <input type="checkbox" checked={showCorrect} onChange={(e) => setShowCorrect(e.target.checked)} />
                {correct > 1 ? `Show the ${correct} campaigns that are all correct` : 'Show the campaign that is all correct'}
              </label>
            )}
            {!shown.length && <p className="ok-text">Every campaign matches the sheet.</p>}
            <div className="campaign-list">
              {shown.map((campaign) => {
                const verdict = verdictOf(campaign);
                // Campaigns with problems start open.
                const expanded = open.has(campaign.name) !== (verdict.label !== 'All correct');
                return (
                  <div key={campaign.name} className="campaign">
                    <button className="campaign-head" aria-expanded={expanded} onClick={() => toggle(campaign.name)}>
                      <span className="chevron" aria-hidden>{expanded ? '▾' : '▸'}</span>
                      <span className="campaign-name">
                        {campaign.name}
                        {campaign.ribit && <span className="ribit-link">Compared with Ribit: {campaign.ribit.title}</span>}
                      </span>
                      <span className="muted small">{campaign.ok} correct{campaign.notInRibit.length ? ` · ${campaign.notInRibit.length} not in Ribit` : ''}</span>
                      <span className={verdict.className}>{verdict.label}</span>
                    </button>
                    {expanded && campaign.ribit?.url && (
                      <p className="ribit-open"><a href={campaign.ribit.url} target="_blank" rel="noreferrer">Open this campaign in Ribit</a></p>
                    )}
                    {expanded && (
                      <div className="table-wrap">
                        <table>
                          <thead>
                            <tr><th>Sheet column</th><th>In the sheet</th><th>In Ribit</th><th>Result</th><th>Details</th></tr>
                          </thead>
                          <tbody>
                            {campaign.rows.map((row, i) => (
                              <tr key={i} className={row.Status === 'WRONG' || row.Status === 'ERROR' ? 'problem' : ''}>
                                <td>{row.Field || '—'}</td>
                                <td className="value">{row['Sheet value'] || <span className="muted">(empty)</span>}</td>
                                <td className="value">{row.Status === 'FIELD NOT FOUND' ? <span className="muted">—</span> : row['Ribit value'] || <span className="muted">(empty)</span>}</td>
                                <td><span className={statusClass(row.Status)}>{RESULT_LABEL[row.Status] ?? row.Status}</span></td>
                                <td className="muted small">{row.Note}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
            <p className="hint">
              "Not in Ribit" means the field was not found on the Ribit campaign page, so it was not compared. Fields left blank in the sheet are not compared.
              To compare it anyway, link it to a field in <strong>Field mapping</strong>. <button className="link" onClick={onShowAll}>See every field in one table</button>
            </p>
          </>
        )}
      </section>
    </>
  );
}

function ReportView({ reportUpdatedAt }: { reportUpdatedAt: string | null }) {
  const [rows, setRows] = useState<ReportRow[]>([]);
  const [error, setError] = useState('');
  const [statuses, setStatuses] = useState<Set<ReportStatus>>(new Set(['WRONG', 'FIELD NOT FOUND', 'ERROR']));
  const [campaign, setCampaign] = useState('');
  const [search, setSearch] = useState('');

  useEffect(() => {
    api.report().then((report) => {
      setRows(report.rows);
      setError('');
    }, (e: Error) => setError(`Could not read report.csv: ${e.message}`));
  }, [reportUpdatedAt]);

  const counts = useMemo(() => {
    const result: Record<string, number> = {};
    rows.forEach((row) => (result[row.Status] = (result[row.Status] ?? 0) + 1));
    return result;
  }, [rows]);
  const campaigns = useMemo(() => [...new Set(rows.map((row) => row.Campaign))], [rows]);
  const problemCampaigns = useMemo(() => new Set(rows.filter((r) => r.Status !== 'OK').map((r) => r.Campaign)).size, [rows]);

  const shown = rows.filter((row) =>
    statuses.has(row.Status) &&
    (!campaign || row.Campaign === campaign) &&
    (!search || Object.values(row).some((value) => value.toLowerCase().includes(search.toLowerCase())))
  );

  const toggle = (status: ReportStatus) => {
    const next = new Set(statuses);
    if (next.has(status)) next.delete(status);
    else next.add(status);
    setStatuses(next);
  };

  if (!rows.length) {
    return (
      <section className="card">
        <h2>Report</h2>
        {error ? <p className="error-text">{error}</p> : <p className="muted">No report yet. Run a check from the Campaigns page.</p>}
      </section>
    );
  }

  return (
    <section className="card">
      <div className="card-head">
        <h2>Report</h2>
        <span className="muted">Updated {formatTime(reportUpdatedAt)} · {campaigns.length} campaigns, {problemCampaigns} with problems</span>
      </div>
      <div className="tiles">
        {STATUSES.map((status) => (
          <button key={status} className={`tile ${statuses.has(status) ? 'on' : ''}`} aria-pressed={statuses.has(status)} onClick={() => toggle(status)}>
            <span className={statusClass(status)}>{status}</span>
            <strong>{counts[status] ?? 0}</strong>
          </button>
        ))}
      </div>
      <div className="row">
        <select className="input" value={campaign} onChange={(e) => setCampaign(e.target.value)}>
          <option value="">All campaigns</option>
          {campaigns.map((name) => <option key={name}>{name}</option>)}
        </select>
        <input className="input" placeholder="Search values" value={search} onChange={(e) => setSearch(e.target.value)} />
      </div>
      <div className="table-wrap">
        <table>
          <thead>
            <tr><th>Campaign</th><th>Field</th><th>Sheet value</th><th>Ribit value</th><th>Status</th><th>Note</th></tr>
          </thead>
          <tbody>
            {shown.map((row, i) => (
              <tr key={i} className={row.Status === 'OK' ? '' : 'problem'}>
                <td>{row.Campaign}</td>
                <td>{row.Field}</td>
                <td className="value">{row['Sheet value'] || <span className="muted">(empty)</span>}</td>
                <td className="value">{row['Ribit value'] || <span className="muted">(empty)</span>}</td>
                <td><span className={statusClass(row.Status)}>{row.Status}</span></td>
                <td className="muted">{row.Note}</td>
              </tr>
            ))}
            {!shown.length && <tr><td colSpan={6} className="muted">Nothing matches these filters.</td></tr>}
          </tbody>
        </table>
      </div>
    </section>
  );
}

/** Which tab or step a field from an inspect section is on. */
function locationOf(section: string): Pick<FieldMapping, 'tab' | 'step'> {
  const tab = section.match(/^Tab: (.+)$/);
  if (tab) return { tab: tab[1] };
  const step = section.match(/^Step: (.+) \(https?:\/\/.+\)$/);
  if (step) return { step: step[1] };
  return {};
}

function guessType(value: string): FieldType {
  if (/^(true|false)$/.test(value)) return 'boolean';
  if (/^\d{4}-\d{2}-\d{2}|^\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}$|[a-z]{3,9} \d{1,2},? \d{4}/i.test(value)) return 'date';
  if (/^[\s$€£₹(+-]*[\d.,]+\s*[%kmb)]?$/i.test(value)) return 'number';
  return 'text';
}

function MappingView({ status, onSaved }: { status: Status | null; onSaved: () => void }) {
  const [config, setConfig] = useState<Config | null>(null);
  const [problems, setProblems] = useState<string[]>([]);
  const [message, setMessage] = useState('');
  const [inspectUrl, setInspectUrl] = useState('');
  const [inspecting, setInspecting] = useState(false);
  const [inspected, setInspected] = useState<InspectResult | null>(null);
  const [inspectError, setInspectError] = useState('');
  const columns = status?.sheet?.columns ?? [];

  useEffect(() => {
    api.mapping().then((result) => {
      setConfig(result.config);
      setProblems(result.problems);
    }, (e: Error) => setMessage(e.message));
  }, []);

  if (!config) return <p className="muted">{message || 'Loading…'}</p>;

  const update = (patch: Partial<Config>) => setConfig({ ...config, ...patch });
  const updateField = (index: number, patch: Partial<FieldMapping>) =>
    update({ fields: config.fields.map((field, i) => (i === index ? { ...field, ...patch } : field)) });
  const removeField = (index: number) => update({ fields: config.fields.filter((_, i) => i !== index) });

  const addFromPage = (column: string, label: string, selector: string | undefined, section: string, type: FieldType) => {
    if (!column) return;
    // Map by label when the page has one; a selector only when it does not.
    const mapping: FieldMapping = { column, ...(label ? { label } : { selector }), ...locationOf(section), type };
    update({ fields: [...config.fields.filter((f) => f.column !== column), mapping] });
  };

  const runInspect = async () => {
    setInspecting(true);
    setInspectError('');
    try {
      setInspected(await api.inspect(inspectUrl.trim()));
    } catch (error) {
      setInspectError((error as ApiError).body?.loginExpired ? 'Login expired. Run "npm run login" in the terminal, then try again.' : (error as Error).message);
    } finally {
      setInspecting(false);
      onSaved();
    }
  };

  const save = async () => {
    setMessage('');
    try {
      await api.saveMapping(config);
      setProblems([]);
      setMessage('Mapping saved to field-mapping.json.');
      onSaved();
    } catch (error) {
      const body = (error as ApiError).body;
      setProblems((body?.problems as string[]) ?? []);
      setMessage((error as Error).message);
    }
  };

  const columnOptions = (value: string) => (
    <>
      <option value="">{columns.length ? 'Choose a column' : 'Upload your sheet (.xlsx) first'}</option>
      {columns.map((column) => <option key={column}>{column}</option>)}
      {value && !columns.includes(value) && <option>{value}</option>}
    </>
  );

  return (
    <>
      <section className="card">
        <h2>1. Inspect one campaign</h2>
        <p className="hint">Paste a Ribit campaign URL. The page is opened read-only and every field it shows is listed, tab by tab.</p>
        <div className="row">
          <input className="input grow" placeholder="https://app.ribit.ai/…" value={inspectUrl} onChange={(e) => setInspectUrl(e.target.value)} />
          <button className="button" disabled={inspecting || !/^https?:\/\//.test(inspectUrl.trim()) || !status?.sessionSavedAt} onClick={runInspect}>
            {inspecting ? 'Inspecting…' : 'Inspect'}
          </button>
        </div>
        {!status?.sessionSavedAt && <p className="hint">Log in first: run <code>npm run login</code> in the terminal.</p>}
        {inspectError && <p className="error-text">{inspectError}</p>}
        {inspected && (
          <div className="inspect">
            <p className="muted">{inspected.title} · {inspected.url}{inspected.blockedRequests.length ? ` · blocked ${inspected.blockedRequests.length} write request(s)` : ''}</p>
            {inspected.skipped.map((s) => <p key={s} className="error-text">Skipped {s}</p>)}
            {inspected.sections.map(({ section, snapshot }) => (
              <div key={section} className="inspect-section">
                <h3>{section}</h3>
                <table>
                  <thead>
                    <tr><th>Label on page</th><th>Current value</th><th>Matches sheet column</th></tr>
                  </thead>
                  <tbody>
                    {[
                      ...snapshot.fields.map((f) => ({ label: f.label, value: f.value, selector: f.selectors[0], note: f.labelSource === 'nearby' ? 'label guessed from nearby text' : f.labelSource === 'placeholder' ? 'label is a placeholder' : !f.label && !f.selectors[0] ? 'no label or stable selector: cannot be mapped' : '' })),
                      ...snapshot.pairs.map((p) => ({ label: p.label, value: p.value, selector: undefined, note: p.kind }))
                    ].map((item, i) => {
                      const mapped = config.fields.find((f) => (item.label ? f.label === item.label : f.selector === item.selector) && (f.tab ?? '') === (locationOf(section).tab ?? '') && (f.step ?? '') === (locationOf(section).step ?? ''));
                      const mappable = Boolean(item.label || item.selector);
                      return (
                        <tr key={i} className={mapped ? 'mapped' : ''}>
                          <td>
                            {item.label || <span className="muted">(no label){item.selector ? ` ${item.selector}` : ''}</span>}
                            {item.note && <div className="note">{item.note}</div>}
                          </td>
                          <td className="value">{item.value || <span className="muted">(empty)</span>}</td>
                          <td>
                            <select
                              className="input"
                              disabled={!mappable}
                              value={mapped?.column ?? ''}
                              onChange={(e) => addFromPage(e.target.value, item.label, item.selector, section, guessType(item.value))}
                            >
                              {columnOptions(mapped?.column ?? '')}
                            </select>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            ))}
          </div>
        )}
      </section>

      <section className="card">
        <div className="card-head">
          <h2>2. Confirm the mapping</h2>
          <button className="button" onClick={save}>Save mapping</button>
        </div>
        {message && <p className={problems.length ? 'error-text' : 'hint'}>{message}</p>}
        {problems.length > 0 && <ul className="error-text">{problems.map((p) => <li key={p}>{p}</li>)}</ul>}

        <div className="grid">
          <label>Campaign name column
            <select className="input" value={config.campaignNameColumn.startsWith('TODO') ? '' : config.campaignNameColumn} onChange={(e) => update({ campaignNameColumn: e.target.value })}>
              {columnOptions(config.campaignNameColumn.startsWith('TODO') ? '' : config.campaignNameColumn)}
            </select>
          </label>
          <label>Campaign URL column
            <select className="input" value={config.urlColumn} onChange={(e) => update({ urlColumn: e.target.value })}>
              {columnOptions(config.urlColumn)}
            </select>
          </label>
          <label>Dates in the sheet
            <select className="input" value={config.dateOrder.sheet} onChange={(e) => update({ dateOrder: { ...config.dateOrder, sheet: e.target.value as DateOrder } })}>
              {DATE_ORDERS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
            </select>
          </label>
          <label>Dates in Ribit
            <select className="input" value={config.dateOrder.ribit} onChange={(e) => update({ dateOrder: { ...config.dateOrder, ribit: e.target.value as DateOrder } })}>
              {DATE_ORDERS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
            </select>
          </label>
          <label>Decimal separator
            <select className="input" value={config.decimalSeparator} onChange={(e) => update({ decimalSeparator: e.target.value as '.' | ',' })}>
              <option value=".">Point (1,234.56)</option>
              <option value=",">Comma (1.234,56)</option>
            </select>
          </label>
        </div>

        <div className="table-wrap">
          <table>
            <thead>
              <tr><th>Sheet column</th><th>Ribit label or selector</th><th>Tab / step</th><th>Compare as</th><th /></tr>
            </thead>
            <tbody>
              {config.fields.map((field, i) => (
                <tr key={i}>
                  <td>
                    <select className="input" value={field.column} onChange={(e) => updateField(i, { column: e.target.value })}>
                      {columnOptions(field.column)}
                    </select>
                  </td>
                  <td>{field.label ? `label: ${field.label}` : `selector: ${field.selector}`}</td>
                  <td>{field.tab ? `tab: ${field.tab}` : field.step ? `step: ${field.step}` : <span className="muted">main page</span>}</td>
                  <td>
                    <select className="input" value={field.type ?? 'text'} onChange={(e) => updateField(i, { type: e.target.value as FieldType })}>
                      {FIELD_TYPES.map((t) => <option key={t}>{t}</option>)}
                    </select>
                  </td>
                  <td><button className="button secondary small" onClick={() => removeField(i)}>Remove</button></td>
                </tr>
              ))}
              {!config.fields.length && <tr><td colSpan={5} className="muted">No fields yet. Inspect a campaign above and choose a column for each field.</td></tr>}
            </tbody>
          </table>
        </div>
      </section>
    </>
  );
}
