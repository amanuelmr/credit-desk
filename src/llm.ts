// Model calls through OpenRouter's chat endpoint, on two routes:
//   reader  (READER_MODEL, Haiku 5.5)          turns free text (files, visits, pages) into short notes
//   decider (DECIDER_MODEL, Gemini 3.8 Flash)   chooses visits, limits, security and outlooks
// Each route may list a second model after a comma, tried when the first fails.
// - Every answer is journaled by a key built from the step, so a repeated step replays the saved answer
//   instead of calling (and paying) again.
// - Spend is the cost OpenRouter reports. A hard cap across ALL runs (data/spend.json) stops every model
//   call when reached; the desk then holds limits where they are (see desk.ts).
// - A fake (tests) answers without network or spend.

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Store } from './store.ts';
import { offTracer, type Tracer } from './trace.ts';

export type RouteName = 'reader' | 'decider';
export type LlmResult = { json: any; model: string; tokens_in: number; tokens_out: number; cost_usd: number; replayed: boolean; ms: number };
export type Fake = (route: RouteName, system: string, user: string) => any;
export class SpendCapReached extends Error {}
/** One model call as the week record counts it (replayed calls cost nothing). */
export type CallCost = { route: RouteName; step: string; model: string; tokens_in: number; tokens_out: number; cost_usd: number; replayed: boolean };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const list = (s?: string) => (s ?? '').split(',').map((x) => x.trim()).filter(Boolean);

/** Sonnet 5.6 and Gemini 3.x on OpenRouter refuse "reasoning off"; they run with low effort. */
export function reasoningFor(model: string): Record<string, unknown> {
  return /gemini|sonnet|opus/.test(model) ? { effort: 'low' } : { enabled: false };
}

function parseJson(text: string): any {
  const s = text.indexOf('{');
  const e = text.lastIndexOf('}');
  if (s < 0 || e <= s) throw new Error('no JSON object in model output');
  return JSON.parse(text.slice(s, e + 1));
}

export class Llm {
  private store: Store;
  /** Langfuse tracing (off by default): each model call becomes a generation with tokens and cost. */
  tracer: Tracer = offTracer;
  /** Every call this process made, in order; the desk takes each week's slice for its cost lines. */
  readonly calls: CallCost[] = [];
  private o: { capUsd: number; spendFile: string; fake?: Fake | null; env?: NodeJS.ProcessEnv };
  constructor(store: Store, o: { capUsd: number; spendFile: string; fake?: Fake | null; env?: NodeJS.ProcessEnv }) {
    this.store = store;
    this.o = o;
  }

  private env() { return this.o.env ?? process.env; }
  models(route: RouteName): string[] {
    if (this.o.fake) return [`fake-${route}`];
    const e = this.env();
    return list(route === 'reader' ? e.READER_MODEL ?? 'anthropic/claude-haiku-5.5' : e.DECIDER_MODEL ?? 'google/gemini-3.8-flash');
  }

  /** Spend across every run so far, in USD. */
  totalSpend(): number {
    try { return existsSync(this.o.spendFile) ? Number(JSON.parse(readFileSync(this.o.spendFile, 'utf8')).usd) || 0 : 0; } catch { return 0; }
  }
  private addSpend(usd: number) {
    if (!usd) return;
    mkdirSync(dirname(this.o.spendFile), { recursive: true });
    writeFileSync(this.o.spendFile, JSON.stringify({ usd: +(this.totalSpend() + usd).toFixed(6), at: new Date().toISOString() }));
  }

  async json(q: { route: RouteName; system: string; user: string; maxTokens: number; stepKey: string; timeoutMs?: number }): Promise<LlmResult> {
    const r = await this.tracer.generation(`${q.route}:${q.stepKey}`, { system: q.system, user: q.user },
      async () => { const x = await this.call(q); return { ...x, output: x.json }; });
    this.calls.push({ route: q.route, step: q.stepKey, model: r.model, tokens_in: r.tokens_in, tokens_out: r.tokens_out, cost_usd: r.cost_usd, replayed: r.replayed });
    const { output: _o, ...out } = r;
    return out;
  }

  private async call(q: { route: RouteName; system: string; user: string; maxTokens: number; stepKey: string; timeoutMs?: number }): Promise<LlmResult> {
    const key = createHash('sha256').update(`${q.route}\n${q.stepKey}\n${q.system}\n${q.user}`).digest('hex').slice(0, 32);
    const saved = this.store.journal(key);
    if (saved) return { ...saved, replayed: true, cost_usd: 0, ms: 0 };
    const t0 = Date.now();
    if (this.o.fake) {
      const json = this.o.fake(q.route, q.system, q.user);
      const out = { json, model: `fake-${q.route}`, tokens_in: Math.ceil((q.system.length + q.user.length) / 4), tokens_out: Math.ceil(JSON.stringify(json).length / 4), cost_usd: 0 };
      this.store.putJournal(key, out.model, out, 0);
      return { ...out, replayed: false, ms: Date.now() - t0 };
    }
    if (this.totalSpend() >= this.o.capUsd) throw new SpendCapReached(`model spend cap $${this.o.capUsd} reached`);
    const e = this.env();
    const base = (e.LLM_BASE_URL ?? 'https://openrouter.ai/api/v1').replace(/\/+$/, '');
    let lastErr: Error | null = null;
    for (const model of this.models(q.route)) {
      const reasoning = reasoningFor(model);
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          const res = await fetch(`${base}/chat/completions`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${e.LLM_API_KEY}` },
            body: JSON.stringify({
              model, temperature: 0.2,
              // Reasoning tokens count against max_tokens: give them room.
              max_tokens: 'effort' in reasoning ? q.maxTokens + 2500 : q.maxTokens,
              messages: [{ role: 'system', content: q.system }, { role: 'user', content: q.user }],
              response_format: { type: 'json_object' }, usage: { include: true }, reasoning,
            }),
            signal: AbortSignal.timeout(q.timeoutMs ?? 60_000),
          });
          const body: any = await res.json().catch(() => ({}));
          const cost = Number(body.usage?.cost ?? 0) || 0;
          this.addSpend(cost);
          if (res.status === 429 || res.status >= 500) throw new Error(`HTTP ${res.status}`);
          if (!res.ok) { lastErr = new Error(`HTTP ${res.status}: ${JSON.stringify(body).slice(0, 200)}`); break; }
          const text: string = body.choices?.[0]?.message?.content ?? '';
          let json: any;
          try { json = parseJson(text); } catch (pe) {
            this.store.putJournal(`fail:${key}:${model}:${attempt}:${Date.now()}`, model, { failed: true, text: text.slice(0, 400), finish: body.choices?.[0]?.finish_reason }, cost);
            throw pe;
          }
          const out = { json, model, tokens_in: Number(body.usage?.prompt_tokens ?? 0), tokens_out: Number(body.usage?.completion_tokens ?? 0), cost_usd: cost };
          this.store.putJournal(key, model, out, cost);
          return { ...out, replayed: false, ms: Date.now() - t0 };
        } catch (err) {
          lastErr = err as Error;
          if (attempt < 3) await sleep(800 * attempt * attempt);
        }
      }
    }
    throw lastErr ?? new Error('model call failed');
  }
}
