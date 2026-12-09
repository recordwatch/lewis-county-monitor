// End-to-end tests for release matching and the 2026-12-09 split-booking
// repair: run the real scrape.js against saved pages (ROSTER_HTML_FILE /
// RELEASES_HTML_FILE) in a throwaway DATA_DIR. Never touches ./data.

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// ── Page builders (same markup shape as the live pages, made-up people) ──────

// Lewis prints times as "HH:MM:SS MM/DD/YYYY".
export function lewisTime(d) {
  const p = n => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())} ${p(d.getMonth() + 1)}/${p(d.getDate())}/${d.getFullYear()}`;
}
const iso = s => { const [t, d] = s.split(' '); const [mo, dd, y] = d.split('/'); return `${y}-${mo}-${dd}T${t}`; };

function rosterPage(people) {
  const rows = people.map(p => `
    <tr class="name"><td>${p.name}</td><td>${p.number}</td><td>${p.bookedAt}</td><td>Register</td></tr>
    <tr class="charges"><td colspan="4"><table class="sub-table">
      <thead><tr><th>Arrest Date</th><th>Arresting Agency</th><th>Court</th><th>Billing Agency</th><th>Bond Type</th><th>Bond Amount</th><th>Warrant/Citation#</th><th>Description</th></tr></thead>
      <tbody><tr><td>${p.bookedAt}</td><td>CENT</td><td>LCD</td><td>LCSO</td><td>CASH</td><td>$500</td><td>W1</td><td>${p.charge ?? 'THEFT 3'}</td></tr></tbody>
    </table></td></tr>`);
  return `<html><body><table id="main-table"><thead><tr><th>Name</th><th>Number</th><th>Booked At</th><th>Notify on Release</th></tr></thead><tbody>${rows.join('')}</tbody></table></body></html>`;
}

function releasesPage(rows) {
  const body = rows.map(r => `<tr class="name"><td>${r.name}</td><td>${r.releasedAt}</td><td>${r.releasedTo ?? 'SELF'}</td></tr>`);
  return `<html><body><table id="main-table"><thead><tr><th>Name</th><th>Released At</th><th>Released To</th></tr></thead><tbody>${body.join('')}</tbody></table></body></html>`;
}

// ── Harness ──────────────────────────────────────────────────────────────────

let dir;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lewis-test-')); });

function run(roster, releases = releasesPage([]), env = {}) {
  fs.writeFileSync(path.join(dir, 'roster.html'), roster);
  fs.writeFileSync(path.join(dir, 'releases.html'), releases);
  return new Promise(resolve => {
    execFile(process.execPath, [path.join(ROOT, 'scrape.js')], {
      env: {
        ...process.env, TZ: 'America/Los_Angeles',
        DATA_DIR: path.join(dir, 'data'),
        ROSTER_HTML_FILE: path.join(dir, 'roster.html'),
        RELEASES_HTML_FILE: path.join(dir, 'releases.html'),
        ...env
      }
    }, (err, stdout, stderr) => resolve({ code: err ? err.code : 0, out: stdout + stderr }));
  });
}
const log = () => JSON.parse(fs.readFileSync(path.join(dir, 'data', 'change_log.json'), 'utf8'));
const byId = id => log().find(e => e.id === id);
const others = Array.from({ length: 30 }, (_, i) => ({ name: `OTHER${i}, X`, number: String(9000 + i), bookedAt: '08:00:00 11/01/2026' }));

// ── Release matching is bounded by the person's next booking ─────────────────

test('released and rebooked: a later release of the new booking is not stamped onto the old one', async () => {
  const hour = 3_600_000;
  const t1 = lewisTime(new Date(Date.now() - 24 * hour));   // first booking, yesterday
  const t2 = lewisTime(new Date(Date.now() + 24 * hour));   // rebooked after our last run
  const t3 = lewisTime(new Date(Date.now() + 28 * hour));   // the new booking's release
  const A = { name: 'DOE, JANE', number: '5555' };

  assert.equal((await run(rosterPage([...others, { ...A, bookedAt: t1 }]))).code, 0);
  // Released (not on the releases page yet) and booked again, seen in one run.
  const r2 = await run(rosterPage([...others, { ...A, bookedAt: t2 }]));
  assert.equal(r2.code, 0, r2.out);
  const oldId = `5555-${iso(t1).replace(/\D/g, '')}`;
  const newId = `5555-${iso(t2).replace(/\D/g, '')}`;
  assert.equal(byId(oldId).releaseSource, 'observed');
  assert.equal(byId(newId).status, 'in_custody');
  const observedAt = byId(oldId).releasedAt;

  // The new booking ends; the releases page lists only that release.
  const r3 = await run(rosterPage(others), releasesPage([{ name: A.name, releasedAt: t3 }]));
  assert.equal(r3.code, 0, r3.out);
  assert.equal(byId(newId).releaseSource, 'official');
  assert.equal(byId(newId).releasedAt, iso(t3));
  assert.equal(byId(oldId).releaseSource, 'observed', 'old booking keeps its own observed release');
  assert.equal(byId(oldId).releasedAt, observedAt);

  // The two-day retry runs again and still leaves the old booking alone.
  assert.equal((await run(rosterPage(others), releasesPage([{ name: A.name, releasedAt: t3 }]))).code, 0);
  assert.equal(byId(oldId).releaseSource, 'observed');
});

test('a release at exactly the next booking time still matches the earlier booking', async () => {
  const hour = 3_600_000;
  const t1 = lewisTime(new Date(Date.now() - 24 * hour));
  const t2 = lewisTime(new Date(Date.now() + 24 * hour));
  const A = { name: 'ROE, RICK', number: '6666' };
  assert.equal((await run(rosterPage([...others, { ...A, bookedAt: t1 }]))).code, 0);
  // Released at t2 and booked again at t2 (a transfer), both seen in one run.
  const r = await run(rosterPage([...others, { ...A, bookedAt: t2 }]), releasesPage([{ name: A.name, releasedAt: t2 }]));
  assert.equal(r.code, 0, r.out);
  const old = byId(`6666-${iso(t1).replace(/\D/g, '')}`);
  assert.equal(old.releaseSource, 'official');
  assert.equal(old.releasedAt, iso(t2));
});

// ── One-time merge of the 6 upgraded split bookings ──────────────────────────

const ORIG = '397695-20261128143400', DUP = '397695-20261128133000';
function seed(overrides = {}) {
  fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
  const charges = [{ description: 'DUI' }, { description: 'DWLS 3' }];
  const base = { inmateNumber: '397695', name: 'SMITH, SAM', status: 'released', releaseSource: 'official',
    releasedAt: '2026-11-30T20:07:18', releasedTo: 'SELF', charges, baseline: false, arrestingAgency: 'CENT', bondTotal: null };
  const entries = [
    { ...base, id: ORIG, bookedAt: '2026-11-28T14:34:00', firstSeen: '2026-11-28T23:17:14' },
    { ...base, id: DUP, bookedAt: '2026-11-28T13:30:00', firstSeen: '2026-11-29T01:17:16', ...overrides },
    ...others.map(o => ({ id: `${o.number}-20261101080000`, inmateNumber: o.number, name: o.name, bookedAt: '2026-11-01T08:00:00',
      status: 'in_custody', firstSeen: '2026-11-01T09:00:00', releasedAt: null, charges: [{ description: 'THEFT 3' }], baseline: false })),
  ];
  fs.writeFileSync(path.join(dir, 'data', 'change_log.json'), JSON.stringify(entries));
}

test('upgraded split booking: merged into one record with the corrected time, and repeat runs are no-ops', async () => {
  seed();
  const r = await run(rosterPage(others));
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, new RegExp(`REPAIRED: merged ${DUP} into ${ORIG}`));
  assert.equal(byId(DUP), undefined);
  const m = byId(ORIG);
  assert.equal(m.bookedAt, '2026-11-28T13:30:00', 'corrected time');
  assert.equal(m.firstSeen, '2026-11-28T23:17:14', 'original first sighting kept');
  assert.equal(m.releasedAt, '2026-11-30T20:07:18');
  assert.equal(m.releaseSource, 'official');
  assert.equal(log().filter(e => e.inmateNumber === '397695').length, 1);

  const again = await run(rosterPage(others));
  assert.equal(again.code, 0);
  assert.doesNotMatch(again.out, /REPAIRED|REPAIR SKIPPED/);
  assert.equal(log().filter(e => e.inmateNumber === '397695').length, 1);
});

test('upgraded split that no longer matches exactly: left alone, logged', async () => {
  for (const [what, override] of [
    ['different destination', { releasedTo: 'KITTITAS' }],
    ['different release time', { releasedAt: '2026-11-30T21:00:00' }],
    ['different charges', { charges: [{ description: 'DUI' }] }],
    ['observed release', { releaseSource: 'observed' }],
  ]) {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lewis-test-'));
    seed(override);
    const r = await run(rosterPage(others));
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /REPAIR SKIPPED: 397695/, what);
    assert.equal(log().filter(e => e.inmateNumber === '397695').length, 2, what);
  }
});
