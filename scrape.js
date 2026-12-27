import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { fetchRoster, fetchRecentReleases, isLocalIso } from './scrapers/lewis.js';
import { nowLocalIso } from './utils.js';
import { buildStats } from './stats.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// DATA_DIR lets tests run the real scraper against a throwaway folder.
const STORAGE_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
fs.mkdirSync(STORAGE_DIR, { recursive: true });

const LOG_FILE    = path.join(STORAGE_DIR, 'change_log.json');
const STATS_FILE  = path.join(STORAGE_DIR, 'stats.json');
const STATUS_FILE = path.join(STORAGE_DIR, 'status.json');

// If more than this fraction of the people in custody last run (and more
// than MAX_DROP_PEOPLE people) are missing from the roster by inmate number,
// assume the page is broken or partial rather than a mass release, and stop
// before marking anyone released. Counting missing numbers, not the head
// count, also catches a page whose columns shifted under an unchanged header
// (every number turns to junk) and junk "new" rows hiding real losses.
// Backtest 2026-10-10..12-09, 4,470 runs: at most 7 of 155 people (4.5%)
// left between two runs, so 10% never trips on a normal day. Was a 50% head
// count drop (only above 20 people) before 2026-12-09. ALLOW_LARGE_DROP=1
// lets one run through when it's real (workflow_dispatch input
// allow_large_drop). Same limits as Clark, which counts heads.
const MAX_DROP_RATIO = 0.10;
const MAX_DROP_PEOPLE = 5;

function readJSON(file, fallback) {
  try {
    if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf-8'));
  } catch (e) {
    console.error(`Could not parse ${file}: ${e.message}`);
    process.exit(1); // never overwrite history with an empty array
  }
  return fallback;
}

function writeJSON(file, data) {
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n');
}

// Booking times are stored as "YYYY-MM-DDTHH:MM:SS" (Pacific local).

// One-time repair of bookings split in two before the inmate-number match
// existed: the county corrected the booking time, so the old record was
// released (falsely, always 'observed') and a duplicate was booked in the
// same run. Each pair is merged into the original record: id, firstSeen and
// baseline from the original; booking time, status, release (time, source,
// released-to), charges and agency from the corrected one. The duplicate row
// is removed. Runs every time but only acts while both rows exist and still
// look like a split, so it's safe to repeat.
// Pairs: [original id, duplicate id], found on main 4c27505 (2026-12-07).
const SPLIT_BOOKINGS = [
  ['56712-20261113213340',  '56712-20261113181000'],
  ['143503-20261016162342', '143503-20261016001900'],
  ['239226-20261031235900', '239226-20261030235900'],
  ['289751-20261016165300', '289751-20261015165300'],
  ['367853-20261201234300', '367853-20261130234300'],
  ['386801-20261112133000', '386801-20261112130000'],
  ['408688-20261103220000', '408688-20261102220000'],
  ['422822-20261016193900', '422822-20261015193900'],
  ['424049-20261206021500', '424049-20261206024100'],
];

// Second one-time repair (2026-12-09 audit): 6 more split bookings that the
// list above missed because the old two-day release retry had already stamped
// the person's one real release onto the false one, so both rows ended up
// 'official' with the same release time and destination. Confirmed from the
// data's git history: each original was released 'observed' in the same run
// its corrected duplicate first appeared, and the releases page listed no
// release for it then. Merged the same way as above. Only acts while both
// rows exist and still match exactly, so it's safe to repeat.
const UPGRADED_SPLITS = [
  ['397695-20261128143400', '397695-20261128133000'],
  ['285165-20261121124352', '285165-20261121120400'],
  ['387136-20261116003500', '387136-20261117003500'],
  ['401550-20261114192100', '401550-20261113192100'],
  ['423079-20261025081133', '423079-20261025070900'],
  ['392567-20261013170200', '392567-20261014134416'],
];
const chargeList = e => JSON.stringify((e.charges || []).map(c => c.description));

function repairUpgradedSplits(log) {
  for (const [origId, dupId] of UPGRADED_SPLITS) {
    const orig = log.find(e => e.id === origId);
    const dup = log.find(e => e.id === dupId);
    if (!orig || !dup) continue;
    const looksSplit = orig.inmateNumber === dup.inmateNumber &&
      orig.status === 'released' && dup.status === 'released' &&
      orig.releaseSource === 'official' && dup.releaseSource === 'official' &&
      orig.releasedAt === dup.releasedAt && orig.releasedTo === dup.releasedTo &&
      chargeList(orig) === chargeList(dup) && orig.firstSeen < dup.firstSeen;
    if (!looksSplit) {
      console.error(`  REPAIR SKIPPED: ${origId} / ${dupId} no longer look like one booking split in two`);
      continue;
    }
    Object.assign(orig, {
      name: dup.name,
      bookedAt: dup.bookedAt,
      arrestingAgency: dup.arrestingAgency || orig.arrestingAgency,
      bondTotal: dup.bondTotal ?? orig.bondTotal,
      charges: dup.charges.length ? dup.charges : orig.charges,
    });
    log.splice(log.indexOf(dup), 1);
    console.log(`  REPAIRED: merged ${dupId} into ${origId} (corrected booking time, duplicate release removed)`);
  }
}

function repairCorrectedBookings(log) {
  for (const [origId, dupId] of SPLIT_BOOKINGS) {
    const orig = log.find(e => e.id === origId);
    const dup = log.find(e => e.id === dupId);
    if (!orig || !dup) continue;
    const looksSplit = orig.inmateNumber === dup.inmateNumber &&
      orig.status === 'released' && orig.releaseSource === 'observed' &&
      orig.releasedAt === dup.firstSeen && dup.bookedAt < orig.firstSeen;
    if (!looksSplit) {
      console.error(`  REPAIR SKIPPED: ${origId} / ${dupId} no longer look like one booking split in two`);
      continue;
    }
    Object.assign(orig, {
      name: dup.name,
      bookedAt: dup.bookedAt,
      arrestingAgency: dup.arrestingAgency || orig.arrestingAgency,
      bondTotal: dup.bondTotal ?? orig.bondTotal,
      charges: dup.charges.length ? dup.charges : orig.charges,
      status: dup.status,
      releasedAt: dup.releasedAt,
      releasedTo: dup.releasedTo ?? null,
      releaseSource: dup.releaseSource ?? null,
    });
    log.splice(log.indexOf(dup), 1);
    console.log(`  REPAIRED: merged ${dupId} into ${origId} (corrected booking time, false release removed)`);
  }
}

async function run() {
  const now = nowLocalIso();
  console.log(`[${now}] Running scrape...`);

  // change_log.json is every booking we've ever seen, newest booking first.
  // Entries are updated in place (charges refresh, release) — no separate roster file.
  const log = readJSON(LOG_FILE, []);
  const isFirstRun = log.length === 0;

  let inmates;
  try {
    inmates = await fetchRoster();
  } catch (err) {
    console.error('Roster fetch failed:', err.message);
    process.exit(1);
  }

  repairCorrectedBookings(log);
  repairUpgradedSplits(log);

  // When the previous run finished. A booking time at or before it was already
  // on the page last run, so a changed time on a known person is a correction.
  const prevRunAt = readJSON(STATUS_FILE, {}).lastUpdated || null;

  const byId = new Map(log.map(e => [e.id, e]));
  const wasInCustody = log.filter(e => e.status === 'in_custody');
  // The inmate number is per person and a person has one open booking, so
  // people already in custody are also matched by number. Otherwise a booking
  // time the county corrects changes the id and logs a false release plus a
  // duplicate booking (9 times between 2026-10-16 and 2026-12-06).
  const inCustodyByNumber = new Map(wasInCustody.map(e => [e.inmateNumber, e]));

  const listedNumbers = new Set(inmates.map(i => i.inmateNumber));
  const missing = wasInCustody.filter(e => !listedNumbers.has(e.inmateNumber)).length;
  const bigDrop = missing > MAX_DROP_PEOPLE && missing > wasInCustody.length * MAX_DROP_RATIO;
  if (inmates.length === 0 || (bigDrop && process.env.ALLOW_LARGE_DROP !== '1')) {
    console.error(`Got ${inmates.length} inmates; ${missing} of the ${wasInCustody.length} in custody last run are missing — skipping diff to avoid false releases.` +
      (inmates.length ? ' If this is real, run the workflow by hand with allow_large_drop.' : ''));
    process.exit(1);
  }
  if (bigDrop) console.log(`  ALLOW_LARGE_DROP: accepting ${missing} of ${wasInCustody.length} missing (${inmates.length} listed).`);

  const currentIds = new Set();
  let newCount = 0;

  for (const inmate of inmates) {
    let existing = byId.get(inmate.id);
    if (!existing) {
      const open = inCustodyByNumber.get(inmate.inmateNumber);
      if (open && !isLocalIso(inmate.bookedAt)) {
        // A blank or unparseable time is not evidence of a new booking: keep
        // the booking we have and its last good time.
        console.log(`  BOOKING TIME UNREADABLE: ${inmate.inmateNumber} shows ${JSON.stringify(inmate.bookedAt)}; keeping ${open.bookedAt}`);
        existing = open;
      } else if (open && ((prevRunAt && inmate.bookedAt <= prevRunAt) || open.bookedAt > open.firstSeen)) {
        // Same person, and either the new time was already past at our last
        // run, or the stored time was impossible (later than when we first
        // saw the booking; Lewis sometimes posts a time a day ahead). Either
        // way the county corrected the booking we already have. Otherwise a
        // time after our last run means they were released and booked again
        // in between: a new booking, and the old one is released below.
        // Log only a real change: a repaired booking keeps its original id, so
        // it comes through here every run with the time it already has.
        if (open.bookedAt !== inmate.bookedAt) {
          console.log(`  BOOKING TIME CORRECTED: ${inmate.inmateNumber} ${open.bookedAt} -> ${inmate.bookedAt}`);
        }
        open.bookedAt = inmate.bookedAt;
        existing = open;
      }
    }
    const key = existing ? existing.id : inmate.id;
    if (currentIds.has(key)) continue;
    currentIds.add(key);

    if (!existing) {
      console.log(`  NEW: ${inmate.name} (${inmate.inmateNumber})`);
      const entry = {
        ...inmate,
        status: 'in_custody',
        firstSeen: now,
        releasedAt: null,
        // true = already in jail when monitoring started, so we didn't watch
        // this booking happen. Stats use it to avoid skewed "new booking" counts.
        baseline: isFirstRun
      };
      log.push(entry);
      byId.set(entry.id, entry);
      newCount++;
      continue;
    }

    // Listed again after we marked them released: undo the release, but keep
    // a record of it in releaseReversals (oldest first) instead of erasing it.
    if (existing.status === 'released') {
      console.log(`  REAPPEARED: ${existing.name} (${existing.inmateNumber}), release at ${existing.releasedAt} undone`);
      existing.releaseReversals = [
        ...(existing.releaseReversals || []),
        {
          releasedAt: existing.releasedAt,
          releaseSource: existing.releaseSource,
          releasedTo: existing.releasedTo ?? null,
          reversedAt: now
        }
      ];
    }

    // Still in custody: refresh fields that change during a stay (cell moves,
    // added charges, bond set). Keep old charges if the page shows none, so a
    // flaky render never wipes good data.
    existing.status = 'in_custody';
    existing.releasedAt = null;
    existing.releasedTo = null;
    existing.releaseSource = null;
    existing.name = inmate.name;
    existing.arrestingAgency = inmate.arrestingAgency || existing.arrestingAgency;
    existing.bondTotal = inmate.bondTotal ?? existing.bondTotal;
    if (inmate.charges.length) existing.charges = inmate.charges;
  }

  // Release time comes from the "Completed Releases" page when we can match
  // the person by name; otherwise it's the scrape where they went missing
  // (accurate to ~30 min). releaseSource records which one we used.
  const recentReleases = await fetchRecentReleases();
  // The releases page has no inmate number, so a release is matched by name,
  // after the booking began, and no later than this person's next booking:
  // a release after that belongs to the next booking. (Without that bound the
  // two-day retry once stamped a person's one real release onto a false
  // release of the same stay, 6 times between 2026-10-25 and 11-30.)
  function nextBookingAt(entry) {
    let next = null;
    for (const e of log) {
      if (e.inmateNumber !== entry.inmateNumber || e.id === entry.id) continue;
      if ((e.bookedAt || '') > (entry.bookedAt || '') && (!next || e.bookedAt < next)) next = e.bookedAt;
    }
    return next;
  }
  function officialRelease(entry) {
    const until = nextBookingAt(entry);
    // Only a release time that parsed counts: toLocalIso() returns the raw
    // text when it doesn't match, and that must never be labeled official.
    // isLocalIso() also rejects the right shape with impossible parts.
    const matches = recentReleases.filter(r =>
      r.name === entry.name && isLocalIso(r.releasedAt) && r.releasedAt >= (entry.bookedAt || '') &&
      (!until || r.releasedAt <= until)
    );
    return matches.length === 1 ? matches[0] : null; // ambiguous = don't guess
  }

  let releasedCount = 0;
  for (const entry of wasInCustody) {
    if (currentIds.has(entry.id)) continue;
    const official = officialRelease(entry);
    console.log(`  RELEASED: ${entry.name} (${entry.inmateNumber})${official ? ` to ${official.releasedTo}` : ''}`);
    entry.status = 'released';
    entry.releasedAt = official?.releasedAt || now;
    entry.releasedTo = official?.releasedTo || null;
    entry.releaseSource = official ? 'official' : 'observed';
    releasedCount++;
  }

  // The releases page can lag the roster, so retry the match for releases
  // from the last two days that still only have an observed time.
  const twoDaysAgo = new Date(Date.now() - 2 * 86_400_000).toISOString().slice(0, 10);
  for (const entry of log) {
    if (entry.status !== 'released' || entry.releaseSource !== 'observed') continue;
    if ((entry.releasedAt || '') < twoDaysAgo) continue;
    const official = officialRelease(entry);
    if (!official) continue;
    entry.releasedAt = official.releasedAt;
    entry.releasedTo = official.releasedTo;
    entry.releaseSource = 'official';
    console.log(`  Matched release time for ${entry.name}: ${official.releasedAt}`);
  }

  log.sort((a, b) => (b.bookedAt || '').localeCompare(a.bookedAt || ''));

  writeJSON(LOG_FILE, log);
  writeJSON(STATUS_FILE, { inCustody: currentIds.size, lastUpdated: now });
  writeJSON(STATS_FILE, buildStats(log, now));
  console.log(`[${nowLocalIso()}] Done. ${newCount} new, ${releasedCount} released, ${currentIds.size} in custody.`);
}

run().catch(err => {
  console.error('Fatal:', err);
  process.exit(1);
});
