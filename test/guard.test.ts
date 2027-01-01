import { test } from 'node:test';
import assert from 'node:assert/strict';
import { guard, type BorrowerState, type Rules } from '../src/guard.ts';

const base: BorrowerState[] = [
  { id: 'B01', limit: 6256, drawn: 6200 },
  { id: 'B04', limit: 4800, drawn: 4700, group: 'G1' },
  { id: 'B05', limit: 2950, drawn: 2950, group: 'G1' },
  { id: 'B10', limit: 6400, drawn: 5900 },
];
const rules = (over: Partial<Rules> = {}): Rules => ({
  funds: 30000, singleCap: 1_000_000, groupCap: 1_000_000, harshAllowed: new Set(), visitsLeft: 2, risk: {}, priorOutlook: {}, ...over,
});
const keep = Object.fromEntries(base.map((b) => [b.id, b.limit]));

test('a harsh step without two failing signals is lifted to the drawn amount', () => {
  const { final, notes } = guard(base, { limits: { ...keep, B10: 3000 }, security: [], visits: [], outlook: {} }, rules());
  assert.equal(final.limits.B10, 5900);
  assert.equal(notes[0].rule, 'harsh_step');
});

test('a failing borrower is held at drawn: no cut under it, no new money (tutor, 2027-01-01)', () => {
  const cut = guard(base, { limits: { ...keep, B01: 4000 }, security: [], visits: [], outlook: {} }, rules({ harshAllowed: new Set(['B01']) }));
  assert.equal(cut.final.limits.B01, 6200);
  const raise = guard(base, { limits: { ...keep, B01: 7000 }, security: [], visits: [], outlook: {} }, rules({ harshAllowed: new Set(['B01']) }));
  assert.equal(raise.final.limits.B01, 6200);
});

test('security asks stop at the harsh steps left in the four weeks, riskiest first', () => {
  const { final, notes } = guard(base, { limits: keep, security: ['B01', 'B10'], visits: [], outlook: {} }, rules({ harshLeft: 1, risk: { B01: 30, B10: 70 }, harshAllowed: new Set(['B01', 'B10']) }));
  assert.deepEqual(final.security, ['B10']);
  assert.ok(notes.some((n) => n.rule === 'harsh_count' && n.borrower === 'B01'));
  assert.deepEqual(guard(base, { limits: keep, security: ['B01'], visits: [], outlook: {} }, rules({ harshLeft: 0, harshAllowed: new Set(['B01']) })).final.security, []);
  // a sound borrower is never asked: it may repay and leave
  assert.deepEqual(guard(base, { limits: keep, security: ['B10'], visits: [], outlook: {} }, rules()).final.security, []);
});

test('the Kebena example: 5,400 is not harsh, 5,100 is', () => {
  const s = [{ id: 'B04', limit: 6000, drawn: 5200 }];
  assert.equal(guard(s, { limits: { B04: 5400 }, security: [], visits: [], outlook: {} }, rules()).final.limits.B04, 5400);
  assert.equal(guard(s, { limits: { B04: 5100 }, security: [], visits: [], outlook: {} }, rules()).final.limits.B04, 5200);
});

test('a runaway raise is capped at twice the old limit on top of it', () => {
  const { final, notes } = guard(base, { limits: { ...keep, B04: 93000 }, security: [], visits: [], outlook: {} }, rules({ funds: 1e6, singleCap: 1e6, groupCap: 1e6 }));
  assert.equal(final.limits.B04, 4800 + 9600);
  assert.ok(notes.some((n) => n.rule === 'move_size'));
});

test('the connected group cap trims the larger raise first and never cuts below drawn', () => {
  const { final, notes } = guard(base, { limits: { ...keep, B04: 6000, B05: 3400 }, security: [], visits: [], outlook: {} }, rules({ groupCap: 9000 }));
  assert.equal(final.limits.B04 + final.limits.B05, 9000);
  assert.ok(final.limits.B04 >= 4700 && final.limits.B05 >= 2950);
  assert.ok(notes.some((n) => n.rule === 'group_cap'));
});

test('funds: raises are trimmed riskiest first until total exposure fits', () => {
  const total = base.reduce((s, b) => s + Math.max(b.limit, b.drawn), 0);
  const { final } = guard(base, { limits: { ...keep, B01: 7000, B10: 7000 }, security: [], visits: [], outlook: {} },
    rules({ funds: total + 600, risk: { B01: 80, B10: 5 } }));
  // +744 and +600 asked, 744 over: the riskier borrower's raise goes first, all of it
  assert.equal(final.limits.B01, 6256);
  assert.equal(final.limits.B10, 7000);
});

test('funds trim keeps what fits', () => {
  const total = base.reduce((s, b) => s + Math.max(b.limit, b.drawn), 0);
  const { final } = guard(base, { limits: { ...keep, B01: 6756, B10: 7000 }, security: [], visits: [], outlook: {} },
    rules({ funds: total + 700, risk: { B01: 80, B10: 5 } }));
  // asked +500 (B01) and +600 (B10) = 1,100; 400 too many; B01 is riskier so it loses 400
  assert.equal(final.limits.B01, 6356);
  assert.equal(final.limits.B10, 7000);
});

test('a stopped borrower gets no raise; visits, security and outlooks are bounded', () => {
  const s = base.map((b) => (b.id === 'B01' ? { ...b, stopped: true, secured: true } : b));
  const { final } = guard(s, { limits: { ...keep, B01: 9000 }, security: ['B01', 'B10', 'B10', 'X'], visits: ['B01', 'B04', 'B05', 'B10'], outlook: { B01: 120, B04: -3 } },
    rules({ visitsLeft: 2, priorOutlook: { B05: 30 }, harshAllowed: new Set(['B10']) }));
  assert.equal(final.limits.B01, 6256);
  assert.deepEqual(final.security, ['B10']);
  assert.deepEqual(final.visits, ['B04', 'B05']);
  assert.equal(final.outlook.B01, 99);
  assert.equal(final.outlook.B04, 1);
  assert.equal(final.outlook.B05, 30);
  assert.equal(final.outlook.B10, 10);
});

test('an unknown one-borrower cap blocks every raise above current exposure, but never forces a cut', () => {
  const { final, notes } = guard(base, { limits: { ...keep, B01: 7000, B10: 6000 }, security: [], visits: [], outlook: {} }, rules({ singleCap: null }));
  assert.equal(final.limits.B01, 6256);
  assert.equal(final.limits.B10, 6000, 'a lower limit above drawn is still allowed');
  assert.ok(notes.some((n) => n.rule === 'cap_unknown' && n.borrower === 'B01'));
});

test('an unknown group cap stops a connected group growing', () => {
  const { final, notes } = guard(base, { limits: { ...keep, B04: 5800, B05: 2950 }, security: [], visits: [], outlook: {} }, rules({ groupCap: null }));
  assert.equal(final.limits.B04 + final.limits.B05, 4800 + 2950);
  assert.ok(notes.some((n) => n.rule === 'cap_unknown'));
});

import { connectedGroups, ownerNames } from '../src/desk.ts';

test('connected groups: either side naming the other, a shared owner, ids in the owners text; never "none"', () => {
  const g = connectedGroups([
    { id: 'B01', hint: 'none', owners: 'Sole proprietor' },
    { id: 'B02', hint: null, owners: 'Ato Abebe Kebede and W/ro Tigist Alemu' },
    { id: 'B03', hint: 'unknown', owners: 'sole proprietor' },
    { id: 'B04', hint: 'B05', owners: 'Kebede Family PLC' },
    { id: 'B05', hint: null, owners: 'Kebede family plc' },
    { id: 'B06', hint: null, owners: 'Tigist Alemu, Dawit Haile' },
    { id: 'B07', hint: null, owners: 'same owners as B09' },
    { id: 'B08', group: 'G7', hint: null, owners: '' },
    { id: 'B09', group: null, hint: null, owners: 'Hana Girma' },
    { id: 'B10', group: 'G7', hint: null, owners: '' },
  ]);
  assert.equal(g.get('B01'), null, '"none" and "sole proprietor" join nobody');
  assert.equal(g.get('B03'), null);
  assert.equal(g.get('B04'), 'B04+B05');
  assert.equal(g.get('B05'), 'B04+B05', 'one side naming the other is enough');
  assert.equal(g.get('B02'), 'B02+B06', 'a shared full owner name joins');
  assert.equal(g.get('B07'), 'B07+B09');
  assert.equal(g.get('B08'), 'B08+B10', "the desk's own group field");
  assert.deepEqual(ownerNames('Ato Abebe Kebede and W/ro Tigist Alemu'), ['abebe kebede', 'tigist alemu']);
});

import { idleRoom, outlookFloor } from '../src/desk.ts';
import { parseDesk } from '../src/world/desk.ts';

test('unused room keeps 15% above the highest recent draw; weeks over the limit lift the outlook', () => {
  assert.equal(idleRoom({ limit: 5964, drawn: 1335 }, [1200, 1400, 1335]), 5964 - Math.ceil(1400 * 1.15));
  assert.equal(idleRoom({ limit: 7355, drawn: 7317 }, []), 0);
  assert.equal(outlookFloor(0, false), 0);
  assert.equal(outlookFloor(3, true), 35);
  assert.equal(outlookFloor(4, true), 55);
  assert.equal(outlookFloor(9, true), 80);
});

test('the real desk answer: weeks over the limit, suppliers waiting, security none, the one cap', () => {
  const d = parseDesk({ week: 6, funds: 64073, one_borrower_or_group_limit: 16401, open: true, borrowers: [
    { id: 'B08', name: 'Lemlem PLC', limit: 7355, drawn: 8654, weeks_over_limit: 2, suppliers_waiting: 1, security: 'none', group: '', status: 'trading' },
    { id: 'B09', name: 'Rahel PLC', limit: 6759, drawn: 5899, weeks_over_limit: 0, suppliers_waiting: 0, security: 'registered', group: 'Alemayehu family', status: 'trading' },
  ] });
  assert.equal(d.single_cap, 16401);
  assert.equal(d.group_cap, 16401);
  assert.deepEqual(d.borrowers.map((b) => [b.id, b.weeks_over, b.suppliers_waiting, b.secured, b.group]), [['B08', 2, 1, false, null], ['B09', 0, 0, true, 'Alemayehu family']]);
});

import { seasonAhead } from '../src/facts.ts';

test('a season ahead shows in last year\'s receipts (B03 school supplies in practice run 4)', () => {
  const row = (week: number, receipts: number) => ({ week, receipts, draws: 0, interest: 0, repayments: 0, returned: 0, payments_out: 0 });
  const ly = [-45, -44, -43, -42].map((w, i) => row(w, [1082, 1228, 1071, 2429][i]));
  assert.deepEqual(seasonAhead(ly, [1100, 1150, 1120, 1130], 6), { peak_pct: 116, in_weeks: 4 });
  assert.equal(seasonAhead([row(-45, 3214), row(-44, 3249)], [3100, 3200, 3150], 6), null, 'a flat trade has no season');
  assert.equal(seasonAhead([], [100], 6), null);
});

test('a borrower that left the bank is neither trading nor stopped (B03 in practice run 4)', () => {
  const d = parseDesk({ week: 11, borrowers: [
    { id: 'B03', limit: 0, drawn: 0, status: 'left the bank' },
    { id: 'B08', limit: 7355, drawn: 9000, status: 'stopped trading' },
    { id: 'B01', limit: 8150, drawn: 7911, status: 'trading' },
  ] });
  assert.deepEqual(d.borrowers.map((b) => [b.id, b.left, b.stopped]), [['B03', true, false], ['B08', false, true], ['B01', false, false]]);
});

import { coverTarget } from '../src/desk.ts';

test('a sound borrower keeps headroom above its draw: two weeks of growth, at least 10%; a failing one does not (practice run 5)', () => {
  assert.equal(coverTarget({ limit: 7940, drawn: 9402 }, [8000, 8522], false), Math.ceil(9402 + 2 * ((9402 - 8000) / 2)));
  assert.equal(coverTarget({ limit: 7296, drawn: 7508 }, [], false), Math.ceil(7508 * 11 / 10));
  assert.equal(coverTarget({ limit: 1604, drawn: 1604 }, [1604], false), Math.ceil(1604 * 11 / 10));
  assert.equal(coverTarget({ limit: 7940, drawn: 9402 }, [8000], true), null);
  assert.equal(coverTarget({ limit: 6008, drawn: 0 }, [], false), null);
});

import { lotAhead } from '../src/facts.ts';
import { isFailing } from '../src/desk.ts';

test('seasonal buying ahead comes from the same weeks last year (B09 coffee lots, practice run 5)', () => {
  const row = (week: number, out: number) => ({ week, receipts: 0, draws: 0, interest: 0, repayments: 0, returned: 0, payments_out: out });
  const lastYear = [row(-51, 600), row(-50, 2484), row(-49, 2529), row(-48, 2574)];
  const recent = [row(-2, 600), row(-1, 600), row(0, 600), row(1, 600)];
  assert.equal(lotAhead(lastYear, recent, 1), Math.ceil(((2484 - 600) + (2529 - 600)) * 1.1));   // weeks -50 and -49 (this year 2 and 3) build up
  assert.equal(lotAhead([row(-51, 600)], recent, 1), 0);
});

test('failing needs two signs and one of them hard; using the limit or a dip alone is not failing', () => {
  assert.equal(isFailing(['receipts down 52%', 'limit 99% used and drawn still rising']), false);
  assert.equal(isFailing(['receipts down 52%', 'note: main customer slowing']), false);
  assert.equal(isFailing(['receipts down 52%', '2 returned item(s) in the last 3 weeks']), true);
  assert.equal(isFailing(['interest paid by drawing in 2 of the last 3 weeks', 'note: yard empty']), true);
});

import { fileFacts, expansionStep } from '../src/desk.ts';

test('the file: ask, worth and new trade; a new-trade ask is given a tenth first, then in steps (closed files 2 and 3)', () => {
  const f = fileFacts({ status: 'ok', response: { asks_for: 10789, valued_last_year: 3596, notes: 'Its main customer has slowed down. Asks for more to hire trucks and sell to small builders.' } }, 7392);
  assert.deepEqual([f.ask, f.worth, f.expansion], [10789, 3596, true]);
  assert.equal(expansionStep(f, 1), Math.round(7392 + 3397 * 0.1));
  assert.equal(expansionStep(f, 3), Math.round(7392 + 3397 * 0.4));
  assert.equal(expansionStep(f, 13), 10789);
  assert.equal(expansionStep(fileFacts({ asks_for: 14485, notes: 'Asks for more for the washed coffee season.' }, 4595), 5), 0);
});

test('the stake orders raises when funds are short: the smallest stake is trimmed first', () => {
  const over = [{ id: 'B01', limit: 5000, drawn: 5000 }, { id: 'B10', limit: 5000, drawn: 5000 }];
  const { final } = guard(over, { limits: { B01: 6000, B10: 6000 }, security: [], visits: [], outlook: {} },
    rules({ funds: 11000, stake: { B01: 9000, B10: 5500 } }));
  assert.deepEqual([final.limits.B01, final.limits.B10], [6000, 5000]);
});

import { decisiveSigns } from '../src/facts.ts';

test('round-tripping with one company and cash to head office are decisive (closed files 5 and 3, practice run 7)', () => {
  const trip = ['-3|in|Dawit and Family Trading|706', '-3|out|Dawit and Family Trading|687', '-2|in|Dawit and Family Trading|717', '-2|out|Dawit and Family Trading|708',
    '-1|in|Dawit and Family Trading|720', '-1|out|Dawit and Family Trading|735', '-1|in|Merkato Retailers|249', '-1|out|Goods for resale|646'];
  assert.match(decisiveSigns(trip)[0], /same sums in and out with Dawit and Family Trading in 3 weeks/);
  assert.equal(isFailing(decisiveSigns(trip)), true);
  const cash = ['2|out|Desta Enterprise|519', '2|out|Cash withdrawals, head office|481'];
  assert.match(decisiveSigns(cash)[0], /cash sent to head office in week 2/);
  assert.deepEqual(decisiveSigns(['1|in|Merkato Retailers|239', '1|out|Goods for resale|599']), []);
});
