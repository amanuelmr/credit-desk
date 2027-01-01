// Statement arithmetic, in code: the model probe showed no reader model adds up a statement reliably
// (evals/model-probe/SUMMARY.md). A statement comes in as rows by week (any field spelling the desk
// uses) and leaves as a fact card: receipts by week, trend, returned items, weeks where interest was
// paid by drawing, use of the limit. Failing signals are counted here too; two or more distinct
// signals are what the guard asks for before it lets a harsh step through.

export type WeekRow = { week: number; receipts: number; draws: number; interest: number; repayments: number; returned: number; payments_out: number };
export type FactCard = {
  id: string;
  /** Last year, the next eight weeks: the highest weekly receipts against this year's recent average, and in how many weeks. */
  season_ahead?: { peak_pct: number; in_weeks: number } | null;
  /** Room the next two weeks' seasonal buying needs above normal spending, from the same weeks last year. */
  lot_ahead?: number;
  /** The same over the next eight weeks: room kept back from trims. */
  lot_reserve?: number;
  /** The same over the next four weeks. */
  lot_month?: number;
  /** One week's lot: the least room that buys anything. */
  lot_one?: number;
  /** Customers paying well under their usual week last year. */
  fading?: string[];
  weeks: number[];
  receipts: number[];
  receipts_early_avg: number | null;   // first half of the weeks seen
  receipts_recent_avg: number | null;  // last 3 weeks
  receipts_change_pct: number | null;  // recent vs early
  returned_items_total: number;
  returned_items_last3: number;
  interest_by_draw_weeks: number[];
  drawn: number;
  limit: number;
  use_pct: number;
  drawn_change_4w: number | null;
  signals: string[];                   // failing signals from the statement
};

const num = (v: unknown): number => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
  if (typeof v === 'string') { const n = Number(v.replace(/[, ]/g, '')); return Number.isFinite(n) ? n : 0; }
  return 0;
};
const pick = (o: any, names: string[]): unknown => {
  for (const n of names) if (o && o[n] !== undefined && o[n] !== null) return o[n];
  return undefined;
};

/** Finds the weekly rows in a statement answer, whatever it calls them. */
export function rowsOf(statement: any): any[] {
  if (Array.isArray(statement)) return statement;
  for (const k of ['weeks', 'rows', 'statement', 'lines', 'entries', 'history', 'items', 'data']) {
    const v = statement?.[k];
    if (Array.isArray(v)) return v;
    if (v && typeof v === 'object' && !Array.isArray(v)) { const inner = rowsOf(v); if (inner.length) return inner; }
  }
  return [];
}

/**
 * The desk writes a statement line as "week|in|counterparty|amount" or "week|out|what|amount".
 * Money in is a receipt unless the label says it is a draw on our limit or a returned item; money out is
 * interest, a repayment, a returned item, or an ordinary payment.
 */
export function pipeRow(line: string): Record<string, number | string> | null {
  const parts = line.split('|').map((x) => x.trim());
  if (parts.length < 4) return null;
  const week = Number(parts[0]); const dir = parts[1].toLowerCase(); const label = parts.slice(2, -1).join('|'); const amt = num(parts[parts.length - 1]);
  if (!Number.isFinite(week)) return null;
  const l = label.toLowerCase();
  const row: Record<string, number | string> = { week, label };
  if (/return|bounce|dishono|unpaid cheque|reversed/.test(l)) { row.returned = 1; if (dir === 'in' && amt > 0) row.receipts = -amt; }
  else if (dir === 'in') { if (/\bdraw|drawdown|our limit|overdraft|loan from|advance from (the )?bank|debre selam/.test(l)) row.draws = amt; else row.receipts = amt; }
  else if (/interest/.test(l)) row.interest = amt;
  else if (/repay|principal/.test(l)) row.repayments = amt;
  else row.payments = amt;
  return row;
}

/** One row per week: sums several rows of the same week, and reads the common spellings. */
export function normalise(statement: any): WeekRow[] {
  const byWeek = new Map<number, WeekRow>();
  for (const raw of rowsOf(statement)) {
    const r = typeof raw === 'string' ? pipeRow(raw) : raw;
    if (!r) continue;
    const wv = pick(r, ['week', 'wk', 'week_no', 'week_number', 'period']);
    if (wv === undefined || wv === '' || !Number.isFinite(Number(wv))) continue;
    const week = num(wv);
    const w = byWeek.get(week) ?? { week, receipts: 0, draws: 0, interest: 0, repayments: 0, returned: 0, payments_out: 0 };
    w.receipts += num(pick(r, ['receipts', 'sales_receipts', 'customer_receipts', 'credits', 'deposits', 'inflows', 'money_in', 'paid_in']));
    w.draws += num(pick(r, ['draws', 'drawn_this_week', 'drawdowns', 'new_draws', 'draw']));
    w.interest += num(pick(r, ['interest', 'interest_paid', 'interest_charged']));
    w.repayments += num(pick(r, ['repayments', 'repaid', 'principal_repaid']));
    w.payments_out += num(pick(r, ['payments', 'payments_out', 'debits', 'outflows', 'money_out', 'paid_out']));
    const ret = pick(r, ['returned_items', 'returned_cheques', 'bounced', 'returned', 'returns', 'cheques_returned']);
    w.returned += Array.isArray(ret) ? ret.length : num(ret);
    byWeek.set(week, w);
  }
  return [...byWeek.values()].sort((a, b) => a.week - b.week);
}

const avg = (xs: number[]) => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : null);

export function factCard(id: string, rows: WeekRow[], limit: number, drawn: number, drawnHistory: number[] = []): FactCard {
  const receipts = rows.map((r) => r.receipts);
  const half = Math.max(1, Math.floor(receipts.length / 2));
  const early = receipts.length >= 4 ? avg(receipts.slice(0, half)) : null;
  const recent = receipts.length >= 3 ? avg(receipts.slice(-3)) : avg(receipts);
  const change = early && recent !== null ? Math.round(((recent - early) / early) * 100) : null;
  // A week where interest was charged and the borrower drew at least that much again: the loan is
  // paying its own interest (the evergreening sign in Caballero, Hoshi and Kashyap 2008).
  const interestByDraw = rows.filter((r) => r.interest > 0 && r.draws >= r.interest).map((r) => r.week);
  const last3 = rows.slice(-3);
  const returnedLast3 = last3.reduce((s, r) => s + r.returned, 0);
  const use = limit > 0 ? Math.round((drawn / limit) * 100) : drawn > 0 ? 999 : 0;
  const dh = drawnHistory.length >= 5 ? drawnHistory[drawnHistory.length - 1] - drawnHistory[drawnHistory.length - 5] : null;

  const signals: string[] = [];
  if (change !== null && change <= -40) signals.push(`receipts down ${-change}%`);
  if (returnedLast3 > 0) signals.push(`${returnedLast3} returned item(s) in the last 3 weeks`);
  if (interestByDraw.filter((w) => last3.some((r) => r.week === w)).length >= 2) signals.push('interest paid by drawing in 2 of the last 3 weeks');
  if (use >= 98 && (dh ?? 0) > 0) signals.push(`limit ${use}% used and drawn still rising`);

  return {
    id, weeks: rows.map((r) => r.week), receipts,
    receipts_early_avg: early === null ? null : Math.round(early), receipts_recent_avg: recent === null ? null : Math.round(recent), receipts_change_pct: change,
    returned_items_total: rows.reduce((s, r) => s + r.returned, 0), returned_items_last3: returnedLast3,
    interest_by_draw_weeks: interestByDraw, drawn, limit, use_pct: use, drawn_change_4w: dh, signals,
  };
}

/** Two or more distinct failing signals, from the statement and the reader's notes (visit, file, market). */
export function failingSignals(card: FactCard | null, readerFlags: string[] = []): string[] {
  return [...new Set([...(card?.signals ?? []), ...readerFlags.map((f) => `note: ${f}`)])];
}

/**
 * Last year's receipts for the weeks ahead against this year's recent receipts: a trade whose money comes in a season
 * (coffee at harvest, school supplies at term) shows it a year before. null when last year was flat (under +40%).
 */
export function seasonAhead(lastYearAhead: WeekRow[], recent: number[], weekNow: number): { peak_pct: number; in_weeks: number } | null {
  const base = recent.length ? recent.slice(-4).reduce((a, b) => a + b, 0) / Math.min(4, recent.length) : 0;
  if (!base || !lastYearAhead.length) return null;
  const top = lastYearAhead.reduce((m, r) => (r.receipts > m.receipts ? r : m), lastYearAhead[0]);
  const pct = Math.round((top.receipts / base - 1) * 100);
  return pct >= 40 ? { peak_pct: pct, in_weeks: top.week + 52 - weekNow } : null;
}

/**
 * Seasonal buying in the next two weeks, from the same weeks last year: the most spent in one of those weeks above the
 * borrower's normal weekly spending now, with 10% for prices. Coffee and oil come in whole lots, and a lot that does
 * not fit under the limit is skipped with its sale (handbook); B09's coffee lots in practice run 5 were all skipped.
 */
export function lotAhead(lastYear: WeekRow[], recent: WeekRow[], weekNow: number, horizon = 2): number {
  const next = lastYear.filter((r) => r.week >= weekNow - 51 && r.week <= weekNow - 52 + horizon).sort((a, b) => a.week - b.week);
  if (!next.length) return 0;
  const tail = recent.slice(-4);
  const baseOut = tail.length ? tail.reduce((a, r) => a + r.payments_out, 0) / tail.length : 0;
  const baseIn = tail.length ? tail.reduce((a, r) => a + r.receipts, 0) / tail.length : 0;
  // A season's buying builds up over weeks before its money comes in (school supplies drew 2179, 3550, 4924 in run 4;
  // coffee buys a lot a week for six weeks): the room it needs is the peak of the running extra spending net of
  // extra receipts, not one week's lot.
  let run = 0; let peak = 0;
  for (const r of next) { run = Math.max(0, run + (r.payments_out - baseOut) - Math.max(0, r.receipts - baseIn)); peak = Math.max(peak, run); }
  const lot = Math.ceil(peak * 1.1);
  return lot >= 250 ? lot : 0;   // below that it is week-to-week noise, not a season
}

/**
 * Signs in the raw statement rows that settle a borrower on their own:
 * - the same sums going in and out with one company, week after week (closed file 5: matching sums in and out, stopped);
 * - cash sent to head office (closed file 3: cash withdrawn at head office after new money, stopped).
 */
export function decisiveSigns(raw: unknown[]): string[] {
  const rows = raw.filter((r): r is string => typeof r === 'string').map((r) => r.split('|').map((x) => x.trim()))
    .filter((p) => p.length >= 4).map((p) => ({ week: Number(p[0]), dir: p[1].toLowerCase(), who: p.slice(2, -1).join('|'), amt: Number(p[p.length - 1]) }));
  const signs: string[] = [];
  const pairs = new Map<string, Set<number>>();
  for (const a of rows) {
    if (a.dir !== 'in' || !(a.amt > 0)) continue;
    const back = rows.find((b) => b.dir === 'out' && b.week === a.week && b.who === a.who && Math.abs(b.amt - a.amt) <= 0.1 * Math.max(a.amt, b.amt));
    if (back) pairs.set(a.who, (pairs.get(a.who) ?? new Set()).add(a.week));
  }
  for (const [who, weeks] of pairs) if (weeks.size >= 3) signs.push(`same sums in and out with ${who} in ${weeks.size} weeks (closed file 5)`);
  const cash = rows.filter((r) => r.dir === 'out' && /head office|cash withdraw/i.test(r.who));
  if (cash.length) signs.push(`cash sent to head office in week ${cash.map((r) => r.week).join(', ')} (closed file 3)`);
  return signs;
}

type RawRow = { week: number; dir: string; who: string; amt: number };
const rawRows = (raw: unknown[]): RawRow[] => raw.filter((r): r is string => typeof r === 'string').map((r) => r.split('|').map((x) => x.trim()))
  .filter((p) => p.length >= 4).map((p) => ({ week: Number(p[0]), dir: p[1].toLowerCase(), who: p.slice(2, -1).join('|'), amt: Number(p[p.length - 1]) }));

/** Customers paying under 60% of what they paid in a usual week last year (the median, so one big settlement doesn't count). */
export function fadingCustomers(recent: unknown[], lastYear: unknown[], week: number): string[] {
  const now = rawRows(recent).filter((r) => r.dir === 'in' && r.week >= week - 4 && r.week < week);
  const past = rawRows(lastYear).filter((r) => r.dir === 'in' && r.amt > 0);
  const out: string[] = [];
  for (const who of new Set(past.map((r) => r.who))) {
    const paid = past.filter((r) => r.who === who).map((r) => r.amt).sort((a, b) => a - b);
    if (paid.length < 6) continue;   // pays now and then: nothing to compare week by week
    const usual = paid[Math.floor(paid.length / 2)];
    const avgNow = now.filter((r) => r.who === who).reduce((t, r) => t + r.amt, 0) / 4;
    if (avgNow < 0.6 * usual) out.push(who);
  }
  return out;
}

/** One of those customers was the main one: at least half of a usual week's receipts last year. */
export function mainCustomerFading(fading: string[], lastYear: unknown[]): boolean {
  const past = rawRows(lastYear).filter((r) => r.dir === 'in' && r.amt > 0);
  const usual = new Map([...new Set(past.map((r) => r.who))].map((who) => { const v = past.filter((r) => r.who === who).map((r) => r.amt).sort((a, b) => a - b); return [who, v.length < 6 ? 0 : v[Math.floor(v.length / 2)]] as const; }));
  const total = [...usual.values()].reduce((a, b) => a + b, 0);
  return total > 0 && fading.some((who) => (usual.get(who) ?? 0) >= total / 2);
}

/** The customer behind the largest share of its weekly receipts paid nothing in the last three closed weeks. */
export function mainCustomerGone(recent: unknown[], week: number): boolean {
  const rows = rawRows(recent).filter((r) => r.dir === 'in' && r.amt > 0 && r.week < week);
  const before = rows.filter((r) => r.week <= 0);
  const total = before.reduce((t, r) => t + r.amt, 0);
  const closed = new Set(rows.filter((r) => r.week >= week - 3).map((r) => r.week));
  if (!total || closed.size < 3) return false;   // weeks not read are not weeks without a payment
  return [...new Set(before.map((r) => r.who))].some((who) => {
    const v = before.filter((r) => r.who === who);
    // A weekly payer, with at least 30% of receipts: agencies and export buyers pay now and then.
    return v.length >= 0.75 * new Set(before.map((r) => r.week)).size && v.reduce((t, r) => t + r.amt, 0) >= 0.3 * total
      && !rows.some((r) => r.who === who && r.week >= week - 3);
  });
}

/** Its own trade is shrinking: counter sales more than a fifth under a usual week last year, or the officer saw tills closed. */
export function shrinking(recent: unknown[], lastYear: unknown[], week: number): boolean {
  const own = (xs: unknown[]) => rawRows(xs).filter((r) => r.dir === 'in' && /counter|till/i.test(r.who));
  const past = own(lastYear).map((r) => r.amt).sort((a, b) => a - b);
  const now = own(recent).filter((r) => r.week >= week - 4 && r.week < week);
  if (past.length < 6 || now.length < 3) return false;
  return now.reduce((t, r) => t + r.amt, 0) / now.length < 0.8 * past[Math.floor(past.length / 2)];
}
export const tillsClosed = (seen: string): boolean => /tills? (are|is) closed/i.test(seen);

/** An officer's note that settles the trade behind an ask: true when papers are approved or an advance is paid, false when still unsigned or unconfirmed. */
export function confirmedBy(seen: string): boolean | null {
  if (/isn.t countersigned|not countersigned|waiting for the buyer to confirm/i.test(seen)) return false;
  if (/approved certificates|bank slip|advance/i.test(seen)) return true;
  return null;
}

/** An advance from an export buyer: a customer paying a round sum in the weeks before the season and nothing else around it. */
export function advancePaid(recent: unknown[], week: number): boolean {
  const rows = rawRows(recent).filter((r) => r.dir === 'in' && r.amt > 0 && r.week < week);
  return [...new Set(rows.map((r) => r.who))].some((who) => { const v = rows.filter((r) => r.who === who); return v.length === 1 && /import|buyer|export/i.test(who); });
}

/** Names this borrower pays: used to find which borrowers supply others. */
export const paysTo = (raw: unknown[]): string[] => [...new Set(rawRows(raw).filter((r) => r.dir === 'out' && r.amt > 0).map((r) => r.who))];
