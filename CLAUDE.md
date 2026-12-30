# Lewis Jail Roster — Project Context

## Standing rules (every session, before any work)
1. Always paste the full, real diff (`git diff` output). Never a summary.
2. Never commit until the user replies "commit", with one exception (added 2026-12-30 by the user): look and feel / theme changes to just the page, with no data change. For those, commit and push on your own, paste the full diff and a brief summary in the reply, and open a draft PR. Anything that touches data, scrapers, parsers or stored files still waits for "commit".
3. A release labeled `official` must have a release time that actually
   parses. Otherwise it's `observed` (our scrape time).
4. Test edge cases and list the actual cases run: blank, unparseable, small
   populations, reappearance (a released booking listed again), rebuild/error
   pages.
5. Flag anything uncertain and ask, instead of deciding silently.
6. `git pull` before auditing, so the checkout matches deployed `main`.
7. Do data repairs inside the scraper (idempotent, only acting while the bad
   rows still exist), never as hand edits to `data/`: the cron commits data
   every run. After a repair merges, check the next run kept the counts.

## Pending verification
Built and merged but not yet seen in production. Remove an item once it's
confirmed, noting the date and evidence.
1. **Reappearance** (added 2026-12-09): the first real `REAPPEARED` line in a
   run log. Check that booking keeps its earlier release in
   `releaseReversals` and has no duplicate record.

**Verified:**
- 2026-12-09: Upgraded-split repair (`repairUpgradedSplits()`, PR #4). First
  run after the merge (run 48378404927, 18:49 UTC) logged 6 `REPAIRED` lines
  and went from 702 rows to 696 (no new bookings that run), 142 in custody.
  The next run (48378492391) logged none.

## What it is
A public jail roster monitor for Lewis County, WA, built from the same
template as `recordwatch/cowlitz-county-monitor` (itself modeled on the Kitsap
monitor). Scrapes the jail roster about every 20 minutes, tracks bookings and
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
  `releaseSource: 'official'` with `releasedTo`. Only a release time that
  parses counts as a match, since `toLocalIso()` returns the raw text when
  it doesn't (fixed 2026-12-09; 0 bad values in the data then). "Parses"
  means `isLocalIso()` in `scrapers/lewis.js`: the right shape and every part
  in range. Until 2026-12-27 only the shape was checked, so an impossible
  time like "25:99:00" passed, both here and for booking times (where it
  would have been read as a rebooking, releasing the real booking); 0 bad
  values in the data then. Not found, unparseable or ambiguous →
  `releaseSource: 'observed'` (scrape time, ~20 min accuracy), and later runs
  retry the match for two days. The next-booking bound was added 2026-12-09:
  without it the retry stamped a person's one real release onto a false
  release of the same stay. That left 6 split bookings with both halves
  `official`, which `repairUpgradedSplits()` merges (`UPGRADED_SPLITS` in
  `scrape.js`; each confirmed from the data's git history: the original was
  released `observed` in the same run its corrected duplicate first
  appeared). Two similar-looking pairs are real rebookings and are left as
  they are: 418267 (2026-10-11 / 10-12) and 423987 (2026-12-03 / 12-07),
  where the first booking was released `official` when it ended.
- Reappearance: if a booking marked released is listed again, it goes back
  to `in_custody`, the run logs `REAPPEARED`, and the undone release is kept
  in `releaseReversals` (`{ releasedAt, releaseSource, releasedTo,
  reversedAt }`, oldest first; added 2026-12-09, same as Clark). Before that
  the release was silently erased. 0 reversals in the data then.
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
- Tests: `npm test` (parser header checks, release matching, release labels
  and reappearance: end-to-end runs of `scrape.js` against built pages in a
  throwaway `DATA_DIR`).

## Scheduling (important)
- GitHub's own `schedule:` cron is unreliable for small repos — Kitsap's
  measured gaps were 3–9 hours (median ~5.5 h), not 30 minutes.
- The real trigger is an external **cron-job.org** job that POSTs about
  every 20 minutes (measured 2026-12-21: median gap 17 min over the last 100 runs) to
  `https://api.github.com/repos/recordwatch/lewis-county-monitor/actions/workflows/scrape.yml/dispatches`
  with body `{"ref":"main"}`. The workflow's own `schedule:` stays as a backup.
- Each cron-job.org job has its own fine-grained GitHub token (Actions:
  read & write); it is not one shared token (corrected 2026-12-27). This
  repo's is **"all repos - token"**, which **expires Aug 20, 2027** (there is no Lewis-named token in GitHub's list on 2026-12-27, so this is a guess; confirm from a run). After
  that, runs silently fall back to GitHub's slow schedule: renew it and
  update the job's `Authorization` header before then. To see which token a job sends, open its latest attempt's DETAILS in
  cron-job.org: GitHub's reply header `github-authentication-token-expiration`
  is that token's expiry date.

## Data files
- `data/change_log.json` — every booking ever seen, newest `bookedAt` first
- `data/stats.json` — precomputed stats (`stats.js`)
- `data/status.json` — `{ inCustody, lastUpdated }`

## Look
- Gray look since 2026-12-30, shared with wajaildata.org: palette in `frontend/src/theme.css` (from `mason-jail-roster` `GRAY_COLORS`), Barlow Condensed headings, Lato body, Cardo italic names in a lighter card, charcoal top bar, double line kept under the header
- Light only: dark mode and its toggle were removed (user's call); page is cream `#F2EFE6`, name cards `#FBF9F4`
- Red, yellow and green are only for data, never decoration; no blue
- Dates read like the dateline at the top (`prettyDateTime` and `longDateTime` in `frontend/src/format.js`)

## Local dev
- `ROSTER_HTML_FILE=r.html RELEASES_HTML_FILE=rel.html node scrape.js` parses saved pages
- Frontend: copy `data/*.json` into `frontend/public/data/`, then `cd frontend && npm run dev`
