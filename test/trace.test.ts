import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CreditDesk, checkResults, weekCost } from '../src/desk.ts';
import { mask, trim, makeTracer, offTracer, type Tracer } from '../src/trace.ts';
import { FakeDesk, fakeModel } from './fake-desk.ts';
import { runMarkdown } from '../src/report.ts';

/** A tracer that records what the desk sends, with no network. */
function recordingTracer() {
  const seen = { steps: [] as string[], tools: [] as string[], generations: [] as string[], guardrails: [] as string[], scores: [] as string[] };
  let current: string | null = null;
  const t: Tracer = {
    on: true,
    async step(name, a, fn) { seen.steps.push(`${name}@${a.run}#${a.kind}`); current = `trace-${name}`; const value = await fn(); current = null; return { value, traceId: `trace-${name}` }; },
    async tool(name, _i, fn) { seen.tools.push(name); return fn(); },
    async generation(name, _i, fn) { seen.generations.push(name); return fn(); },
    guardrails(notes) { for (const n of notes) seen.guardrails.push(`${n.rule}:${n.borrower}`); },
    score(name, value) { seen.scores.push(`${name}=${value}`); },
    currentTraceId: () => current,
    async url(id) { return id ? `https://langfuse.test/trace/${id}` : null; },
    async flush() {},
  };
  return { t, seen };
}

test('tracing is off without all three Langfuse settings, and the desk is unchanged', () => {
  assert.equal(makeTracer({ LANGFUSE_PUBLIC_KEY: 'pk-lf-x', LANGFUSE_SECRET_KEY: '' } as any), offTracer);
  assert.equal(makeTracer({} as any).on, false);
});

test('keys and tokens are masked before anything leaves, and big answers are cut', () => {
  const m: any = mask({ authorization: 'Bearer abc.def', operator_token: 'xyz', note: 'key sk-lf-123abc and sk-or-v1-999 here', rows: ['pk-lf-9 ok'] });
  assert.equal(m.authorization, '[redacted]');
  assert.equal(m.operator_token, '[redacted]');
  assert.equal(m.note, 'key [redacted] and [redacted] here');
  assert.equal(m.rows[0], '[redacted] ok');
  assert.match(String(trim('x'.repeat(5000), 100)), /4900 more characters/);
});

test('check results per borrower and the cost of a week by route', () => {
  const r = checkResults(['B01', 'B02', 'B03'], [{ borrower: 'B02', rule: 'harsh_step', proposed: 1, final: 2, why: '' }, { borrower: 'B02,B03', rule: 'visits', proposed: 3, final: 2, why: '' }]);
  assert.deepEqual(r, { B01: 'passed', B02: 'corrected: harsh_step, visits', B03: 'corrected: visits' });
  const c = weekCost([
    { route: 'reader', step: 'a', model: 'm', tokens_in: 100, tokens_out: 20, cost_usd: 0.001, replayed: false },
    { route: 'decider', step: 'b', model: 'm', tokens_in: 300, tokens_out: 50, cost_usd: 0.002, replayed: false },
    { route: 'decider', step: 'c', model: 'm', tokens_in: 0, tokens_out: 0, cost_usd: 0, replayed: true },
  ]);
  assert.equal(c.total_usd, 0.003);
  assert.deepEqual(c.decider, { calls: 2, replayed: 1, tokens_in: 300, tokens_out: 50, usd: 0.002 });
});

test('a traced week: one trace per step, tool and model calls, guardrails and scores, linked from the record', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'desk-trace-'));
  const world = new FakeDesk();
  const { t, seen } = recordingTracer();
  const desk = new CreditDesk({ dataDir, capUsd: 1, fake: fakeModel, makeWorld: () => world, quiet: true, retryMs: 1, tracer: t, kind: 'practice', version: '0.1.0+test' });
  desk.startSession({ run_id: 'run-t', world: { mcp_url: 'https://fake', operator_token: 't' } });
  await desk.idle();
  await desk.deliver({ event_id: 'tick-1', kind: 'tick' });
  await desk.idle();

  assert.deepEqual(seen.steps, ['onboarding@run-t#practice', 'week-01@run-t#practice']);
  assert.ok(seen.tools.includes('credit_read_statement') && seen.tools.includes('credit_set_limit') && seen.tools.includes('credit_read_desk'));
  assert.ok(seen.generations.some((g) => g.startsWith('decider:')));
  assert.ok(seen.guardrails.includes('allocated:B02'));
  assert.ok(seen.scores.includes('check_refused=1'));

  const w1 = JSON.parse(readFileSync(join(dataDir, 'runs', 'run-t', 'week-01.json'), 'utf8'));
  assert.deepEqual(w1.trace, { id: 'trace-week-01', url: 'https://langfuse.test/trace/trace-week-01' });
  assert.match(w1.checks.B02, /corrected: allocated/);
  assert.equal(w1.checks.B05, 'corrected: allocated');
  assert.ok(w1.cost.decider.calls >= 1);

  const md = runMarkdown(join(dataDir, 'runs', 'run-t'), { title: 'traced', kind: 'practice' });
  assert.match(md, /Trace: https:\/\/langfuse\.test\/trace\/trace-week-01/);
  assert.match(md, /\| Check \|/);
  assert.match(md, /Code checks that corrected the model: .*allocated [0-9]/);
});
