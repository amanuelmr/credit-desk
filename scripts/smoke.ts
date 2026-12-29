// Real models (READER_MODEL, DECIDER_MODEL) on the fake desk for a few weeks: checks the models' answers
// fit the code and shows what a week costs. Run: node --env-file=.env scripts/smoke.ts [weeks]
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CreditDesk } from '../src/desk.ts';
import { FakeDesk } from '../test/fake-desk.ts';

const weeks = Number(process.argv[2] ?? 2);
const dataDir = mkdtempSync(join(tmpdir(), 'desk-smoke-'));
const world = new FakeDesk();
const desk = new CreditDesk({ dataDir, capUsd: Number(process.env.LLM_SPEND_CAP_USD ?? 2.8), makeWorld: () => world, quiet: true, retryMs: 1 });
const s0 = desk.llm.totalSpend();
const t0 = Date.now();
desk.startSession({ run_id: 'smoke', world: { mcp_url: 'https://fake', operator_token: 't' } });
await desk.idle();
console.log(`onboard ${Date.now() - t0} ms, $${(desk.llm.totalSpend() - s0).toFixed(4)}`);
for (let w = 1; w <= weeks; w++) {
  world.week = w;
  const t = Date.now(); const s = desk.llm.totalSpend();
  await desk.deliver({ event_id: `t${w}`, kind: 'tick' });
  await desk.idle();
  const r = JSON.parse(readFileSync(join(dataDir, 'runs', 'smoke', `week-${String(w).padStart(2, '0')}.json`), 'utf8'));
  console.log(`week ${w}: ${Date.now() - t} ms, $${(desk.llm.totalSpend() - s).toFixed(4)}, model ${r.decision.model}${r.decision.fallback ? ' FALLBACK ' + r.decision.fallback : ''}, card ${r.card_chars} chars`);
  console.log('  visits', r.triage.visits, '| final', JSON.stringify(r.final.limits), '| outlook', JSON.stringify(r.final.outlook));
  console.log('  guard', r.guard.map((n: any) => `${n.borrower}:${n.rule}`).join(' '));
  console.log('  reasons', JSON.stringify(r.decision.reasons).slice(0, 400));
}
console.log('memo', JSON.stringify(desk.store.get('memo')).slice(0, 300));
console.log(`total $${(desk.llm.totalSpend() - s0).toFixed(4)} in ${Date.now() - t0} ms; data ${dataDir}`);
