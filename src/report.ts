// Turns one run's saved files (data/runs/<run>/session.json, week-NN.json, outcome.json) into the
// markdown the repository keeps under runs/: link, version, score, each week's decisions with the
// evidence and the reason, the guard's corrections, and the outlooks beside what happened.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export type RunMeta = { title: string; kind: 'practice' | 'final'; link?: string; score?: string; notes?: string };

const read = (f: string) => JSON.parse(readFileSync(f, 'utf8'));
const cell = (s: unknown) => String(s ?? '').replace(/\|/g, '/').replace(/\s+/g, ' ').trim();
const n = (x: unknown) => (typeof x === 'number' ? x.toLocaleString('en-US') : x == null ? '' : String(x));

export function weeksOf(runDir: string): any[] {
  return readdirSync(runDir).filter((f) => /^week-\d+\.json$/.test(f)).sort().map((f) => read(join(runDir, f)));
}

export function runMarkdown(runDir: string, meta: RunMeta): string {
  const session = existsSync(join(runDir, 'session.json')) ? read(join(runDir, 'session.json')) : {};
  const outcome = existsSync(join(runDir, 'outcome.json')) ? read(join(runDir, 'outcome.json')) : null;
  const weeks = weeksOf(runDir);
  const L: string[] = [];
  L.push(`# ${meta.title}`, '');
  L.push(`- Kind: ${meta.kind}`);
  L.push(`- Run link: ${meta.link ?? 'not recorded'}`);
  L.push(`- Run id: ${session.run_id ?? 'unknown'}`);
  L.push(`- Version that played: ${session.version ?? 'unknown'}`);
  L.push(`- Models: ${(session.models ?? []).join(', ') || 'unknown'}`);
  L.push(`- Score: ${meta.score ?? 'not recorded'}`);
  L.push(`- Model spend (all runs so far, at the end of this one): $${outcome?.spend_usd ?? weeks.at(-1)?.spend_usd ?? 0}`);
  const runCost = weeks.reduce((s, w) => s + (w.cost?.total_usd ?? 0), 0);
  L.push(`- This run's model cost: $${+runCost.toFixed(4)} (reader $${+weeks.reduce((s, w) => s + (w.cost?.reader?.usd ?? 0), 0).toFixed(4)}, decider $${+weeks.reduce((s, w) => s + (w.cost?.decider?.usd ?? 0), 0).toFixed(4)})`);
  if (outcome?.trace?.url) L.push(`- Valuation trace: ${outcome.trace.url}`);
  const fired: Record<string, number> = {};
  for (const w of weeks) for (const g of w.guard ?? []) fired[g.rule] = (fired[g.rule] ?? 0) + 1;
  L.push(`- Code checks that corrected the model: ${Object.entries(fired).map(([r, k]) => `${r} ${k}`).join(', ') || 'none'}`);
  if (meta.notes) L.push('', meta.notes);

  if (outcome) {
    L.push('', '## Outlooks beside what happened', '');
    const filedWeeks = Object.keys(outcome.brier ?? {});
    L.push(`| Borrower | ${filedWeeks.map((w) => `Outlook wk ${w}`).join(' | ')} | Final limit | Drawn | At the valuation |`);
    L.push(`|---|${filedWeeks.map(() => '---').join('|')}|---|---|---|`);
    for (const b of outcome.borrowers ?? []) {
      L.push(`| ${b.id} | ${filedWeeks.map((w) => n(b.outlooks?.[w])).join(' | ')} | ${n(b.limit)} | ${n(b.drawn)} | ${b.stopped ? 'stopped trading' : 'trading'} |`);
    }
    L.push('', `Brier by filing week (lower is better): ${filedWeeks.map((w) => `week ${w} ${outcome.brier[w]}`).join(', ') || 'none filed'}`);
  }

  for (const w of weeks) {
    L.push('', `## Week ${w.week}`, '');
    L.push(`Funds ${n(w.desk?.funds)}, single cap ${n(w.desk?.single_cap)}, group cap ${n(w.desk?.group_cap)}. Decider ${w.decision?.model ?? 'none'}${w.decision?.fallback ? ` (fallback: ${w.decision.fallback})` : ''}.`);
    if (w.cost) L.push('', `Cost $${w.cost.total_usd}: reader ${w.cost.reader.calls} calls, ${w.cost.reader.tokens_in}+${w.cost.reader.tokens_out} tokens, $${w.cost.reader.usd}; decider ${w.cost.decider.calls} calls, ${w.cost.decider.tokens_in}+${w.cost.decider.tokens_out} tokens, $${w.cost.decider.usd}.`);
    L.push('', `Trace: ${w.trace?.url ?? (w.trace?.id ? `id ${w.trace.id}` : 'tracing was off')}. Week record: week-${String(w.week).padStart(2, '0')}.json; desk answers: raw/*-w${w.week}.json`);
    const visits = Object.entries(w.visits ?? {});
    if (visits.length) {
      L.push('', 'Officer visits:');
      for (const [id, v] of visits as [string, any][]) L.push(`- ${id}: ${cell(v.seen ?? JSON.stringify(v))}${v.flags?.length ? ` (flags: ${v.flags.join(', ')})` : ''}`);
    }
    if (w.market?.length) L.push('', `Market: ${cell(w.market.join('; '))}`);
    L.push('', '| Borrower | Limit before | Drawn | Proposed | Final | Check | Outlook | Signals | Reason | Evidence | Would reverse if | Raw records |');
    L.push('|---|---|---|---|---|---|---|---|---|---|---|---|');
    for (const [id, b] of Object.entries(w.before ?? {}) as [string, any][]) {
      const f = w.facts?.[id];
      L.push(`| ${id} | ${n(b.limit)} | ${n(b.drawn)} | ${n(w.decision?.limits?.[id])} | ${n(w.final?.limits?.[id])} | ${cell(w.checks?.[id] ?? '')} | ${n(w.final?.outlook?.[id])} | ${cell((f?.signals ?? []).join('; '))} | ${cell(w.decision?.reasons?.[id])} | ${cell([].concat(w.decision?.evidence?.[id] ?? []).join('; '))} | ${cell(w.decision?.reverse_if?.[id])} | statement-${id}-w${w.week}${w.visits?.[id] ? `, visit-${id}-w${w.week}` : ''} |`);
    }
    if (w.guard?.length) {
      L.push('', 'Checks outside the model:');
      for (const g of w.guard) L.push(`- ${g.borrower} ${g.rule}: proposed ${n(g.proposed)}, final ${n(g.final)}. ${cell(g.why)}`);
    }
    const sec = (w.applied ?? []).filter((a: any) => a.kind === 'security').map((a: any) => a.borrower);
    const out = (w.applied ?? []).filter((a: any) => a.kind === 'outlook');
    if (sec.length) L.push('', `Security asked: ${sec.join(', ')}`);
    if (out.length) L.push('', `Outlook filed for week ${out.map((o: any) => o.weeks.join(',')).join(',')}${out.some((o: any) => !o.ok) ? ' (the desk refused it)' : ''}`);
  }
  return L.join('\n') + '\n';
}
