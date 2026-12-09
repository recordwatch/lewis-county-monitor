# Lewis Jail Roster — Project Context

## What it is
A public jail roster monitor for Lewis County, WA, built from the same
template as `recordwatch/cowlitz-county-monitor` (itself modeled on the Kitsap
monitor). Scrapes the jail roster every 30 minutes, tracks bookings and
releases, and serves a static site.

## Sources
- https://jail.lewiscountywa.gov/roster.html — one static page. Each inmate is
  a `<tr class="name">` row (name, inmate number, booked-at) followed by a
  hidden row with a charges sub-table.
- https://jail.lewiscountywa.gov/releases.html — "Completed Releases": recent
  releases with official release time and destination ("Released To"), but
  **no inmate number**.

## Architecture
- **Scraper:** `scrape.js` (orchestrator) + `scrapers/lewis.js` (Cheerio parsing), Node 20 built-in fetch
- **Schedule:** `.github/workflows/scrape.yml`, cron every 30 min (backup only — see Scheduling)
- **Storage:** JSON committed to `data/` — no server, no database
- **Frontend:** React + Vite in `frontend/`, built and pushed to the `gh-pages` branch

## Key facts / gotchas
- "Number" is a **per-person** inmate number reused across bookings. A
  booking's `id` is `<inmateNumber>-<bookedAt digits>`.
- The county sometimes corrects a booking time after posting it, often a time
  posted a day in the future. People already in custody are also matched by
  inmate number: a new time is a correction (update `bookedAt` in place, the
  `id` keeps the original time) when it is at or before the previous run
  (`status.json` `lastUpdated`), or when the stored time was impossible
  (later than that booking's `firstSeen`). Otherwise it's a new booking and
  the old one is released. A blank or unparseable time keeps the booking and
  its last good time. Before this (fixed 2026-12-07) a correction logged a
  false release plus a duplicate; the 9 existing pairs are merged by
  `repairCorrectedBookings()` in `scrape.js`.
- Release time: when someone leaves the roster we look for exactly one
  same-name entry on the releases page released after their booking time
  and no later than that person's next booking (same inmate number), since a
  release after that belongs to the next booking. Found →
  `releaseSource: 'official'` with `releasedTo`. Not found or ambiguous →
  `releaseSource: 'observed'` (scrape time, ~30 min accuracy), and later runs
  retry the match for two days. The next-booking bound was added 2026-12-09:
  without it the retry stamped a person's one real release onto a false
  release of the same stay. That left 6 split bookings with both halves
  `official`, which `repairUpgradedSplits()` merges (`UPGRADED_SPLITS` in
  `scrape.js`; each confirmed from the data's git history: the original was
  released `observed` in the same run its corrected duplicate first
  appeared). Two similar-looking pairs are real rebookings and are left as
  they are: 418267 (2026-10-11 / 10-12) and 423987 (2026-12-03 / 12-07),
  where the first booking was released `official` when it ended.
- Tests: `npm test` (end-to-end runs of `scrape.js` against saved pages in a
  throwaway `DATA_DIR`).
- Names contain non-breaking spaces (U+00A0) between given names. `clean()`
  normalizes them; compare cleaned names only.
- No demographics, no housing location, no booking-level bond total
  (`bondTotal` is the sum of charge bond amounts) or agency (taken from the
  first charge).
- Agency/court codes (e.g. CENT, CHEH, SUP, LCD) are mapped to names in
  `stats.js` and `frontend/src/format.js`; unknown codes show as-is.
- Entries present on the very first scrape have `baseline: true`.
- Timestamps are Pacific local, `YYYY-MM-DDTHH:MM:SS`, so they sort as strings.
- Safety: if the roster comes back empty, or more than 10% **and** more than
  5 of the people in custody last run are missing from it by inmate number,
  the run exits non-zero without marking anyone released (was a 50% head
  count drop until 2026-12-09; backtest of 4,470 runs 2026-10-10..12-09: at
  most 7 of 155 people, 4.5%, left between two runs). Counting missing
  numbers also catches shifted columns under an unchanged header and junk
  new rows that hide losses. For a real large drop, run the workflow by hand
  with `allow_large_drop` checked (`ALLOW_LARGE_DROP=1`). An empty roster is
  never accepted.
- Column headers are checked before any table is read (`ROSTER_HEADERS`,
  `CHARGE_HEADERS`, `RELEASE_HEADERS` in `scrapers/lewis.js`, added
  2026-12-09), because columns are read by position. A changed roster header
  fails the run with nothing written. A changed charge sub-table header logs
  the error and keeps the charges we have. A changed releases header logs it
  and release times fall back to `observed` (retried for two days).
- Tests: `npm test` (parser header checks, and end-to-end runs of
  `scrape.js` against built pages in a throwaway `DATA_DIR`).

## Scheduling (important)
- GitHub's own `schedule:` cron is unreliable for small repos — Kitsap's
  measured gaps were 3–9 hours (median ~5.5 h), not 30 minutes.
- The real trigger is an external **cron-job.org** job that POSTs every 30
  minutes to
  `https://api.github.com/repos/recordwatch/lewis-county-monitor/actions/workflows/scrape.yml/dispatches`
  with body `{"ref":"main"}`. The workflow's own `schedule:` stays as a backup.
- It authenticates with a fine-grained GitHub token (Actions: read & write on
  the county repos only). **The token expires Aug 28, 2027** — after that, runs
  silently fall back to GitHub's slow schedule. Renew the token and update
  the cron-job.org job before then.

## Data files
- `data/change_log.json` — every booking ever seen, newest `bookedAt` first
- `data/stats.json` — precomputed stats (`stats.js`)
- `data/status.json` — `{ inCustody, lastUpdated }`

## Local dev
- `ROSTER_HTML_FILE=r.html RELEASES_HTML_FILE=rel.html node scrape.js` parses saved pages
- Frontend: copy `data/*.json` into `frontend/public/data/`, then `cd frontend && npm run dev`
