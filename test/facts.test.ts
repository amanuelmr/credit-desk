import { test } from 'node:test';
import assert from 'node:assert/strict';
import { factCard, normalise, failingSignals } from '../src/facts.ts';

// The probe's B07 statement, as weekly rows (several rows a week are summed).
const b07 = { weeks: [
  { week: 1, receipts: 1230, interest: 48, payments: 640 },
  { week: 2, receipts: 1170, interest: 48, payments: 700 },
  { week: 3, receipts: 750, draws: 300, interest: 48, payments: 610 },
  { week: 4, receipts: 570, draws: 250, interest: 48, returned_items: 1 },
  { week: 4, receipts: 0, payments: 200 },
  { week: 5, receipts: 400, draws: 200, interest: 49, returned_cheques: ['CHQ 118'], payments: 150 },
  { week: 6, receipts: 350, interest: 49 },
] };

test('receipts, returned items and interest-by-draw weeks come from code', () => {
  const rows = normalise(b07);
  assert.deepEqual(rows.map((r) => r.receipts), [1230, 1170, 750, 570, 400, 350]);
  const c = factCard('B07', rows, 7544, 6900, [6000, 6200, 6500, 6700, 6900]);
  assert.equal(c.returned_items_total, 2);
  assert.deepEqual(c.interest_by_draw_weeks, [3, 4, 5]);
  assert.equal(c.receipts_early_avg, 1050);
  assert.equal(c.receipts_recent_avg, 440);
  assert.equal(c.receipts_change_pct, -58);
  assert.ok(c.signals.length >= 3, c.signals.join('; '));
});

test('a steady borrower has no failing signals', () => {
  const rows = normalise([1, 2, 3, 4, 5, 6].map((week) => ({ week, credits: '2,500', interest: 40 })));
  const c = factCard('B02', rows, 5152, 3500);
  assert.equal(c.receipts_change_pct, 0);
  assert.deepEqual(failingSignals(c, []), []);
  assert.equal(failingSignals(c, ['suppliers on cash only']).length, 1);
});
