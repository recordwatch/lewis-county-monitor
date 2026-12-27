// Parser header-check tests. Pages are built in the live pages' shape (checked
// 2026-12-09) with made-up people, so these never touch ./data or the network.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseRoster, parseReleases, ROSTER_HEADERS, CHARGE_HEADERS, RELEASE_HEADERS
} from '../scrapers/lewis.js';

const th = headers => headers.map(h => `<th>${h}</th>`).join('');
const td = cells => cells.map(c => `<td>${c}</td>`).join('');

function chargeTable(headers = CHARGE_HEADERS) {
  return `<table class="sub-table"><thead><tr>${th(headers)}</tr></thead><tbody>` +
    `<tr>${td(['09:00:00 12/01/2026', 'LCSO', 'SUP', 'LC', 'CASH', '$2,500', 'W123', 'THEFT 3'])}</tr></tbody></table>`;
}

function rosterPage(people, headers = ROSTER_HEADERS, chargeHeaders = CHARGE_HEADERS) {
  const rows = people.map(p =>
    `<tr class="name">${td([p.name, p.number, p.bookedAt ?? '20:15:00 12/03/2026', 'Register'])}</tr>` +
    `<tr><td colspan="4">${p.noCharges ? '' : chargeTable(chargeHeaders)}</td></tr>`);
  return `<html><body><table id="main-table"><thead><tr>${th(headers)}</tr></thead><tbody>${rows.join('')}</tbody></table></body></html>`;
}

function releasesPage(rows, headers = RELEASE_HEADERS) {
  const body = rows.map(r => `<tr class="name">${td([r.name, r.releasedAt, r.to ?? 'SELF'])}</tr>`);
  return `<html><body><table id="main-table"><thead><tr>${th(headers)}</tr></thead><tbody>${body.join('')}</tbody></table></body></html>`;
}

const person = (n, extra = {}) => ({ name: `LAST${n}, FIRST`, number: String(1000 + n), ...extra });

const changed = expected => ({
  renamed: expected.map((h, i) => (i === 1 ? `${h} X` : h)),
  reordered: [expected[1], expected[0], ...expected.slice(2)],
  added: [...expected, 'Extra'],
  missing: expected.slice(0, -1),
  none: [],
});

test('roster with the expected headers parses, charges included', () => {
  const { inmates, chargeHeaderError } = parseRoster(rosterPage([person(1), person(2, { noCharges: true })]));
  assert.equal(inmates.length, 2);
  assert.equal(chargeHeaderError, null);
  assert.equal(inmates[0].bookedAt, '2026-12-03T20:15:00');
  assert.equal(inmates[0].charges.length, 1);
  assert.equal(inmates[0].charges[0].bondAmount, 2500);
  assert.equal(inmates[1].charges.length, 0, 'a person with no charge table has no charges and no error');
});

test('roster headers renamed, reordered, added, missing or absent: throws', () => {
  for (const [name, headers] of Object.entries(changed(ROSTER_HEADERS))) {
    assert.throws(() => parseRoster(rosterPage([person(1)], headers)), /Roster: column headers changed/, name);
  }
  assert.throws(() => parseRoster('<html><body>Site maintenance</body></html>'), /Roster: column headers changed/, 'placeholder page');
});

test('charge sub-table headers changed: no charges read, error returned, roster still parses', () => {
  for (const [name, headers] of Object.entries(changed(CHARGE_HEADERS))) {
    const { inmates, chargeHeaderError } = parseRoster(rosterPage([person(1), person(2)], ROSTER_HEADERS, headers));
    assert.equal(inmates.length, 2, name);
    assert.ok(inmates.every(i => i.charges.length === 0), `${name}: charges not read`);
    assert.match(chargeHeaderError, /Charges: column headers changed/, name);
  }
});

test('releases with the expected headers parse; changed headers throw', () => {
  const r = parseReleases(releasesPage([{ name: 'LAST1, FIRST', releasedAt: '20:30:00 12/08/2026' }]));
  assert.deepEqual(r, [{ name: 'LAST1, FIRST', releasedAt: '2026-12-08T20:30:00', releasedTo: 'SELF' }]);
  for (const [name, headers] of Object.entries(changed(RELEASE_HEADERS))) {
    assert.throws(() => parseReleases(releasesPage([], headers)), /Completed Releases: column headers changed/, name);
  }
});

// ── End to end: the real scrape.js against built pages in a temp DATA_DIR ────

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// n people in custody last run (numbers 1001..1000+n), booked 12/03 20:15.
// opts.releases: rows for the releases page; opts.seed(log): edit the stored log first.
function scrapeWith(n, rosterHtml, env = {}, opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lewis-test-'));
  const log = Array.from({ length: n }, (_, i) => ({
    id: `${1001 + i}-20261203201500`, inmateNumber: String(1001 + i), name: `LAST${i + 1}, FIRST`,
    bookedAt: '2026-12-03T20:15:00', arrestingAgency: 'LCSO', bondTotal: 2500, charges: [],
    status: 'in_custody', firstSeen: '2026-12-03T20:47:00', releasedAt: null, baseline: false,
  }));
  opts.seed?.(log);
  fs.mkdirSync(path.join(dir, 'data'));
  fs.writeFileSync(path.join(dir, 'data/change_log.json'), JSON.stringify(log));
  fs.writeFileSync(path.join(dir, 'data/status.json'), JSON.stringify({ inCustody: n, lastUpdated: '2026-12-09T10:00:00' }));
  fs.writeFileSync(path.join(dir, 'roster.html'), rosterHtml);
  fs.writeFileSync(path.join(dir, 'releases.html'), releasesPage(opts.releases ?? []));
  let code = 0, out = '';
  try {
    out = execFileSync('node', ['scrape.js'], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, DATA_DIR: path.join(dir, 'data'), ROSTER_HTML_FILE: path.join(dir, 'roster.html'),
        RELEASES_HTML_FILE: path.join(dir, 'releases.html'), ALLOW_LARGE_DROP: '', ...env } });
  } catch (e) { code = e.status; out = `${e.stdout}${e.stderr}`; }
  const after = JSON.parse(fs.readFileSync(path.join(dir, 'data/change_log.json'), 'utf8'));
  fs.rmSync(dir, { recursive: true, force: true });
  return { code, out, after, rows: after.length, released: after.filter(e => e.status === 'released').length };
}

const people = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => person(from + i));

test('guard: 3 of 100 leave (normal day) -> run goes through', () => {
  const r = scrapeWith(100, rosterPage(people(1, 97)));
  assert.equal(r.code, 0, r.out);
  assert.equal(r.released, 3);
});

test('guard: 20 of 100 missing -> stops, nothing written; allow_large_drop lets it through', () => {
  const page = rosterPage(people(1, 80));
  const r = scrapeWith(100, page);
  assert.equal(r.code, 1);
  assert.match(r.out, /20 of the 100 in custody last run are missing/);
  assert.equal(r.released, 0);
  const ok = scrapeWith(100, page, { ALLOW_LARGE_DROP: '1' });
  assert.equal(ok.code, 0, ok.out);
  assert.equal(ok.released, 20);
  assert.match(ok.out, /ALLOW_LARGE_DROP: accepting 20 of 100 missing/);
});

test('guard: 20 missing hidden by 20 junk new rows (head count flat) -> stops', () => {
  const r = scrapeWith(100, rosterPage([...people(1, 80), ...people(501, 520)]));
  assert.equal(r.code, 1, r.out);
  assert.equal(r.rows, 100);
});

test('guard: extra cell in every row under an unchanged header -> stops', () => {
  const page = rosterPage(people(1, 100)).replaceAll('<tr class="name">', '<tr class="name"><td>img</td>');
  const r = scrapeWith(100, page);
  assert.equal(r.code, 1, r.out);
  assert.equal(r.rows, 100);
  assert.equal(r.released, 0);
});

test('guard: small roster, 5 of 8 leave -> goes through (not more than 5 people)', () => {
  const r = scrapeWith(8, rosterPage(people(1, 3)));
  assert.equal(r.code, 0, r.out);
  assert.equal(r.released, 5);
});

test('guard: small roster, 6 of 8 leave -> stops', () => {
  const r = scrapeWith(8, rosterPage(people(1, 2)));
  assert.equal(r.code, 1, r.out);
});

test('empty roster or a maintenance page -> stops, nothing written', () => {
  assert.equal(scrapeWith(8, rosterPage([])).code, 1);
  const r = scrapeWith(8, '<html><body>Site maintenance</body></html>');
  assert.equal(r.code, 1);
  assert.match(r.out, /Roster: column headers changed/);
});

// ── Release labels and reappearance ──────────────────────────────────────────

test('release time that parses -> official; one that does not -> observed', () => {
  const ok = scrapeWith(3, rosterPage(people(1, 2)), {}, { releases: [{ name: 'LAST3, FIRST', releasedAt: '09:30:00 12/09/2026' }] });
  assert.equal(ok.code, 0, ok.out);
  const e = ok.after.find(x => x.inmateNumber === '1003');
  assert.equal(e.releaseSource, 'official');
  assert.equal(e.releasedAt, '2026-12-09T09:30:00');
  for (const bad of ['Pending', '9:30 12/09/2026', '12/09/2026', '']) {
    const r = scrapeWith(3, rosterPage(people(1, 2)), {}, { releases: [{ name: 'LAST3, FIRST', releasedAt: bad }] });
    assert.equal(r.code, 0, r.out);
    const x = r.after.find(y => y.inmateNumber === '1003');
    assert.equal(x.status, 'released', JSON.stringify(bad));
    assert.equal(x.releaseSource, 'observed', JSON.stringify(bad));
    assert.match(x.releasedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/, JSON.stringify(bad));
    assert.equal(x.releasedTo, null, JSON.stringify(bad));
  }
});

test('reappearance: release undone, kept in releaseReversals, logged, no duplicate', () => {
  const seed = log => Object.assign(log[2], { status: 'released', releasedAt: '2026-12-08T09:30:00',
    releasedTo: 'SELF', releaseSource: 'official' });
  const r = scrapeWith(3, rosterPage(people(1, 3)), {}, { seed });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /REAPPEARED: LAST3, FIRST \(1003\), release at 2026-12-08T09:30:00 undone/);
  assert.equal(r.rows, 3, 'no duplicate record');
  const e = r.after.find(x => x.inmateNumber === '1003');
  assert.equal(e.status, 'in_custody');
  assert.equal(e.releasedAt, null);
  assert.equal(e.releaseSource, null);
  assert.equal(e.releaseReversals.length, 1);
  assert.deepEqual({ ...e.releaseReversals[0], reversedAt: undefined },
    { releasedAt: '2026-12-08T09:30:00', releaseSource: 'official', releasedTo: 'SELF', reversedAt: undefined });
  assert.match(e.releaseReversals[0].reversedAt, /^\d{4}-\d{2}-\d{2}T/);
});

test('reappearance twice: earlier reversals kept, oldest first', () => {
  const seed = log => Object.assign(log[2], { status: 'released', releasedAt: '2026-12-09T08:00:00',
    releasedTo: null, releaseSource: 'observed',
    releaseReversals: [{ releasedAt: '2026-12-05T10:00:00', releaseSource: 'observed', releasedTo: null, reversedAt: '2026-12-05T10:30:00' }] });
  const r = scrapeWith(3, rosterPage(people(1, 3)), {}, { seed });
  const e = r.after.find(x => x.inmateNumber === '1003');
  assert.deepEqual(e.releaseReversals.map(x => x.releasedAt), ['2026-12-05T10:00:00', '2026-12-09T08:00:00']);
});

test('someone still in custody: no REAPPEARED line, no releaseReversals added', () => {
  const r = scrapeWith(3, rosterPage(people(1, 3)));
  assert.doesNotMatch(r.out, /REAPPEARED/);
  assert.ok(r.after.every(e => e.releaseReversals === undefined));
});

// ── Out-of-range times: right shape, not a real time ─────────────────────────

test('release time with the right shape but out of range: observed, not official', () => {
  // toLocalIso() turns each of these into YYYY-MM-DDTHH:MM:SS, so a
  // shape-only check would accept them.
  for (const bad of ['25:99:00 12/09/2026', '24:00:00 12/09/2026', '09:30:00 02/30/2026', '09:30:00 13/09/2026']) {
    const r = scrapeWith(3, rosterPage(people(1, 2)), {}, { releases: [{ name: 'LAST3, FIRST', releasedAt: bad }] });
    assert.equal(r.code, 0, r.out);
    const x = r.after.find(y => y.inmateNumber === '1003');
    assert.equal(x.releaseSource, 'observed', `${bad}: labeled ${x.releaseSource} with releasedAt ${x.releasedAt}`);
    assert.equal(x.releasedTo, null, bad);
  }
});

test('booking time with the right shape but out of range: booking kept, not a rebooking', () => {
  // Person 1 is listed with an impossible time. That is no evidence of a
  // new booking, so the booking we have and its last good time are kept.
  const roster = rosterPage([{ ...person(1), bookedAt: '25:99:00 12/09/2026' }, ...people(2, 3)]);
  const r = scrapeWith(3, roster);
  assert.equal(r.code, 0, r.out);
  assert.equal(r.rows, 3, 'no second booking added');
  const x = r.after.find(y => y.inmateNumber === '1001');
  assert.equal(x.status, 'in_custody', 'not released');
  assert.equal(x.bookedAt, '2026-12-03T20:15:00');
  assert.match(r.out, /BOOKING TIME UNREADABLE/);
});

test('isLocalIso: only a real time in range passes', async () => {
  const { isLocalIso } = await import('../scrapers/lewis.js');
  for (const ok of ['2026-12-09T09:30:00', '2026-12-31T23:59:59', '2028-02-29T00:00:00']) assert.equal(isLocalIso(ok), true, ok);
  for (const bad of [null, undefined, '', 'Pending', '2026-12-09', '2026-12-09T13:75:00', '2026-12-09T24:00:00',
    '2026-02-30T09:00:00', '2026-13-01T09:00:00', ' 2026-12-09T09:30:00']) assert.equal(isLocalIso(bad), false, String(bad));
});
