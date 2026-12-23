# Ribit Campaign Checker

Checks that campaigns in Ribit (https://app.ribit.ai) match the campaign
Google Sheet. It reads the Ribit pages with Playwright and compares values
with plain code (no AI). It is **read-only**:

- It only clicks tabs (`role="tab"`), and refuses anything labelled Save,
  Submit, Launch, Send, Delete or similar.
- Write requests from the page (PUT, PATCH, DELETE and GraphQL mutations)
  are blocked at the network level.
- Your password is never asked for or stored. Only the browser session is
  saved, in `.auth/` (git-ignored).

## Start guide

1. **Install** (once):
   ```bash
   cd ribit-campaign-checker
   npm install
   npx playwright install chromium
   ```
2. **Start:** `npm run ui`, then open **http://localhost:4400**. Keep the
   terminal open while you use it (Ctrl+C stops it).
3. **Link your Google Sheet** (once): paste the sheet's link and click **Save
   link**, then **Connect Google account**. A browser opens; sign in to Google
   with an account that can open the sheet. It closes by itself once the sheet
   shows. From then on the latest version of the sheet (every tab) is
   downloaded before each check, so it never has to be uploaded. The sheet
   stays private; only the Google session is saved, in `.auth/`.
   (Uploading an .xlsx file still works if you prefer.)
4. **Click "Log in to Ribit":** a browser window opens. Log in there; it closes
   by itself when you are in.
5. **Every campaign is checked automatically** and the **Results** page shows
   each campaign as "All correct", "N wrong" or "Could not check". Click a
   campaign to see every field: the sheet value, the Ribit value and whether
   they match.

After that, logging in again or connecting Google re-checks everything,
and **Check all campaigns again** does it on demand.

### How columns are matched

No setup is needed: each sheet column is compared with the Ribit field of the
same name (for example "Daily Budget" with "Daily budget"; the word
"campaign" and plurals are ignored). The campaign name and URL columns are
found automatically. A column with no field of that name in Ribit is shown as
"Not in Ribit" and is not compared. If a column has a different name in Ribit,
link it on the **Field mapping** page; once a mapping is saved, it is used
instead of matching by name. Put columns that should never be checked (notes,
owner) in `"ignoredColumns"` in `field-mapping.json`.

`.env` holds the OpenAI (ChatGPT) settings for future use; the checks do not
use AI.

## Commands

| Command | What it does |
| --- | --- |
| `npm run login` | Opens a visible browser for you to log in; it closes by itself and saves the session. (The UI's button does the same.) |
| `npm run inspect -- "<campaign url>"` | Lists every label, field and current value on a campaign page, tab by tab. Add `--headed` to watch. Full output goes to `inspect-output/`. |
| `npm run check -- "<campaign name>"` | Checks one campaign. |
| `npm run check` | Checks every campaign in `campaigns.xlsx`. |
| `npm run ui` | Builds and opens the web UI at http://localhost:4400 |
| `npm test` | Runs the tests. |

If the login has expired, every command stops with:
`STOPPED: Your Ribit login has expired... Run "npm run login"`.

## Command-line workflow (without the UI)

1. `npm run login`
2. Download the sheet as Excel (File > Download > Microsoft Excel (.xlsx))
   and upload it in the UI, or save it in this folder as `campaigns.xlsx`. It
   must have a `Campaign URL` column. The first worksheet with data is used
   (set `"worksheet"` in `field-mapping.json` to pick another); the first
   non-empty row is the header. Links work too: a URL cell showing "Open" uses
   the link behind it. A `campaigns.csv` is still read if there is no xlsx.
3. `npm run inspect -- "<one campaign url>"` and note the labels for each
   sheet column.
4. Fill in `field-mapping.json`, or use the **Field mapping** page in the UI.
5. Test one campaign: `npm run check -- "<campaign name>"`
6. Check them all: `npm run check`
7. Open `report.csv`, or the **Report** page in the UI.

## field-mapping.json

```json
{
  "campaignNameColumn": "Campaign Name",
  "urlColumn": "Campaign URL",
  "worksheet": null,
  "waitForSelector": null,
  "dateOrder": { "sheet": "MDY", "ribit": "MDY" },
  "decimalSeparator": ".",
  "numberTolerance": 0.005,
  "fields": [
    { "column": "Daily Budget", "label": "Daily budget", "tab": "Budget", "type": "number" },
    { "column": "Start Date", "label": "Start date", "type": "date" },
    { "column": "Objective", "selector": "select[name=\"objective\"]" }
  ]
}
```

- Each field uses either `label` (the text `inspect` prints) or `selector`
  (a selector `inspect` printed). Use `labelIndex` when several fields share
  a label.
- `tab` opens that tab first. `step` visits that wizard step's link first.
- `type` is `text` (default), `number`, `date` or `boolean`.
- `dateOrder` says how to read numeric dates such as `03/04/2026`. Real
  date cells in the xlsx are read exactly, whatever this is set to.

## How values are compared

- **text**: extra spaces, letter case and curly quotes are ignored.
- **number**: `$1,000.00`, `1000`, `USD 1000` and `1K` are equal. So are
  `12.5%` and `12.5`. Differences up to `numberTolerance` count as equal.
- **date**: `2026-03-04`, `3/4/2026`, `Mar 4, 2026` and
  `Wednesday, March 4 2026` are equal (times are ignored).
- **boolean**: yes/true/on/1/checked versus no/false/off/0.

## report.csv

Columns: Campaign, Field, Sheet value, Ribit value, Status, Note.

| Status | Meaning |
| --- | --- |
| OK | Values match |
| WRONG | Values differ |
| FIELD NOT FOUND | The mapped label or selector is not on the page |
| ERROR | The page or field could not be read (for example a missing URL) |
# ribit-campaign-checker
