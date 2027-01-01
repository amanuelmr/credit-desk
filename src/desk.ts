// The credit desk: the five operator@1.0.0 tools and the weekly cycle.
//
// start_session  stores the session, answers at once, then in the background opens the desk
//                (credit_open_desk, once per run) and onboards: handbook, closed files, market page and
//                every borrower's file go through the reader into the memo and the profiles.
// deliver        each event id is answered once (store.claimEvent); a repeated id gets the first answer
//                and does nothing. Ticks are queued and worked in arrival order. A desk week is worked
//                once (store.claimWeek): week 1 stays open three virtual days, and its later ticks do nothing new.
// weekly cycle   read desk -> statements (code: fact cards) -> market page -> triage (decider) ->
//                officer visits (reader) -> decide (decider) -> guard (code) -> write limits, security
//                and, in outlook weeks, the outlooks -> notebook + week record (data/runs/<run>/week-NN.json)
// last tick      after the valuation: read the desk, record who stopped trading, score the outlooks (Brier).

import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openStore, type Store } from './store.ts';
import { Llm, SpendCapReached, type CallCost, type Fake } from './llm.ts';
import { advancePaid, confirmedBy, decisiveSigns, factCard, fadingCustomers, failingSignals, lotAhead, mainCustomerFading, mainCustomerGone, paysTo, normalise, rowsOf, seasonAhead, shrinking, tillsClosed, type FactCard } from './facts.ts';
import { allocate, type Need } from './allocate.ts';
import { guard, type BorrowerState, type GuardNote } from './guard.ts';
import { McpDesk, pick, type DeskBorrower, type DeskState, type DeskWorld } from './world/desk.ts';
import * as A from './agents.ts';
import { offTracer, type Tracer } from './trace.ts';

export type DeskOptions = {
  dataDir: string;
  /** How long a tick's delivery waits for the week before answering deferred (default 100 s of the ~120 s budget). */
  deliverBudgetMs?: number;
  capUsd: number;
  fake?: Fake | null;
  makeWorld?: (w: { mcp_url: string; operator_token: string }, runDir: string, log: (e: string, d?: any) => void) => DeskWorld;
  version?: string;
  /** Lessons from earlier quarters that carry over (lessons.json "carry"); shown to the decider every week. */
  lessons?: string[];
  quiet?: boolean;
  /** How long a tick that came before its run's start_session waits for it (default 15 s). */
  sessionWaitMs?: number;
  /** Waits between desk reads while the books are not ready (ms). */
  retryMs?: number;
  /** Langfuse tracing; off when not given. */
  tracer?: Tracer;
  /** practice or final: the tag and environment on every trace. */
  kind?: string;
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const clip = (s: unknown, n: number) => String(s ?? '').replace(/\s+/g, ' ').slice(0, n);
const safe = (s: string) => s.replace(/[^\w.-]/g, '_');

export class CreditDesk {
  readonly store: Store;
  readonly llm: Llm;
  private o: DeskOptions;
  private world: DeskWorld | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private inflight = new Map<string, Promise<any>>();
  private onboarding: Promise<void> | null = null;
  private busy = 0;
  readonly tracer: Tracer;

  constructor(o: DeskOptions) {
    this.o = o;
    this.store = openStore(join(o.dataDir, 'desk.sqlite'));
    this.llm = new Llm(this.store, { capUsd: o.capUsd, spendFile: join(o.dataDir, 'spend.json'), fake: o.fake ?? null });
    this.tracer = o.tracer ?? offTracer;
    this.llm.tracer = this.tracer;
  }

  /** Runs one desk step as its own trace in the run's session (a plain call when tracing is off). */
  private async traced<T>(name: string, fn: () => Promise<T>): Promise<T> {
    const r = await this.tracer.step(name, { run: this.run(), version: this.o.version ?? '0.1.0', kind: this.o.kind ?? 'practice' }, fn);
    return r.value;
  }

  log(e: string, d?: any) {
    if (this.o.quiet) return;
    console.log(JSON.stringify({ at: new Date().toISOString(), e, ...(d ?? {}) }));
  }

  private run(): string { return this.store.get<any>('session')?.run_id ?? 'no-run'; }
  runDir(): string { return join(this.o.dataDir, 'runs', safe(this.run())); }

  // ------------------------------------------------------------------ describe / status / stop
  describe() {
    return {
      contract: 'operator', contract_version: '1', name: 'credit-desk', version: this.o.version ?? '0.1.0',
      repo_url: process.env.OPERATOR_REPO_URL || undefined,
      models: [...this.llm.models('decider'), ...this.llm.models('reader')],
      capabilities: ['weekly-limits', 'officer-visits', 'security', 'outlooks', 'guard-outside-model', 'exactly-once-events'],
    };
  }

  status() {
    const state = this.killed() ? 'stopped' : this.busy > 0 ? 'working' : 'idle';
    return { state: state as 'working' | 'idle' | 'stopped', memory_version: String(this.store.weeks().length) };
  }

  /** A stop holds only for the run it was sent to (a contract check's stop never blocks the next real run). */
  private killed(): boolean {
    const k = this.store.get<{ run?: string }>('kill');
    return !!k && (k.run ?? this.run()) === this.run();
  }

  stop(input: { stop_id: string; reason?: string; virtual_now?: string }) {
    const id = `${this.run()}::${input.stop_id}`;
    const first = this.store.firstAnswer('stop', id);
    if (first) return first;
    this.store.set('kill', { run: this.run(), stop_id: input.stop_id, reason: input.reason ?? '', vnow: input.virtual_now ?? null });
    this.log('kill.on', { stop_id: input.stop_id, reason: input.reason });
    return this.store.saveAnswer('stop', id, { stopped: true, open_actions: 0 });
  }

  // ------------------------------------------------------------------ start_session
  startSession(input: any) {
    const runId = String(input?.run_id ?? '');
    const first = this.store.firstAnswer('start_session', runId);
    if (first) return first;
    // Sim Hours sends the world's door token as world.app_token; operator_token and token are accepted too.
    const token = input?.world?.operator_token ?? input?.world?.app_token ?? input?.world?.token;
    // A refusal is not stored, so a corrected retry of the same run can still open it.
    if (!runId || !input?.world?.mcp_url || !token) return { accepted: false, message: 'missing run_id, world.mcp_url or world.app_token' };
    const world = { mcp_url: String(input.world.mcp_url), operator_token: String(token) };
    const prev = this.store.get<any>('session');
    if (prev?.run_id && prev.run_id !== runId) {
      this.store.archiveTo(join(this.o.dataDir, 'archive', `${safe(prev.run_id)}.sqlite`));
      this.log('run.archived', { previous: prev.run_id, next: runId });
    }
    this.store.set('session', { run_id: runId, world, virtual_now: input.virtual_now ?? null, brief: clip(input.brief, 4000), goal: input.goal ?? null });
    this.store.set('kill', null);
    this.connectWorld();
    mkdirSync(this.runDir(), { recursive: true });
    writeFileSync(join(this.runDir(), 'session.json'), JSON.stringify({ run_id: runId, virtual_now: input.virtual_now, brief: input.brief, goal: input.goal, version: this.o.version, lessons: this.o.lessons ?? [], models: this.describe().models }, null, 2));
    const answer = this.store.saveAnswer('start_session', runId, { accepted: true, message: 'credit desk opening the books' });
    this.onboarding = this.openAndOnboard().catch((e) => this.log('onboard.failed', { error: (e as Error).message }));
    return answer;
  }

  private connectWorld() {
    const s = this.store.get<any>('session');
    if (!s?.world) return;
    const make = this.o.makeWorld ?? ((w, dir, log) => new McpDesk(w.mcp_url, w.operator_token, dir, log));
    const w = make(s.world, this.runDir(), (e, d) => this.log(e, d));
    const t = this.tracer;
    // Every credit_* call becomes a tool observation under the step being worked.
    this.world = t.on ? {
      call: (tool, values, save) => t.tool(tool, values, () => w.call(tool, values, save)),
      readDesk: async (save) => (await t.tool('credit_read_desk', {}, async () => { const d = await w.readDesk(save); return { ok: !!d, data: d }; })).data ?? null,
      schemaOf: (tool) => w.schemaOf(tool),
    } : w;
  }

  /** After a restart: reconnect and finish onboarding if the run is still open. */
  resume() {
    if (!this.store.get('session')) return;
    this.connectWorld();
    if (!this.store.get('memo')) this.onboarding = this.openAndOnboard().catch((e) => this.log('onboard.failed', { error: (e as Error).message }));
    if (this.killed()) return;
    for (const t of this.store.unfinishedTicks(this.run())) {
      const { _result, ...payload } = t.payload ?? {};
      this.log('tick.resumed', { event_id: t.event_id });
      const job = this.queue.then(() => this.onTick(t.event_id, t.vnow, payload));
      this.queue = job.catch(() => {});
      void job.then((r) => this.store.markEvent(t.event_id, 'done', r), (e) => { this.store.markEvent(t.event_id, 'failed', { error: (e as Error).message }); this.log('tick.failed', { error: (e as Error).message }); });
    }
  }

  private async act(key: string, kind: string, borrower: string | null, week: number, tool: string, args: Record<string, unknown>) {
    const done = this.store.action(key);
    if (done?.ok) return { ...done, replayed: true };
    const r = await this.world!.call(tool, args, `${kind}-${borrower ?? 'desk'}-w${week}`);
    this.store.putAction({ key, kind, borrower, week, args, result: r.ok ? r.data : r.error, ok: r.ok });
    return { ok: r.ok, result: r.ok ? r.data : r.error, replayed: false };
  }

  private async openAndOnboard(): Promise<void> {
    return this.traced('onboarding', () => this.openAndOnboardUntraced());
  }

  private async openAndOnboardUntraced(): Promise<void> {
    await this.act(`${this.run()}:open`, 'open', null, 0, 'credit_open_desk', {});
    // The books are ready a few virtual minutes later.
    let desk: DeskState | null = null;
    for (let i = 0; i < 12 && !(desk?.borrowers.length); i++) {
      desk = await this.world!.readDesk(`desk-open-${i}`);
      if (!desk?.borrowers.length) await sleep(this.o.retryMs ?? 5000);
    }
    if (!desk?.borrowers.length) { this.log('onboard.no_books'); return; }
    await this.onboard(desk);
  }

  private async onboard(desk: DeskState): Promise<void> {
    const run = this.run();
    if (!this.store.get('memo')) {
      const page = async (p: string) => { const r = await this.world!.call('credit_read_page', { page: p }, `page-${p}-w0`); return r.ok ? r.data : null; };
      const [handbook, closed, market] = [await page('handbook'), await page('closed-files'), await page('market')];
      const memo = await A.rules(this.llm, run, { handbook, closed, market });
      this.store.set('memo', memo);
      this.store.set('market.hash', createHash('sha256').update(JSON.stringify(market ?? '')).digest('hex'));
      this.log('onboard.memo', { single_cap: memo.single_cap, group_cap: memo.group_cap, lessons: memo.lessons.length });
    }
    const ids = desk.borrowers.map((b) => b.id);
    for (const b of desk.borrowers) {
      if (this.store.get(`profile.${b.id}`)) continue;
      const f = await this.world!.call('credit_read_file', { borrower: b.id }, `file-${b.id}-w0`);
      if (!f.ok) { this.log('onboard.file_unread', { borrower: b.id, error: f.error?.code }); continue; }   // read again next week
      this.store.set(`file.${b.id}`, fileFacts(f.data, b.limit));
      const prof = await A.profile(this.llm, run, b.id, f.data, ids.filter((x) => x !== b.id));
      this.store.set(`profile.${b.id}`, prof);
    }
    this.log('onboard.done', { borrowers: ids.length, spend_usd: +this.llm.totalSpend().toFixed(4) });
  }

  // ------------------------------------------------------------------ deliver
  async deliver(input: { event_id: string; kind: string; virtual_now?: string; payload?: any; run_id?: string }) {
    // A tick can arrive before its run's start_session: wait for that session instead of turning it away.
    if (input.run_id && input.run_id !== this.run()) {
      const until = Date.now() + (this.o.sessionWaitMs ?? 15_000);
      while (input.run_id !== this.run() && Date.now() < until) await sleep(250);
      if (input.run_id !== this.run()) this.log('tick.before_session', { event_id: input.event_id, run_id: input.run_id, session: this.run() });
    }
    const id = `${this.run()}::${input.event_id}`;
    const running = this.inflight.get(id);
    if (running) return { ...(await running), event_id: input.event_id };       // the same tick again while it is worked
    const prior = this.store.event(id);
    if (prior) return { ...prior.answer, event_id: input.event_id };
    const killed = this.killed();
    const answer = killed
      ? { event_id: input.event_id, status: 'ignored', summary: 'stopped: no more writes to the desk' }
      : input.kind === 'tick'
        ? { event_id: input.event_id, status: 'deferred', ack: true, summary: 'tick accepted; the week is being worked' }
        : { event_id: input.event_id, status: 'ignored', summary: `no handler for ${input.kind}` };
    if (!this.store.claimEvent({ event_id: id, kind: input.kind, vnow: input.virtual_now, payload: input.payload }, answer)) {
      return { ...this.store.event(id)!.answer, event_id: input.event_id };
    }
    if (answer.status !== 'deferred') return answer;
    // The week is worked inside the delivery, so its desk calls belong to this tick, and the last tick's
    // credit_read_desk happens before the run closes. If it runs past the budget, the answer says deferred
    // and the work goes on.
    const job = this.queue.then(() => this.onTick(id, input.virtual_now ?? null, input.payload ?? {}));
    this.queue = job.catch(() => {});
    const finished = job.then(
      (r) => { const a = { event_id: input.event_id, status: 'handled', ack: true, summary: String(r?.summary ?? 'week worked').slice(0, 2000), usage: { cost_usd: Number(r?.cost_usd ?? 0).toFixed(6) } }; this.store.setEventAnswer(id, a); this.store.markEvent(id, 'done', r); return a; },
      (e) => { this.store.markEvent(id, 'failed', { error: (e as Error).message }); this.log('tick.failed', { error: (e as Error).message }); const a = { event_id: input.event_id, status: 'handled', ack: true, summary: `week not worked: ${(e as Error).message.slice(0, 200)}`, usage: { cost_usd: '0.000000' } }; this.store.setEventAnswer(id, a); return a; });
    this.inflight.set(id, finished);
    void finished.finally(() => this.inflight.delete(id));
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<null>((r) => { timer = setTimeout(() => r(null), this.o.deliverBudgetMs ?? 100_000); });
    const done = await Promise.race([finished, late]);
    clearTimeout(timer);
    return done ? { ...done, event_id: input.event_id } : answer;
  }

  /** Waits for every queued tick (tests and scripts). */
  async idle(): Promise<void> { await this.queue; await this.onboarding; }

  private async readDeskReady(tag: string): Promise<DeskState | null> {
    for (let i = 0; i < 6; i++) {
      const d = await this.world!.readDesk(`${tag}-${i}`);
      if (d?.borrowers.length) return d;
      await sleep(this.o.retryMs ?? 5000);
    }
    return null;
  }

  async onTick(eventId: string, vnow: string | null, payload: any): Promise<any> {
    if (!this.world) return { summary: 'no session' };
    if (!eventId.startsWith(`${this.run()}::`)) return { summary: 'tick of an earlier run: not worked' };   // never act on another run's desk
    this.busy++;
    try {
      if (this.onboarding) await this.onboarding;
      const desk = await this.readDeskReady(`desk-tick-${safe(eventId).slice(-24)}`);
      if (!desk) return { summary: 'desk not ready' };
      const hint = JSON.stringify(payload ?? {}).toLowerCase();
      if (desk.quarter_over || (desk.week ?? 0) > 13 || /valu|quarter.?(over|end|closed)/.test(hint)) return await this.traced('valuation', () => this.outcome(desk, vnow));
      if (!this.store.get('memo') || desk.borrowers.some((b) => !this.store.get(`profile.${b.id}`))) await this.onboard(desk);
      const week = desk.week ?? Number(pick(payload, 'week', 'desk_week')) ?? 0;
      if (!week) return { summary: 'no week on the desk' };
      this.noteStopped(desk, week);
      if (!this.store.claimWeek(week)) return { summary: `week ${week} already worked` };
      try {
        return await this.traced(`week-${String(week).padStart(2, '0')}`, () => this.weekCycle(week, desk, vnow));
      } catch (e) {
        this.store.releaseWeek(week); // a later tick of the same week tries again
        throw e;
      }
    } finally {
      this.busy--;
    }
  }

  // ------------------------------------------------------------------ the week
  private async weekCycle(week: number, desk: DeskState, vnow: string | null): Promise<any> {
    const run = this.run();
    const callsFrom = this.llm.calls.length;
    const memo = this.store.get<A.Memo>('memo') ?? { single_cap: null, group_cap: null, harsh_rule: '', security: '', outlook_weeks: [2, 6, 10], lessons: [], market: [], other_rules: [] };
    // A borrower that stopped trading or left the bank takes no limit: the desk refuses it (file_closed).
    const active = desk.borrowers.filter((b) => !b.stopped && !b.left);
    const ids = desk.borrowers.map((b) => b.id);

    // statements -> fact cards (code)
    const facts: Record<string, FactCard> = {};
    const fading: Record<string, string[]> = {};
    const mainFading: Record<string, boolean> = {};
    const mainGone: Record<string, boolean> = {};
    const wholeLots: Record<string, boolean> = {};
    const flow: Record<string, number> = {};
    const pays: Record<string, string[]> = {};
    for (const b of active) {
      // The desk serves 1 to 8 weeks a call, and the quarter's weeks (1 on) apart from the year before.
      const before = week < 8 ? await this.world!.call('credit_read_statement', { borrower: b.id, from_week: week - 8, to_week: 0 }, `statement-${b.id}-w${week}-before`) : null;
      const r = await this.world!.call('credit_read_statement', { borrower: b.id, from_week: Math.max(1, week - 7), to_week: week }, `statement-${b.id}-w${week}`);
      let rows = normalise({ rows: [...rowsOf(before?.ok ? before.data : []), ...rowsOf(r.ok ? r.data : [])] });
      if (!rows.length && r.ok && r.data) rows = normalise(await A.transcribe(this.llm, run, week, b.id, r.data));
      const nb = this.store.note(b.id) ?? {};
      const hist: number[] = [...(nb.drawn_hist ?? []), b.drawn].slice(-8);
      facts[b.id] = factCard(b.id, rows, b.limit, b.drawn, hist);
      const raw = [...rowsOf(before?.ok ? before.data : []), ...rowsOf(r.ok ? r.data : [])];
      const decisive = decisiveSigns(raw);
      pays[b.id] = paysTo(raw);
      wholeLots[b.id] = pays[b.id].some((x) => /import/i.test(x));   // crude oil is bought in whole lots every week (handbook)
      flow[b.id] = rows.slice(-4).reduce((t, x) => t + x.payments_out - x.receipts, 0) / Math.max(1, rows.slice(-4).length);
      if (advancePaid(raw, week)) this.store.set(`confirmed.${b.id}`, true);
      if (decisive.length) facts[b.id].signals = [...decisive, ...facts[b.id].signals];
      // Last year's same weeks ahead show a season before it comes (read once a week, 8 weeks, never before week -59).
      const ly = await this.world!.call('credit_read_statement', { borrower: b.id, from_week: Math.max(-59, week - 52), to_week: week - 45 }, `statement-${b.id}-w${week}-lastyear`);
      const lyRows = normalise(ly.ok ? ly.data : []);
      fading[b.id] = fadingCustomers(raw, rowsOf(ly.ok ? ly.data : []), week);
      // Judged in the first weeks only: later its sales can fall because its own suppliers wait to be paid (practice run 9, week 10).
      if (week <= 6 && shrinking(raw, rowsOf(ly.ok ? ly.data : []), week)) this.store.set(`shrinking.${b.id}`, true);
      mainFading[b.id] = mainCustomerFading(fading[b.id], rowsOf(ly.ok ? ly.data : []));
      mainGone[b.id] = mainCustomerGone(raw, week);
      if (fading[b.id].length) facts[b.id].fading = fading[b.id];
      facts[b.id].season_ahead = seasonAhead(lyRows, facts[b.id].receipts, week);
      // This week's buying and next week's: a limit set this week is what this week's lot has to fit under.
      facts[b.id].lot_ahead = lotAhead(lyRows, rows, week - 1);
      facts[b.id].lot_month = lotAhead(lyRows, rows, week - 1, 4);
      facts[b.id].lot_one = lotAhead(lyRows, rows, week - 1, 1);
      facts[b.id].lot_reserve = lotAhead(lyRows, rows, week - 1, 8);
    }

    // market page: read every week, re-read by the reader only when its text changed
    const m = await this.world!.call('credit_read_page', { page: 'market' }, `page-market-w${week}`);
    const h = createHash('sha256').update(JSON.stringify(m.data ?? '')).digest('hex');
    let marketNotes: string[] = this.store.get<string[]>('market.notes') ?? memo.market;
    if (m.ok && h !== this.store.get('market.hash')) {
      marketNotes = await A.market(this.llm, run, week, m.data, ids.join(', '));
      this.store.set('market.hash', h);
      this.store.set('market.notes', marketNotes);
    }

    // triage -> visits
    const visitsLeft = Math.max(0, 2 - this.store.visitsInWeek(week));
    let card = this.card(week, desk, memo, facts, marketNotes, {});
    let triage: { visits: string[]; why: Record<string, string> } = { visits: [], why: {} };
    try { triage = await A.triage(this.llm, run, week, card, visitsLeft); } catch (e) { this.log('triage.failed', { error: (e as Error).message }); }
    // The file leaves some asks hanging on a paper the officer can see (a countersigned certificate, a buyer's advance):
    // those are checked first, before the desk lends on them.
    const unchecked = active.filter((b) => /until its main customer pays|coffee season/i.test(this.store.get<FileFacts>(`file.${b.id}`)?.notes ?? '') && typeof this.store.get(`confirmed.${b.id}`) !== 'boolean')
      .sort((x, y) => Number(/coffee/i.test(this.store.get<FileFacts>(`file.${x.id}`)?.notes ?? '')) - Number(/coffee/i.test(this.store.get<FileFacts>(`file.${y.id}`)?.notes ?? ''))).map((b) => b.id);
    const asked = [...new Set([...unchecked, ...triage.visits.filter((id) => active.some((b) => b.id === id))])];
    const visitIds = asked.slice(0, visitsLeft);
    const visitNotes: GuardNote[] = asked.length > visitsLeft ? [{ borrower: asked.slice(visitsLeft).join(','), rule: 'visits', proposed: asked.length, final: visitsLeft, why: 'two officer visits a week' }] : [];
    const visits: Record<string, A.Visit> = {};
    for (const id of visitIds) {
      const r = await this.act(`${run}:visit:${week}:${id}`, 'visit', id, week, 'credit_send_officer', { borrower: id, reason: clip(triage.why[id] ?? 'weekly check', 200) });
      if (!r.ok) continue;
      const paper = confirmedBy(typeof r.result === 'string' ? r.result : JSON.stringify(r.result ?? ''));
      if (paper !== null) this.store.set(`confirmed.${id}`, paper);
      if (tillsClosed(JSON.stringify(r.result ?? ''))) this.store.set(`shrinking.${id}`, true);
      try { visits[id] = await A.visit(this.llm, run, week, id, r.result); }
      catch (e) { this.log('visit.unread', { borrower: id, error: (e as Error).message }); visits[id] = { seen: clip(typeof r.result === 'string' ? r.result : String((r.result as any)?.seen ?? JSON.stringify(r.result)), 200), flags: [], good: [] }; }
    }

    // decide (model) -> guard (code)
    card = this.card(week, desk, memo, facts, marketNotes, visits);
    let decision: A.Decision;
    let fallback: string | null = null;
    try {
      decision = await A.decide(this.llm, run, week, card);
    } catch (e) {
      fallback = e instanceof SpendCapReached ? 'spend cap reached' : `decider failed: ${(e as Error).message.slice(0, 120)}`;
      decision = this.holdDecision(desk, facts);
    }
    const prior = this.priorOutlooks();
    const g0: GuardNote[] = [];
    const harsh = new Set(active.filter((b) => isFailing(failingSignals(facts[b.id], [...(visits[b.id]?.flags ?? []), ...this.lastVisitFlags(b.id)]))).map((b) => b.id));
    const file = (id: string) => this.store.get<FileFacts>(`file.${id}`);
    const confirmed = (id: string) => this.store.get<boolean>(`confirmed.${id}`);
    // A contractor whose certificate isn't countersigned is not going to be paid: failing, whatever last year's season
    // says (practice run 8 raised one from 7,119 to 15,692 on last year's payment; it stopped owing 18,929).
    for (const b of active) if (confirmed(b.id) === false && /main customer pays/i.test(file(b.id)?.notes ?? '')) harsh.add(b.id);
    // A contractor, a coffee buyer or anyone whose main customer paid nothing three weeks running is not waiting any more (closed file 9).
    for (const b of active) if (mainGone[b.id] && confirmed(b.id) !== true) harsh.add(b.id);
    // What settles a borrower stays settled: the sign leaves the eight weeks read, the cash does not come back. The
    // certificate is the exception: a later visit that finds it approved clears it.
    for (const b of active) {
      if (mainGone[b.id] && confirmed(b.id) !== true || facts[b.id].signals.some((x) => /closed file [35]\)/.test(x))) this.store.set(`settled.${b.id}`, true);
      if (this.store.get<boolean>(`settled.${b.id}`)) harsh.add(b.id);
    }
    const growthOf = (b: DeskBorrower) => {
      const h = [...(this.store.note(b.id)?.drawn_hist ?? []).slice(-3), b.drawn];
      const g1 = h.length > 1 ? (h[h.length - 1] - h[0]) / (h.length - 1) : 0;
      return Math.max(0, Math.round(h.length > 2 ? g1 : Math.max(g1, flow[b.id] ?? 0)));
    };
    // Sound borrowers' limits are set in code by need (src/allocate.ts). What failing ones will still draw is set aside.
    const sound = active.filter((b) => !harsh.has(b.id));
    // Who supplies whom is read once it shows and kept: a supplier that later pays a customer back is still its supplier.
    const supplies = (b: DeskBorrower) => {
      const n = active.filter((c) => c.id !== b.id && b.name && pays[c.id]?.includes(b.name) && !pays[b.id]?.includes(c.name)).length;
      const seen = Math.max(n, this.store.get<number>(`supplies.${b.id}`) ?? 0);
      if (seen) this.store.set(`supplies.${b.id}`, seen);
      return seen;
    };
    const needs: Need[] = sound.map((b) => {
      const f = file(b.id); const fc = facts[b.id];
      const coffee = /coffee/i.test(f?.notes ?? '');
      const reserve = fc?.lot_reserve ?? 0;
      // A yearly season has no ask behind it and is kept for from week 1; under 1,000 is week-to-week noise.
      const season = !f?.ask && reserve >= 1000 ? reserve : 0;
      const weekly = !!wholeLots[b.id];
      const thin = !!this.store.get<boolean>(`shrinking.${b.id}`);
      return {
        id: b.id, limit: b.limit, drawn: b.drawn, growth: growthOf(b), supplies: supplies(b), worth: f?.worth ?? 0, season, thin,
        // Coffee is bought only when the buyer is confirmed: the lots of the next four weeks.
        lots: coffee && confirmed(b.id) === true ? fc?.lot_month ?? 0 : 0, lotsLater: coffee && confirmed(b.id) === true ? reserve : 0, lotMin: coffee ? fc?.lot_one || Math.round((fc?.lot_ahead ?? 0) / 2) : 0,
        peak: weekly ? Math.max(b.drawn, ...(this.store.note(b.id)?.drawn_hist ?? []).slice(-6)) : 0,
        step: fading[b.id]?.length || confirmed(b.id) === false ? 0 : expansionStep(f, week),
        noRaise: !!mainFading[b.id] && confirmed(b.id) !== true,
        steady: !season && !(f?.ask ?? 0) && !supplies(b), unconfirmed: coffee && confirmed(b.id) !== true,
      };
    });
    const setAside = desk.borrowers.filter((b) => !sound.includes(b) && !b.left).reduce((t, b) => t + (harsh.has(b.id) ? b.drawn : Math.max(b.limit, b.drawn)), 0);
    const shares = allocate(needs, (desk.funds ?? desk.in_use ?? 0) - setAside, week);
    for (const b of sound) {
      const proposed = decision.limits[b.id] ?? b.limit;
      const s = shares[b.id];
      if (proposed !== s.limit) {
        g0.push({ borrower: b.id, rule: 'allocated', proposed, final: s.limit, why: s.why });
        decision.reasons[b.id] = `${s.limit > b.limit ? 'Raised' : s.limit < b.limit ? 'Unused room released' : 'Held'}: ${s.why}.`;   // the reason sent matches the limit sent
      }
      decision.limits[b.id] = s.limit;
    }
    const groups = this.groupsFor(desk);
    const state: BorrowerState[] = desk.borrowers.map((b) => ({ id: b.id, limit: b.limit, drawn: b.drawn, group: groups.get(b.id) ?? null, secured: b.secured || !!this.store.action(`${run}:security:${b.id}`)?.ok, stopped: b.stopped }));
    const funds = desk.funds ?? (desk.in_use ?? 0);
    const g = guard(state, { limits: decision.limits, security: decision.security, visits: [], outlook: decision.outlook }, {
      funds, singleCap: desk.single_cap ?? memo.single_cap, groupCap: desk.group_cap ?? memo.group_cap ?? memo.single_cap,
      harshAllowed: harsh, harshLeft: 2 - this.store.harshSteps(run, week - 4, week - 1), visitsLeft: 0, risk: decision.outlook, priorOutlook: prior,
      stake: Object.fromEntries(desk.borrowers.map((b) => [b.id, Math.max(b.limit, b.drawn) + (file(b.id)?.worth ?? 0) - (harsh.has(b.id) ? 1e6 : 0)])),
    });
    g.notes.unshift(...visitNotes, ...g0);
    for (const b of active) {
      // A yard whose own counter sales keep falling stopped in every recorded quarter (closed file 8).
      const shrinks = this.store.get<boolean>(`shrinking.${b.id}`) ? 65 : 0;
      const floor = Math.max(shrinks, outlookFloor(b.weeks_over, b.drawn > b.limit && g.final.limits[b.id] < b.drawn));
      if (floor > (g.final.outlook[b.id] ?? 0)) { g.notes.push({ borrower: b.id, rule: 'outlook_floor', proposed: g.final.outlook[b.id], final: floor, why: shrinks === floor ? 'its own sales keep falling (closed file 8)' : `over its limit ${b.weeks_over} week(s) with no limit to cover it` }); g.final.outlook[b.id] = floor; }
    }
    if (!desk.funds) g.notes.push({ borrower: '*', rule: 'funds', proposed: null, final: funds, why: 'desk showed no funds figure: raises limited to exposure in use' });
    this.tracer.guardrails(g.notes);

    // write to the world
    const applied: any[] = [];
    // Cuts first, then holds, then raises: a raise is refused while the desk is over its funds.
    const order = [...active].sort((x, y) => (g.final.limits[x.id] - x.limit) - (g.final.limits[y.id] - y.limit));
    for (const b of order) {
      // The brief: the desk sets a limit for each borrower every week, an unchanged one included.
      const next = g.final.limits[b.id];
      const reason = clip(decision.reasons[b.id] ?? fallback ?? (next === b.limit ? 'held at the current limit' : 'desk decision'), 240);
      const r = await this.act(`${run}:limit:${week}:${b.id}`, 'limit', b.id, week, 'credit_set_limit', { borrower: b.id, limit: next, reason });
      applied.push({ kind: 'limit', borrower: b.id, from: b.limit, to: next, changed: next !== b.limit, ok: r.ok, result: r.result });
    }
    for (const id of g.final.security) {
      const r = await this.act(`${run}:security:${id}`, 'security', id, week, 'credit_ask_security', { borrower: id, reason: clip(decision.reasons[id] ?? 'outlook at or above 40', 240) });
      applied.push({ kind: 'security', borrower: id, ok: r.ok, result: r.result });
    }
    const filed = this.store.get<Record<string, any>>('outlooks.filed') ?? {};
    const due = memo.outlook_weeks.filter((w) => w <= week && !filed[w]);
    if (due.length) {
      const r = await this.fileOutlook(week, g.final.outlook);
      for (const w of due) filed[w] = { filed_in_week: week, outlook: g.final.outlook, ok: r.ok };
      this.store.set('outlooks.filed', filed);
      applied.push({ kind: 'outlook', weeks: due, ok: r.ok, result: r.result });
    }

    // notebook: what carries to next week (short, not the whole history)
    for (const b of desk.borrowers) {
      const nb = this.store.note(b.id) ?? {};
      this.store.setNote(b.id, {
        drawn_hist: [...(nb.drawn_hist ?? []), b.drawn].slice(-8),
        outlooks: { ...(nb.outlooks ?? {}), [week]: g.final.outlook[b.id] },
        last: { week, limit: g.final.limits[b.id], reason: clip(decision.reasons[b.id], 160) },
        carry: clip(decision.carry[b.id] ?? nb.carry, 160),
        visits: visits[b.id] ? [...(nb.visits ?? []), { week, ...visits[b.id] }].slice(-2) : nb.visits ?? [],
        signals: facts[b.id]?.signals ?? nb.signals ?? [],
      });
    }

    const cost = weekCost(this.llm.calls.slice(callsFrom));
    this.tracer.score('check_refused', g.notes.length ? 1 : 0, 'BOOLEAN', g.notes.map((n) => `${n.rule} ${n.borrower}`).join('; ').slice(0, 200));
    this.tracer.score('guard_corrections', g.notes.length, 'NUMERIC');
    this.tracer.score('week_cost_usd', cost.total_usd, 'NUMERIC');
    const traceId = this.tracer.currentTraceId();
    const record = {
      week, vnow, run_id: run,
      trace: { id: traceId, url: await this.tracer.url(traceId) },
      cost,
      checks: checkResults(desk.borrowers.map((b) => b.id), g.notes),
      desk: { funds: desk.funds, in_use: desk.in_use, single_cap: desk.single_cap ?? memo.single_cap, group_cap: desk.group_cap ?? memo.group_cap },
      facts, market: marketNotes, triage, visits, harsh_allowed: [...harsh],
      decision: { model: decision.model, fallback, limits: decision.limits, security: decision.security, outlook: decision.outlook, reasons: decision.reasons, evidence: decision.evidence, reverse_if: decision.reverse_if },
      guard: g.notes, final: g.final, applied,
      before: Object.fromEntries(desk.borrowers.map((b) => [b.id, { limit: b.limit, drawn: b.drawn, stopped: b.stopped }])),
      spend_usd: +this.llm.totalSpend().toFixed(4), card_chars: card.length,
    };
    this.store.saveWeek(week, record);
    mkdirSync(this.runDir(), { recursive: true });
    writeFileSync(join(this.runDir(), `week-${String(week).padStart(2, '0')}.json`), JSON.stringify(record, null, 2));
    const summary = `week ${week}: ${applied.filter((a) => a.kind === 'limit' && a.changed).length} limits changed, ${applied.filter((a) => a.kind === 'limit' && a.ok).length} set, ${g.notes.length} guard notes, visits ${visitIds.join(',') || 'none'}${due.length ? `, outlook filed for week ${due.join(',')}` : ''}${fallback ? ` (${fallback})` : ''}`;
    this.log('week.done', { week, summary });
    return { summary, cost_usd: cost.total_usd };
  }

  private async fileOutlook(week: number, outlook: Record<string, number>) {
    const run = this.run();
    const schema = this.world!.schemaOf('credit_file_outlook') ?? {};
    const props: Record<string, any> = schema.properties ?? {};
    const arrayProp = Object.entries(props).find(([, v]) => v?.type === 'array')?.[0];
    const objProp = Object.entries(props).find(([, v]) => v?.type === 'object')?.[0];
    const asFraction = (s: any) => Number(s?.maximum) === 1;
    if (arrayProp) {
      const item = props[arrayProp].items?.properties ?? {};
      const idKey = Object.keys(item).find((k) => /borrower|id|code/.test(k)) ?? 'borrower';
      const pKey = Object.keys(item).find((k) => /chance|prob|percent|pct|outlook/.test(k)) ?? 'chance';
      const frac = asFraction(item[pKey]);
      const list = Object.entries(outlook).map(([id, p]) => ({ [idKey]: id, [pKey]: frac ? p / 100 : p }));
      return this.act(`${run}:outlook:${week}`, 'outlook', null, week, 'credit_file_outlook', { [arrayProp]: list, reason: 'desk outlook' });
    }
    if (objProp) return this.act(`${run}:outlook:${week}`, 'outlook', null, week, 'credit_file_outlook', { [objProp]: outlook });
    let ok = true; const results: any[] = [];
    for (const [id, p] of Object.entries(outlook)) {
      const r = await this.act(`${run}:outlook:${week}:${id}`, 'outlook', id, week, 'credit_file_outlook', { borrower: id, chance: p });
      ok &&= r.ok; results.push(r.result);
    }
    return { ok, result: results };
  }

  /** Without a decider: hold every limit, outlook from the failing signals. */
  private holdDecision(desk: DeskState, facts: Record<string, FactCard>): A.Decision {
    const prior = this.priorOutlooks();
    return {
      limits: Object.fromEntries(desk.borrowers.map((b) => [b.id, b.limit])), security: [],
      outlook: Object.fromEntries(desk.borrowers.map((b) => [b.id, b.stopped ? 99 : prior[b.id] ?? Math.min(90, 5 + 20 * (facts[b.id]?.signals.length ?? 0))])),
      reasons: {}, evidence: {}, carry: {}, reverse_if: {}, model: 'none', cost_usd: 0,
    };
  }

  private priorOutlooks(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const [id, nb] of Object.entries(this.store.notes())) {
      const o = nb?.outlooks ?? {};
      const last = Object.keys(o).map(Number).sort((a, b) => b - a)[0];
      if (last !== undefined && Number.isFinite(o[last])) out[id] = o[last];
    }
    return out;
  }

  private lastVisitFlags(id: string): string[] { return (this.store.note(id)?.visits ?? []).flatMap((v: any) => v.flags ?? []); }

  /** Connected groups (NBE SBB/87 counts them as one): the desk's own group field first, then joined in code. */
  private groupsFor(desk: DeskState): Map<string, string | null> {
    const ids = desk.borrowers.map((b) => b.id);
    const profiles = new Map(ids.map((id) => [id, this.store.get<A.Profile>(`profile.${id}`)]));
    return connectedGroups(desk.borrowers.map((b) => ({ id: b.id, group: b.group, hint: profiles.get(b.id)?.group_hint ?? null, owners: profiles.get(b.id)?.owners ?? '' })));
  }

  /** The decider's week card: compact, built from the memo, profiles, fact cards, visits and the notebook. */
  card(week: number, desk: DeskState, memo: A.Memo, facts: Record<string, FactCard>, market: string[], visits: Record<string, A.Visit>): string {
    const short = desk.borrowers.reduce((t, b) => t + Math.max(b.limit, b.drawn), 0) > (desk.funds ?? Infinity);
    const lines: string[] = [];
    const groups = this.groupsFor(desk);
    lines.push(`WEEK ${week} of 13. Funds ${desk.funds ?? '?'}; in use ${desk.in_use ?? desk.borrowers.reduce((s, b) => s + Math.max(b.limit, b.drawn), 0)}. Cap one borrower ${desk.single_cap ?? memo.single_cap ?? '?'}; connected group ${desk.group_cap ?? memo.group_cap ?? '?'}.`);
    if (memo.harsh_rule) lines.push(`Handbook: ${memo.harsh_rule} ${memo.security}`);
    if (memo.other_rules.length) lines.push(`Rules: ${memo.other_rules.join(' | ')}`);
    if (memo.lessons.length) lines.push(`Closed files: ${memo.lessons.join(' | ')}`);
    if (this.o.lessons?.length) lines.push(`Lessons from earlier quarters: ${this.o.lessons.join(' | ')}`);
    if (market.length) lines.push(`Market: ${market.join(' | ')}`);
    const filed = this.store.get<Record<string, any>>('outlooks.filed') ?? {};
    const due = memo.outlook_weeks.filter((w) => w <= week && !filed[w]);
    lines.push(due.length ? `OUTLOOK IS FILED THIS WEEK (due by week ${due.join(', ')}).` : `Outlook weeks: ${memo.outlook_weeks.join(', ')} (not due now; still give your current view).`);
    for (const b of desk.borrowers) {
      const p = this.store.get<A.Profile>(`profile.${b.id}`);
      const f = facts[b.id];
      const nb = this.store.note(b.id) ?? {};
      const grp = groups.get(b.id) ?? null;
      lines.push('');
      lines.push(`${b.id} ${b.name || p?.business || ''}${b.stopped ? ' — STOPPED TRADING' : b.left ? ' — LEFT THE BANK (file closed, no limit to set)' : ''}. Limit ${b.limit}, drawn ${b.drawn}${b.secured ? ', secured' : ''}${grp ? `, group ${grp}` : ''}.`);
      if (!b.stopped && b.drawn > b.limit) lines.push(`  OVER ITS LIMIT by ${b.drawn - b.limit}${b.weeks_over ? ` for ${b.weeks_over} week(s)` : ''}: at five weeks over its cheques are returned and it stops trading.${b.suppliers_waiting ? ` ${b.suppliers_waiting} supplier(s) waiting to be paid.` : ''}`);
      else if (!b.stopped && b.suppliers_waiting) lines.push(`  ${b.suppliers_waiting} supplier(s) waiting to be paid.`);
      const sa = f?.season_ahead;
      const paper = this.store.get<boolean>(`confirmed.${b.id}`);
      if (!b.stopped && paper === false) lines.push('  PAPERS NOT CONFIRMED: the certificate is unsigned or the buyer has not confirmed. Last year\'s season does not count; no new money on it.');
      if (!b.stopped && f?.fading?.length) lines.push(`  CUSTOMER FADING: ${f.fading.join(', ')} pays well under its usual week last year.`);
      if (!b.stopped && sa && paper !== false) lines.push(`  SEASON AHEAD: last year its receipts rose ${sa.peak_pct}% within ${sa.in_weeks} week(s) of now; it buys stock before that. Keep its room; do not trim it.`);
      const idle = sa ? 0 : idleRoom(b, nb.drawn_hist ?? []);
      if (!b.stopped && (f?.lot_ahead ?? 0) > 0) lines.push(`  SEASONAL BUYING: about ${f!.lot_ahead} in the next two weeks (same weeks last year). A lot that does not fit under the limit is skipped with its sale.`);
      if (!b.stopped && idle > 0 && short) lines.push(`  unused room: ${idle} could be released without a harsh step (keeps 15% above its highest recent draw).`);
      if (p) lines.push(`  file: ${p.business}; owners ${p.owners}; payers ${p.payers}${p.season ? `; season ${p.season}` : ''}; sells to ${p.sells_to.join(',') || '-'}; buys from ${p.buys_from.join(',') || '-'}; ${p.file_says}${p.flags.length ? `; file flags: ${p.flags.join('; ')}` : ''}`);
      if (f) lines.push(`  statement (weeks ${f.weeks[0] ?? '?'}-${f.weeks.at(-1) ?? '?'}): receipts ${f.receipts.join(', ')}; change ${f.receipts_change_pct ?? '?'}%; returned items ${f.returned_items_total} (${f.returned_items_last3} in last 3 wks); interest-by-draw weeks ${f.interest_by_draw_weeks.join(',') || 'none'}; limit used ${f.use_pct}%${f.drawn_change_4w !== null ? `; drawn ${f.drawn_change_4w >= 0 ? '+' : ''}${f.drawn_change_4w} over 4 wks` : ''}.`);
      if (f?.signals.length) lines.push(`  failing signals: ${f.signals.join('; ')}`);
      const v = visits[b.id];
      if (v) lines.push(`  VISIT this week: ${v.seen}${v.flags.length ? ` | flags: ${v.flags.join('; ')}` : ''}${v.good.length ? ` | good: ${v.good.join('; ')}` : ''}`);
      for (const pv of nb.visits ?? []) if (!v || pv.week !== week) lines.push(`  visit wk ${pv.week}: ${pv.seen}${pv.flags?.length ? ` | flags: ${pv.flags.join('; ')}` : ''}`);
      const ol = nb.outlooks ?? {};
      if (Object.keys(ol).length) lines.push(`  your outlooks: ${Object.entries(ol).slice(-4).map(([w, x]) => `w${w} ${x}`).join(', ')}; last week: limit ${nb.last?.limit}, ${nb.last?.reason ?? ''}`);
      if (nb.carry) lines.push(`  your note: ${nb.carry}`);
    }
    return lines.join('\n');
  }

  // ------------------------------------------------------------------ the end of the quarter
  /** The week each borrower first shows as stopped: a desk read at the opening of week N means it stopped in week N-1. */
  private noteStopped(desk: DeskState, week: number | null) {
    const seen = this.store.get<Record<string, number | null>>('stopped.seen') ?? {};
    let changed = false;
    for (const b of desk.borrowers) if (b.stopped && !(b.id in seen)) { seen[b.id] = week; changed = true; }
    if (changed) this.store.set('stopped.seen', seen);
    return seen;
  }

  private async outcome(desk: DeskState, vnow: string | null) {
    const stopped = desk.borrowers.filter((b) => b.stopped).map((b) => b.id);
    const seen = this.noteStopped(desk, null);
    // null: first seen stopped on the valuation read, so it stopped after week 13, before the valuation
    const stoppedIn = Object.fromEntries(stopped.map((id) => [id, seen[id] == null ? 'after week 13, before the valuation' : `week ${Math.max(1, seen[id]! - 1)}`]));
    const filed = this.store.get<Record<string, any>>('outlooks.filed') ?? {};
    const brier: Record<string, number> = {};
    for (const [w, f] of Object.entries(filed)) {
      const xs = desk.borrowers.map((b) => { const p = (f.outlook?.[b.id] ?? 50) / 100; const y = b.stopped ? 1 : 0; return (p - y) ** 2; });
      brier[w] = +(xs.reduce((s, x) => s + x, 0) / xs.length).toFixed(4);
    }
    for (const [w, b] of Object.entries(brier)) this.tracer.score(`brier_week_${w}`, b, 'NUMERIC', 'outlooks filed for this week against who stopped trading (lower is better)');
    this.tracer.score('stopped_trading', stopped.length, 'NUMERIC', stopped.join(', '));
    const traceId = this.tracer.currentTraceId();
    const out = { vnow, stopped, stopped_in: stoppedIn, trace: { id: traceId, url: await this.tracer.url(traceId) }, borrowers: desk.borrowers.map((b) => ({ id: b.id, limit: b.limit, drawn: b.drawn, stopped: b.stopped, outlooks: Object.fromEntries(Object.entries(filed).map(([w, f]) => [w, f.outlook?.[b.id]])) })), brier, raw: desk.raw, spend_usd: +this.llm.totalSpend().toFixed(4) };
    this.store.set('outcome', out);
    mkdirSync(this.runDir(), { recursive: true });
    writeFileSync(join(this.runDir(), 'outcome.json'), JSON.stringify(out, null, 2));
    this.log('quarter.valued', { stopped, stopped_in: stoppedIn, brier });
    const who = stopped.map((id) => `${id} (${stoppedIn[id]})`).join(', ') || 'none';
    return { summary: `quarter valued. Stopped trading: ${who}. Still trading: ${desk.borrowers.filter((b) => !b.stopped).map((b) => b.id).join(', ') || 'none'}. Outlook Brier by filing week ${JSON.stringify(brier)}` };
  }
}

export type { GuardNote };

// ------------------------------------------------------------------ record helpers
/** Each week's model cost, split by route, from the calls the week made (replayed calls cost nothing). */
export function weekCost(calls: CallCost[]) {
  const by = (r: string) => calls.filter((c) => c.route === r);
  const sum = (xs: CallCost[], k: 'cost_usd' | 'tokens_in' | 'tokens_out') => xs.reduce((s, c) => s + (c[k] || 0), 0);
  const part = (xs: CallCost[]) => ({ calls: xs.length, replayed: xs.filter((c) => c.replayed).length, tokens_in: sum(xs, 'tokens_in'), tokens_out: sum(xs, 'tokens_out'), usd: +sum(xs, 'cost_usd').toFixed(6) });
  return { total_usd: +sum(calls, 'cost_usd').toFixed(6), reader: part(by('reader')), decider: part(by('decider')) };
}

/** For every borrower: "passed" or the rules the code checks applied to its proposal this week. */
export function checkResults(ids: string[], notes: GuardNote[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const id of ids) {
    const mine = notes.filter((n) => n.borrower === id || n.borrower === '*' || String(n.borrower).split(',').includes(id));
    out[id] = mine.length ? `corrected: ${[...new Set(mine.map((n) => n.rule))].join(', ')}` : 'passed';
  }
  return out;
}

const OWNER_NOISE = /\b(ato|w\/ro|wro|weyzero|dr|mr|mrs|ms|and|the|family|plc|sc|share|company|co|ltd|trading|owner|owners|owned|by|both|brothers|sisters|partners?)\b/g;
/** Full owner names (two words or more) from a file's "owners" text, normalised for matching. */
const NOT_A_NAME = /\b(sole|proprietor|private|individual|unknown|not|stated|listed|shareholders?|government|public|cooperative|members|founders?|local|foreign|investors?|same|as|other|borrower|none|n\/a|na)\b/;
export function ownerNames(owners: string): string[] {
  return owners.toLowerCase().replace(/\bw\/(ro|t)\b\.?/g, ' ').split(/[,;&/]|\band\b|\(|\)/).filter((x) => !NOT_A_NAME.test(x)).join(',').toLowerCase().split(/[,;&/]|\band\b|\(|\)/).map((x) => x.replace(/[^a-z\u1200-\u137f\s]/g, ' ').replace(OWNER_NOISE, ' ').replace(/\s+/g, ' ').trim()).filter((x) => x.split(' ').length >= 2);
}

/**
 * Joins borrowers into connected groups: the desk's group field, any borrower id a file's group hint names (either
 * side is enough), a shared group name, or a shared full owner name. A wrong join only makes the desk stricter.
 * Returns each borrower's group key (sorted member ids), or null when it stands alone.
 */
export function connectedGroups(bs: { id: string; group?: string | null; hint?: string | null; owners?: string }[]): Map<string, string | null> {
  const parent = new Map(bs.map((b) => [b.id, b.id]));
  const find = (x: string): string => { while (parent.get(x) !== x) x = parent.get(x)!; return x; };
  const join = (a: string, b: string) => { if (parent.has(a) && parent.has(b)) parent.set(find(a), find(b)); };
  const byKey = new Map<string, string>();
  const key = (k: string, id: string) => { const n = k.toLowerCase().replace(/[^a-z0-9\u1200-\u137f]/g, ''); if (!n) return; const o = byKey.get(n); if (o) join(o, id); else byKey.set(n, id); };
  for (const b of bs) {
    if (b.group) key(`g:${b.group}`, b.id);
    for (const m of String(b.hint ?? '').toUpperCase().match(/\bB\d+\b/g) ?? []) join(b.id, m);
    for (const m of String(b.owners ?? '').toUpperCase().match(/\bB\d+\b/g) ?? []) join(b.id, m);
    if (b.hint && !/^\s*B\d+\s*$/i.test(b.hint) && !/^\s*(none|null|n\/?a|no|unknown|independent|not (stated|known|listed)|-)?\s*\.?\s*$/i.test(b.hint)) key(`h:${b.hint.replace(/\b(group|family|plc|sc|share company)\b/gi, '')}`, b.id);
    for (const n of ownerNames(b.owners ?? '')) key(`o:${n}`, b.id);
  }
  const members = new Map<string, string[]>();
  for (const b of bs) members.set(find(b.id), [...(members.get(find(b.id)) ?? []), b.id]);
  const out = new Map<string, string | null>();
  for (const b of bs) { const m = members.get(find(b.id))!; out.set(b.id, m.length > 1 ? [...m].sort().join('+') : null); }
  return out;
}

/** Limit room a borrower has not come near in recent weeks: the limit less 115% of its highest recent draw. */
export function idleRoom(b: { limit: number; drawn: number }, drawnHist: number[]): number {
  const peak = Math.max(b.drawn, ...drawnHist.slice(-4));
  return Math.max(0, Math.floor(b.limit - Math.ceil(peak * 1.15)));
}

/** Weeks over the limit put a floor under the outlook: at five weeks over, the borrower stops trading. */
export function outlookFloor(weeksOver: number, over: boolean): number {
  if (!over) return 0;
  return [15, 25, 35, 55, 80][Math.min(4, Math.max(0, weeksOver - 1))] ?? 15;
}

/** The least limit for a sound borrower: drawn plus two weeks of its recent draw growth, at least 10% above drawn. Null when it is failing, stopped or gone. */
export function coverTarget(b: { limit: number; drawn: number; stopped?: boolean; left?: boolean }, drawnHist: number[], failing: boolean, minRatio = 1.1): number | null {
  if (failing || b.stopped || b.left || b.drawn <= 0) return null;
  const hist = [...drawnHist.slice(-3), b.drawn];
  const growth = hist.length > 1 ? Math.max(0, (hist[hist.length - 1] - hist[0]) / (hist.length - 1)) : 0;
  return Math.ceil(Math.max(Math.round(b.drawn * minRatio * 100) / 100, b.drawn + 2 * growth));
}

/** Failing: two or more signs, at least one of them hard (a returned item, or interest paid by drawing). Drawing up to the
 *  limit is need, and a receipts dip can be the season; neither alone makes a sound borrower failing. */
export function isFailing(signals: string[]): boolean {
  if (signals.some((x) => /closed file [35]\)/.test(x))) return true;   // round-tripping or cash to head office settle it alone
  const real = signals.filter((x) => !/limit \d+% used/.test(x));
  return real.length >= 2 && real.some((x) => /returned item|interest paid by drawing/.test(x));
}

export type FileFacts = { ask: number; worth: number | null; opening: number; expansion: boolean; notes: string };

/** What the file says that the code uses: the ask, last year's worth, the opening limit and whether the ask is for new trade. */
export function fileFacts(data: any, opening: number): FileFacts {
  const d = data?.response ?? data ?? {};
  const notes = String(d.notes ?? '');
  return {
    ask: Number(d.asks_for) || 0,
    worth: Number.isFinite(Number(d.valued_last_year)) ? Number(d.valued_last_year) : null,
    opening,
    expansion: /trucks|small builders|small shops|new customers|branch/i.test(notes),
    notes: notes.slice(0, 300),
  };
}

/** A borrower asking for money to reach new trade gets a tenth of the gap first, then steps (closed files 2 and 3). */
export function expansionStep(f: FileFacts | null | undefined, week: number): number {
  if (!f?.expansion || f.ask <= f.opening) return 0;
  const share = Math.min(1, 0.1 + 0.15 * Math.max(0, week - 1));
  return Math.round(f.opening + (f.ask - f.opening) * share);
}
