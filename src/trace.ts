// Langfuse tracing for the desk. Off unless LANGFUSE_PUBLIC_KEY, LANGFUSE_SECRET_KEY and LANGFUSE_BASE_URL are
// all set; then every run is sent to Langfuse as it happens. With tracing off the desk plays exactly the same.
//
// Shape of a run in Langfuse
//   session      the run id: every trace of one quarter
//   trace        one per desk step: onboarding, each week, the valuation. A week is complete and flushed
//                when it ends, so a killed process loses at most the week it was working.
//   observations under a week: a tool observation per credit_* call, a generation per model call (model,
//                tokens, cost from OpenRouter), and a guardrail observation per correction the code checks made
//   scores       check_refused (yes/no) on each guardrail observation and on the week; guard_corrections and
//                week_cost_usd on the week; brier_week_N and stopped_trading on the valuation
//   attributes   version = package version + commit, tags = [practice|final], environment = practice|final
//
// The week record keeps the trace id and link, so each decision in runs/ points to its trace.
// Keys and tokens never go into inputs, outputs, names or metadata; the mask below removes any that slip in.
import { LangfuseSpanProcessor } from '@langfuse/otel';
import { getActiveTraceId, propagateAttributes, startActiveObservation } from '@langfuse/tracing';
import { LangfuseClient } from '@langfuse/client';
import { NodeTracerProvider } from '@opentelemetry/sdk-trace-node';

export type StepAttrs = { run: string; version: string; kind: string; metadata?: Record<string, string> };
export type GenInfo = { model: string; tokens_in: number; tokens_out: number; cost_usd: number; output?: unknown; replayed?: boolean };
export type GuardInfo = { borrower: string; rule: string; proposed: unknown; final: unknown; why: string };

export interface Tracer {
  readonly on: boolean;
  /** Runs fn as one trace in the run's session; returns fn's value and the trace id (null when off). */
  step<T>(name: string, a: StepAttrs, fn: () => Promise<T>): Promise<{ value: T; traceId: string | null }>;
  tool<T extends { ok: boolean }>(name: string, input: unknown, fn: () => Promise<T>): Promise<T>;
  generation<T extends GenInfo>(name: string, input: unknown, fn: () => Promise<T>): Promise<T>;
  /** One guardrail observation per correction, each scored check_refused = true. */
  guardrails(notes: GuardInfo[]): void;
  /** A score on the trace that is active now (the step being worked). */
  score(name: string, value: number, dataType: 'NUMERIC' | 'BOOLEAN', comment?: string): void;
  /** The trace being worked now (null when off or outside a step). */
  currentTraceId(): string | null;
  url(traceId: string | null): Promise<string | null>;
  flush(): Promise<void>;
}

const SECRET = /(sk-lf-[\w-]+|pk-lf-[\w-]+|sk-or-[\w-]+|Bearer\s+[\w.-]+|eyJ[\w-]{10,}\.[\w-]+\.[\w-]+)/g;
export function mask(data: unknown): unknown {
  if (typeof data === 'string') return data.replace(SECRET, '[redacted]');
  if (Array.isArray(data)) return data.map(mask);
  if (data && typeof data === 'object') {
    return Object.fromEntries(Object.entries(data).map(([k, v]) => [k, /token|secret|api_?key|authorization|password/i.test(k) ? '[redacted]' : mask(v)]));
  }
  return data;
}

/** Big desk answers (statements, files) are cut so a trace stays readable; the full answer is in raw/. */
export function trim(v: unknown, n = 4000): unknown {
  const s = typeof v === 'string' ? v : JSON.stringify(v ?? null);
  if (s.length <= n) return v;
  return `${s.slice(0, n)} … [${s.length - n} more characters in the run's raw/ files]`;
}

export const offTracer: Tracer = {
  on: false,
  async step(_n, _a, fn) { return { value: await fn(), traceId: null }; },
  tool: (_n, _i, fn) => fn(),
  generation: (_n, _i, fn) => fn(),
  guardrails() {},
  score() {},
  currentTraceId() { return null; },
  async url() { return null; },
  async flush() {},
};

export function langfuseConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return !!(env.LANGFUSE_PUBLIC_KEY && env.LANGFUSE_SECRET_KEY && env.LANGFUSE_BASE_URL);
}

export function makeTracer(env: NodeJS.ProcessEnv = process.env, log: (e: string, d?: any) => void = () => {}): Tracer {
  if (!langfuseConfigured(env)) { log('trace.off', { reason: 'LANGFUSE_PUBLIC_KEY, LANGFUSE_SECRET_KEY or LANGFUSE_BASE_URL is empty' }); return offTracer; }
  const processor = new LangfuseSpanProcessor({ mask: ({ data }) => mask(data) });
  const provider = new NodeTracerProvider({ spanProcessors: [processor] });
  provider.register();
  const client = new LangfuseClient();
  log('trace.on', { base_url: env.LANGFUSE_BASE_URL });

  const safely = (what: string, f: () => void) => { try { f(); } catch (e) { log('trace.failed', { what, error: (e as Error).message }); } };

  const t: Tracer = {
    on: true,
    async step(name, a, fn) {
      let traceId: string | null = null;
      const value = await propagateAttributes(
        { sessionId: a.run, version: a.version, tags: [a.kind], environment: a.kind, traceName: name, metadata: { run: a.run, ...(a.metadata ?? {}) } },
        () => startActiveObservation(name, async (span) => {
          traceId = getActiveTraceId() ?? null;
          span.update({ input: { run: a.run, step: name } });
          const v = await fn();
          span.update({ output: trim(v, 1000) });
          return v;
        }, { asType: 'agent' }),
      );
      await t.flush();
      return { value, traceId };
    },
    tool(name, input, fn) {
      return startActiveObservation(name, async (o) => {
        o.update({ input: trim(input, 1000) });
        const r = await fn();
        o.update({ output: trim(r), level: r.ok ? 'DEFAULT' : 'ERROR', statusMessage: r.ok ? undefined : 'the desk refused or failed this call' });
        return r;
      }, { asType: 'tool' });
    },
    generation(name, input, fn) {
      return startActiveObservation(name, async (g) => {
        g.update({ input: trim(input, 6000) });
        const r = await fn();
        g.update({
          model: r.model, output: trim(r.output, 4000),
          usageDetails: { input: r.tokens_in, output: r.tokens_out },
          costDetails: { total: r.cost_usd },
          metadata: { replayed: String(!!r.replayed) },
        });
        return r;
      }, { asType: 'generation' });
    },
    guardrails(notes) {
      for (const n of notes) {
        safely('guardrail', () => {
          void startActiveObservation(`check:${n.rule}`, async (o) => {
            o.update({ input: { borrower: n.borrower, rule: n.rule, proposed: n.proposed }, output: { final: n.final, why: n.why } });
            client.score.activeObservation({ name: 'check_refused', value: 1, dataType: 'BOOLEAN', comment: `${n.rule} on ${n.borrower}` });
          }, { asType: 'guardrail' });
        });
      }
    },
    score(name, value, dataType, comment) {
      safely('score', () => client.score.activeTrace({ name, value, dataType, comment }));
    },
    currentTraceId() { return getActiveTraceId() ?? null; },
    async url(traceId) {
      if (!traceId) return null;
      try { return await client.getTraceUrl(traceId); } catch (e) { log('trace.url_failed', { error: (e as Error).message }); return null; }
    },
    async flush() {
      try { await processor.forceFlush(); await client.flush(); } catch (e) { log('trace.flush_failed', { error: (e as Error).message }); }
    },
  };
  return t;
}
