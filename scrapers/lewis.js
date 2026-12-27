import fs from 'fs';
import * as cheerio from 'cheerio';

const BASE_URL = 'https://jail.lewiscountywa.gov';
export const ROSTER_URL = `${BASE_URL}/roster.html`;
export const RELEASES_URL = `${BASE_URL}/releases.html`;

const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:140.0) Gecko/20100101 Firefox/140.0',
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.5'
};

// Per-request cap. A stalled connection would otherwise hang the Actions job.
const REQUEST_TIMEOUT_MS = 30_000;

async function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// Retry wrapper. Backoff: 2s, 5s, 10s.
async function getWithRetry(url, attempts = 3) {
  const backoff = [2000, 5000, 10000];
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.text();
    } catch (err) {
      lastErr = err;
      if (i < attempts - 1) {
        console.error(`  Request failed (attempt ${i + 1}/${attempts}): ${err.message} — retrying in ${backoff[i] / 1000}s`);
        await delay(backoff[i]);
      }
    }
  }
  throw lastErr;
}

function clean(text) {
  return (text || '').replace(/\s+/g, ' ').trim();
}

// "$2,500" -> 2500. Blank or $0 -> null.
function parseDollars(text) {
  const m = (text || '').match(/\$\s*([\d,]+\.?\d*)/);
  if (!m) return null;
  const v = parseFloat(m[1].replace(/,/g, ''));
  return v > 0 ? v : null;
}

// Lewis prints Pacific local time as "19:01:00 10/09/2026". Store it as
// "2026-10-09T19:01:00" so it sorts as a string and browsers parse it.
function toLocalIso(text) {
  const m = clean(text).match(/^(\d{2}):(\d{2}):(\d{2}) (\d{2})\/(\d{2})\/(\d{4})$/);
  if (!m) return clean(text) || null;
  const [, hh, mi, ss, mo, dd, yyyy] = m;
  return `${yyyy}-${mo}-${dd}T${hh}:${mi}:${ss}`;
}

// True only for a real local time, YYYY-MM-DDTHH:MM:SS with every part in
// range. The time parser returns the county's raw text when it can't parse
// it, and a shape-only check also let impossible values through ("25:99:00"
// became "T25:99:00"), so callers use this instead (added 2026-12-27).
export function isLocalIso(text) {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})$/.exec(text || '');
  if (!m) return false;
  const [y, mo, d, h, mi, s] = m.slice(1).map(Number);
  const day = new Date(Date.UTC(y, mo - 1, d));
  return day.getUTCFullYear() === y && day.getUTCMonth() === mo - 1 && day.getUTCDate() === d &&
    h <= 23 && mi <= 59 && s <= 59;
}

// Columns are read by position, so check each table's header row first: if
// the county reorders, renames, adds or drops a column, stop instead of
// storing names, times and charges in the wrong fields. Only the table's own
// <thead> is read (the roster table holds the charge sub-tables, which have
// theads of their own). Header text as on the live pages, 2026-12-09.
export const ROSTER_HEADERS = ['Name', 'Number', 'Booked At', 'Notify on Release'];
export const CHARGE_HEADERS = ['Arrest Date', 'Arresting Agency', 'Court', 'Billing Agency',
  'Bond Type', 'Bond Amount', 'Warrant/Citation#', 'Description'];
export const RELEASE_HEADERS = ['Name', 'Released At', 'Released To'];

function headersOf($, table) {
  return $(table).first().children('thead').find('th').toArray().map(th => clean($(th).text()));
}

function sameHeaders(found, expected) {
  return found.length === expected.length && found.every((h, i) => h === expected[i]);
}

function checkHeaders($, table, expected, what) {
  const found = headersOf($, table);
  if (!sameHeaders(found, expected)) {
    throw new Error(`${what}: column headers changed (expected ${JSON.stringify(expected)}, got ${JSON.stringify(found)})`);
  }
}

// The roster's "Number" is a per-person inmate number that is reused across
// bookings, so a booking is identified by inmate number + booking time.
export function bookingId(inmateNumber, bookedAt) {
  return `${inmateNumber}-${(bookedAt || '').replace(/\D/g, '')}`;
}

// Each inmate is a <tr class="name"> row followed by a hidden row holding a
// charges sub-table. Everything is on one page.
// A changed roster header throws (the run stops, nothing written). A changed
// charge sub-table header only skips that person's charges, so the charges
// we already have are kept (scrape.js never overwrites with an empty list);
// it is returned as chargeHeaderError for the caller to log.
export function parseRoster(html) {
  const $ = cheerio.load(html);
  const inmates = [];
  let chargeHeaderError = null;
  checkHeaders($, '#main-table', ROSTER_HEADERS, 'Roster');

  $('#main-table > tbody > tr.name').each((_, row) => {
    const cells = $(row).children('td');
    const name = clean($(cells[0]).text());
    const inmateNumber = clean($(cells[1]).text());
    const bookedAt = toLocalIso($(cells[2]).text());
    if (!inmateNumber || !name) return;

    const charges = [];
    const sub = $(row).next('tr').find('table.sub-table').first();
    const subHeaders = sub.length ? headersOf($, sub) : CHARGE_HEADERS;
    if (!sameHeaders(subHeaders, CHARGE_HEADERS)) {
      chargeHeaderError ??= `Charges: column headers changed (expected ${JSON.stringify(CHARGE_HEADERS)}, got ${JSON.stringify(subHeaders)})`;
    } else sub.find('tbody tr').each((_, tr) => {
      // toArray() rather than .map().get(): cheerio's map drops null results,
      // which would shift every column after an empty cell.
      const tds = $(tr).find('td').toArray().map(td => clean($(td).text()) || null);
      if (!tds[7]) return;
      charges.push({
        description:     tds[7],
        arrestDate:      toLocalIso(tds[0]),
        arrestingAgency: tds[1],
        court:           tds[2],
        billingAgency:   tds[3],
        bondType:        tds[4],
        bondAmount:      parseDollars(tds[5]),
        warrantNumber:   tds[6]
      });
    });

    const bondTotal = charges.reduce((sum, c) => sum + (c.bondAmount || 0), 0);

    inmates.push({
      id: bookingId(inmateNumber, bookedAt),
      inmateNumber,
      name,
      bookedAt,
      // No booking-level agency on this site; the first charge's is the arrest.
      arrestingAgency: charges[0]?.arrestingAgency || null,
      bondTotal: bondTotal > 0 ? bondTotal : null,
      charges
    });
  });

  return { inmates, chargeHeaderError };
}

// "Completed Releases" lists recent releases with the real release time and
// destination, but no inmate number — callers must match on name.
// A changed header throws; fetchRecentReleases() then returns [] and release
// times fall back to observed (retried for two days).
export function parseReleases(html) {
  const $ = cheerio.load(html);
  const releases = [];
  checkHeaders($, '#main-table', RELEASE_HEADERS, 'Completed Releases');
  $('#main-table tr.name').each((_, row) => {
    const tds = $(row).children('td').toArray().map(td => clean($(td).text()));
    if (!tds[0]) return;
    releases.push({ name: tds[0], releasedAt: toLocalIso(tds[1]), releasedTo: tds[2] || null });
  });
  return releases;
}

// Set ROSTER_HTML_FILE / RELEASES_HTML_FILE to parse saved copies instead of
// fetching (handy for testing offline).
async function load(url, fileEnv) {
  return process.env[fileEnv] ? fs.readFileSync(process.env[fileEnv], 'utf-8') : getWithRetry(url);
}

export async function fetchRoster() {
  const { inmates, chargeHeaderError } = parseRoster(await load(ROSTER_URL, 'ROSTER_HTML_FILE'));
  if (chargeHeaderError) console.error(`${chargeHeaderError}; keeping the charges we already have`);
  return inmates;
}

// Non-fatal: a failed releases fetch just means release times fall back to
// "when we noticed", so return [] instead of throwing.
export async function fetchRecentReleases() {
  try {
    return parseReleases(await load(RELEASES_URL, 'RELEASES_HTML_FILE'));
  } catch (err) {
    console.error('Releases fetch failed:', err.message);
    return [];
  }
}
