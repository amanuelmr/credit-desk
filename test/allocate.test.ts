import { test } from 'node:test';
import assert from 'node:assert/strict';
import { allocate, coverRoom, freezeWeeks, leanRoom, type Need } from '../src/allocate.ts';
import { advancePaid, confirmedBy, fadingCustomers, mainCustomerFading, mainCustomerGone } from '../src/facts.ts';

const n = (id: string, o: Partial<Need> = {}): Need => ({ id, limit: 5000, drawn: 4000, growth: 0, supplies: 0, worth: 2000, ...o });
const used = (needs: Need[], r: Record<string, { limit: number }>) => needs.reduce((t, x) => t + Math.max(x.drawn, r[x.id].limit), 0);

// Practice run 7, week 1: the book whose first week a fellow trainee had right and we had wrong.
const week1: Need[] = [
  n('STEEL', { limit: 7592, drawn: 6293, growth: 95, supplies: 4, worth: 4195, thin: true }),
  n('METAL', { limit: 5594, drawn: 4495, growth: 60, worth: 2197, steady: true }),
  n('BUILD', { limit: 7392, drawn: 6293, growth: 500, worth: 3596, noRaise: true }),
  n('SCHOOL', { limit: 5994, drawn: 1298, growth: 30, worth: 1898, season: 4200 }),
  n('WORKS1', { limit: 6793, drawn: 4595, growth: 500, worth: 2697 }),
  n('WORKS2', { limit: 6793, drawn: 4895, growth: 500, worth: 2997 }),
  n('OIL', { limit: 5594, drawn: 4895, growth: 300, worth: 3596, peak: 4895 }),
  n('COFFEE', { limit: 4595, drawn: 2997, growth: 30, worth: 2197, lots: 6000, lotMin: 2200 }),
  n('COFFEE2', { limit: 4595, drawn: 2997, growth: 30, worth: 499, unconfirmed: true }),
];
test('allocate: the first week of a book with a shrinking steel yard', () => {
  const budget = 61870 - 7492;   // the failing wholesaler is held at drawn
  const r = allocate(week1, budget, 1);
  assert.ok(r.STEEL.limit <= 6293 * 1.04 && r.STEEL.limit > 6293);
  assert.ok(r.METAL.limit <= 4495 * 1.04 && r.METAL.limit > 4495);
  assert.ok(r.BUILD.limit <= 7392, 'never raised');
  assert.ok(r.SCHOOL.limit >= 5498, 'the term season keeps its room');
  assert.ok(r.WORKS1.limit >= 6000 && r.WORKS2.limit >= 6000);
  assert.ok(r.COFFEE.limit >= 2997 + 2200, 'the confirmed buyer fits a whole lot');
  assert.ok(budget - used(week1, r) <= 100, 'no funds idle');
});

test('allocate: never spends more than the funds once everyone can be carried, and never goes under drawn', () => {
  const least = week1.reduce((s, x) => s + Math.max(x.drawn, x.peak ?? 0) + leanRoom(x) + Math.min(x.season ?? 0, x.limit - x.drawn), 0);
  for (const extra of [0, 1000, 3000, 6000, 12000]) for (const week of [1, 5, 11, 13]) {
    const r = allocate(week1, least + extra, week);
    assert.ok(used(week1, r) <= least + extra, `${extra} week ${week}`);
    for (const x of week1) assert.ok(r[x.id].limit >= x.drawn, x.id);
  }
});

test('allocate: over its funds, limits are kept as they are', () => {
  const r = allocate([n('A'), n('B', { limit: 3900 })], 7000, 8);
  assert.deepEqual([r.A.limit, r.B.limit], [5000, 3900]);
});

test('allocate: only the shortfall is taken back, from the steady borrower first', () => {
  const r = allocate([n('STEADY', { steady: true }), n('OTHER', { growth: 200 })], 9700, 3);
  assert.equal(r.STEADY.limit, 4700);
  assert.equal(r.OTHER.limit, 5000);
});

test('allocate: a limit is not cut while funds allow, and a fading main customer is never raised', () => {
  const r = allocate([n('A', { limit: 9000 }), n('F', { limit: 4100, growth: 900, noRaise: true })], 30000, 4);
  assert.equal(r.A.limit, 9000);
  assert.equal(r.F.limit, 4100);
  assert.equal(allocate([n('F', { limit: 3800, noRaise: true })], 30000, 4).F.limit, 3800, 'nor does its limit follow its draws up');
});

test('allocate: part of a whole lot is not given, and nobody loses room for it', () => {
  const needs = [n('C', { lots: 4000, lotMin: 2200 }), n('S', { steady: true, limit: 4500 })];
  const short = allocate(needs, 9600, 2);
  assert.equal(short.C.limit, 5000, 'no part lot');
  assert.ok(short.S.limit >= 4500, 'the other keeps its room');
  assert.ok(allocate(needs, 10500, 2).C.limit >= 6300, 'one lot fits');
});

test('allocate: a whole-lot buyer keeps the room of its recent peak after a skipped lot', () => {
  const r = allocate([n('OIL', { limit: 6000, peak: 5500 }), n('X', { limit: 6000, steady: true })], 10300, 6);
  assert.ok(r.OIL.limit >= 5500 + leanRoom({ drawn: 5500, growth: 0 }));
});

test('allocate: room for the weeks after the freeze in week 13', () => {
  assert.deepEqual([10, 11, 12, 13].map(freezeWeeks), [0, 6, 9, 13]);
  assert.ok(allocate([n('S', { limit: 4000, growth: 100 })], 20000, 13).S.limit >= 4000 + 13 * 100);
  assert.ok(allocate([n('M', { limit: 4000 })], 20000, 13).M.limit >= 4520, 'held at its limit it shows no growth, but interest still runs');
  assert.equal(coverRoom({ drawn: 1000, growth: 900, supplies: 0 }), 300);
});

test('a main customer that paid nothing for three weeks is gone; one unread week is not', () => {
  const before = Array.from({ length: 8 }, (_, i) => [`${i - 7}|in|Big Site|500`, `${i - 7}|in|Shop|200`]).flat();
  const shop = (ws: number[]) => ws.map((w) => `${w}|in|Shop|200`);
  assert.equal(mainCustomerGone([...before, ...shop([1, 2, 3])], 4), true);
  assert.equal(mainCustomerGone([...before, ...shop([1, 2])], 3), false);
  assert.equal(mainCustomerGone([...before, ...shop([1, 3])], 4), false);
  assert.equal(mainCustomerGone([...before, ...shop([1, 2, 3]), '2|in|Big Site|90'], 4), false);
});

test('papers and customers: what confirms a trade and what shows a customer fading', () => {
  assert.equal(confirmedBy("The owner shows certificates. The last one isn't countersigned."), false);
  assert.equal(confirmedBy('The owner shows approved certificates.'), true);
  assert.equal(confirmedBy("The contract and the bank slip of the buyer's advance are in the office."), true);
  assert.equal(confirmedBy('The contract is in the office. The owner is waiting for the buyer to confirm.'), false);
  assert.equal(confirmedBy('Shop calm.'), null);
  const ly = Array.from({ length: 8 }, (_, i) => [`${i - 50}|in|Big Site|1000`, `${i - 50}|in|Shop|200`]).flat();
  const now = [0, -1, -2, -3].flatMap((w) => [`${w}|in|Big Site|420`, `${w}|in|Shop|205`]);
  assert.deepEqual(fadingCustomers(now, ly, 1), ['Big Site']);
  assert.equal(mainCustomerFading(['Big Site'], ly), true);
  assert.equal(mainCustomerFading(['Shop'], ly), false);
  assert.equal(advancePaid(['0|in|Hamburg Coffee Importers|922', '0|in|Local sales|150'], 1), true);
  assert.equal(advancePaid(['-1|in|Local sales|150', '0|in|Local sales|150'], 1), false);
});

