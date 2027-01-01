import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CreditDesk } from '../src/desk.ts';
import { FakeDesk, fakeModel } from './fake-desk.ts';
import { runMarkdown } from '../src/report.ts';

function setup() {
  const dataDir = mkdtempSync(join(tmpdir(), 'desk-'));
  const world = new FakeDesk();
  const desk = new CreditDesk({ dataDir, capUsd: 1, fake: fakeModel, makeWorld: () => world, quiet: true, retryMs: 1 });
  desk.startSession({ run_id: 'run-1', world: { mcp_url: 'https://fake', operator_token: 't' }, virtual_now: '2027-01-04T08:00:00Z' });
  return { desk, world, dataDir };
}
const limitCalls = (w: FakeDesk) => w.calls.filter((c) => c.tool === 'credit_set_limit');

test('a quarter on the fake desk: guard corrections, exactly-once ticks, outlooks and the outcome', async () => {
  const { desk, world, dataDir } = setup();
  await desk.idle();
  assert.equal(world.calls.filter((c) => c.tool === 'credit_open_desk').length, 1);

  // week 1
  const a1 = await desk.deliver({ event_id: 'tick-1', kind: 'tick', virtual_now: '2027-01-04T09:00:00Z' });
  assert.equal(a1.status, 'handled', 'the week is worked inside the delivery');
  assert.match(a1.summary, /week 1/);
  await desk.idle();
  const w1 = JSON.parse(readFileSync(join(dataDir, 'runs', 'run-1', 'week-01.json'), 'utf8'));

  // B02's cut lifted to headroom above its draw (not failing), B01's harsh cut allowed (failing), B04's oversized raise set to its need
  const by = (id: string, rule: string) => w1.guard.find((n: any) => n.borrower === id && n.rule === rule);
  assert.ok(by('B02', 'allocated'), 'B02 kept headroom');
  assert.equal(w1.final.limits.B02, 5152);   // sound and the desk not short: not cut as it pays back
  assert.equal(w1.final.limits.B01, 6200);   // failing: held at drawn, not cut under it
  assert.ok(w1.harsh_allowed.includes('B01'));
  assert.ok(by('B04', 'allocated'), 'a raise past its need is set by need');
  assert.ok(w1.final.limits.B04 + w1.final.limits.B05 <= 9000, 'the group stays under its cap');
  assert.equal(w1.triage.visits.length, 3);
  assert.equal(world.calls.filter((c) => c.tool === 'credit_send_officer').length, 2, 'two visits a week');
  const afterWeek1 = limitCalls(world).length;
  const borrowers = new Set(limitCalls(world).map((c: any) => c.args.borrower));
  assert.equal(afterWeek1, borrowers.size, 'one limit write per borrower');
  assert.ok(borrowers.has('B05'), 'an unchanged limit is set too: a limit for each borrower every week');

  // the same tick again: the first answer, nothing new done
  const again = await desk.deliver({ event_id: 'tick-1', kind: 'tick', virtual_now: '2027-01-04T09:00:00Z' });
  assert.deepEqual(again, a1);
  // a second tick in week 1 (week 1 stays open three days): nothing new either
  await desk.deliver({ event_id: 'tick-1b', kind: 'tick', virtual_now: '2027-01-05T09:00:00Z' });
  await desk.idle();
  assert.equal(limitCalls(world).length, afterWeek1);

  // week 2: outlooks are filed once
  world.week = 2;
  await desk.deliver({ event_id: 'tick-2', kind: 'tick', virtual_now: '2027-01-11T09:00:00Z' });
  await desk.idle();
  const filed = world.calls.filter((c) => c.tool === 'credit_file_outlook');
  assert.equal(filed.length, 1);
  assert.equal((filed[0].args.outlooks as any[]).find((o) => o.borrower === 'B01').chance, 85);

  // after the valuation
  world.books[0].stopped = true;
  world.valued = true;
  await desk.deliver({ event_id: 'tick-final', kind: 'tick', virtual_now: '2027-04-26T09:00:00Z' });
  await desk.idle();
  const out = JSON.parse(readFileSync(join(dataDir, 'runs', 'run-1', 'outcome.json'), 'utf8'));
  assert.deepEqual(out.stopped, ['B01']);
  assert.deepEqual(out.stopped_in, { B01: 'after week 13, before the valuation' });
  assert.ok(out.brier['2'] < 0.02, JSON.stringify(out.brier));

  // the runs/ report carries each week's decisions, the guard's corrections and the outlooks beside the outcome
  const md = runMarkdown(join(dataDir, 'runs', 'run-1'), { title: 'fake quarter', kind: 'practice', link: 'https://example/run', score: '0' });
  assert.match(md, /## Outlooks beside what happened/);
  assert.match(md, /\| B01 \| 85 \|.*stopped trading \|/);
  assert.match(md, /## Week 1/);
  assert.match(md, /B02 allocated: proposed 1,000, final 5,152/);
});

test('stop: no more writes, and a repeated stop gets the first answer', async () => {
  const { desk, world } = setup();
  await desk.idle();
  const s1 = desk.stop({ stop_id: 's1', reason: 'test' });
  assert.deepEqual(desk.stop({ stop_id: 's1' }), s1);
  const a = await desk.deliver({ event_id: 'tick-1', kind: 'tick' });
  assert.equal(a.status, 'ignored');
  await desk.idle();
  assert.equal(limitCalls(world).length, 0);
  assert.equal(desk.status().state, 'stopped');
});

test('start_session takes the world token as app_token, and a stop from another run does not block this one', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'desk-'));
  const world = new FakeDesk();
  let opened = '';
  const desk = new CreditDesk({ dataDir, capUsd: 1, fake: fakeModel, makeWorld: (w) => { opened = w.operator_token; return world; }, quiet: true, retryMs: 1 });
  desk.stop({ stop_id: 'check-stop' });
  assert.equal(desk.startSession({ run_id: 'r1', world: { mcp_url: 'https://fake' } }).accepted, false);
  const a = desk.startSession({ run_id: 'r1', world: { mcp_url: 'https://fake', app_token: 'door' }, virtual_now: '2027-01-04T08:00:00Z' });
  assert.equal(a.accepted, true, 'a refused start is not remembered, so the corrected one opens');
  assert.equal(opened, 'door');
  await desk.idle();
  const r = await desk.deliver({ event_id: 'CD-W01', kind: 'tick', payload: { week: 1 } });
  assert.equal(r.status, 'handled');
  await desk.idle();
  assert.ok(world.calls.some((c) => c.tool === 'credit_set_limit'), 'week 1 was worked');
});

test('a tick that comes before its start_session waits for it and is worked on that run', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'desk-'));
  const world = new FakeDesk();
  const desk = new CreditDesk({ dataDir, capUsd: 1, fake: fakeModel, makeWorld: () => world, quiet: true, retryMs: 1, sessionWaitMs: 2000 });
  const early = desk.deliver({ event_id: 'CD-W01', kind: 'tick', run_id: 'r-early', payload: { week: 1 } });
  setTimeout(() => desk.startSession({ run_id: 'r-early', world: { mcp_url: 'https://fake', app_token: 'door' } }), 300);
  const a = await early;
  assert.equal(a.status, 'handled');
  assert.ok(limitCalls(world).length > 0, 'the week was worked once the session started');
});
