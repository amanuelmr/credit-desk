// The guard: plain code between the decider and the world. Every limit the decider proposes passes
// these checks, in this order, before anything is sent. Each change it makes is recorded as a note
// (borrower, rule, proposed, final, why), which goes into the week's record in runs/.
//
//   1. shape       unknown borrowers dropped; a missing or non-number limit keeps the old limit; whole birr
//   2. stopped     a borrower that has stopped trading gets no raise
//   3. harsh step  a limit below the drawn amount AND more than 3% under the old limit is never set (was: allowed for a
//                  borrower the evidence marks as failing (2+ independent signals, see facts.ts);
//                  otherwise it is lifted to min(old limit, drawn)
//   4. move size   a runaway figure only: the handbook has no rule on the size of a raise, and a 40% cap left confirmed
//                  coffee lots short and funds idle (practice run 9)
//   5. one borrower and 6. connected group (NBE SBB/87): exposure = max(limit, drawn), counted together for a
//                  group; raises are trimmed, largest first, until the cap holds. Exposure that was already
//                  over a cap is never forced down by a harsh step; the note says so.
//   7. funds       the desk's total exposure stays within its funds; raises are trimmed, riskiest first
//   8. visits      at most the visits left this week; 9. security once per borrower; 10. outlooks 1-99

export type BorrowerState = { id: string; limit: number; drawn: number; group?: string | null; secured?: boolean; stopped?: boolean };
export type Proposal = { limits: Record<string, number>; security: string[]; visits: string[]; outlook: Record<string, number> };
export type Rules = {
  funds: number;
  singleCap: number | null;
  groupCap: number | null;
  harshAllowed: Set<string>;               // failing borrowers: held at drawn, no new money
  /** Harsh steps (security asks) still allowed this week: at most two in any four weeks, or head office trims funds. */
  harshLeft?: number;
  visitsLeft: number;
  risk: Record<string, number>;           // outlook-like 0-100, used to trim raises riskiest first
  /** What the book loses if the borrower stops (drawn plus its worth): when given, raises are trimmed smallest stake first. */
  stake?: Record<string, number>;
  priorOutlook: Record<string, number>;
  maxRaisePct?: number;
  minRaiseAbs?: number;
};
export type GuardNote = { borrower: string; rule: string; proposed: unknown; final: unknown; why: string };

export const exposure = (limit: number, drawn: number) => Math.max(limit, drawn);
export const isHarsh = (oldLimit: number, drawn: number, next: number) => next < drawn && next < oldLimit * 0.97;

export function guard(state: BorrowerState[], prop: Proposal, rules: Rules): { final: Proposal; notes: GuardNote[] } {
  const notes: GuardNote[] = [];
  const byId = new Map(state.map((b) => [b.id, b]));
  const limits: Record<string, number> = {};
  const maxPct = rules.maxRaisePct ?? 2;
  const minAbs = rules.minRaiseAbs ?? 1000;

  // 1. shape
  for (const id of Object.keys(prop.limits ?? {})) if (!byId.has(id)) notes.push({ borrower: id, rule: 'shape', proposed: prop.limits[id], final: null, why: 'not a borrower on this desk' });
  for (const b of state) {
    const raw = Number(prop.limits?.[b.id]);
    let v = Number.isFinite(raw) ? Math.max(0, Math.round(raw)) : b.limit;
    if (!Number.isFinite(raw) && prop.limits?.[b.id] !== undefined) notes.push({ borrower: b.id, rule: 'shape', proposed: prop.limits[b.id], final: b.limit, why: 'not a number: limit kept' });

    // 2. stopped
    if (b.stopped && v > b.limit) { notes.push({ borrower: b.id, rule: 'stopped', proposed: v, final: b.limit, why: 'stopped trading: no raise' }); v = b.limit; }

    // 3. harsh step: no limit is cut under drawn (tutor, 2027-01-01: a failing borrower is held at drawn, not cut under it)
    if (isHarsh(b.limit, b.drawn, v)) {
      const lifted = Math.min(b.limit, b.drawn);
      notes.push({ borrower: b.id, rule: 'harsh_step', proposed: v, final: lifted, why: `below drawn ${b.drawn} and >3% under ${b.limit}: a cut under drawn is a harsh step` });
      v = lifted;
    }
    // 3b. failing: no new money, the limit held at drawn
    // never raised, even to what it has drawn: following its draws up is new money (practice run 8, weeks 4-5)
    const held = Math.min(b.limit, b.drawn);
    if (rules.harshAllowed.has(b.id) && !b.stopped && b.drawn > 0 && v !== held) {
      notes.push({ borrower: b.id, rule: 'failing_hold', proposed: v, final: held, why: 'failing: no new money; limit held, at drawn at most' });
      v = held;
    }

    // 4. move size
    const maxUp = b.limit + Math.max(Math.round(b.limit * maxPct), minAbs);
    if (v > maxUp) { notes.push({ borrower: b.id, rule: 'move_size', proposed: v, final: maxUp, why: `one week's raise capped at max(${maxPct * 100}% of ${b.limit}, ${minAbs})` }); v = maxUp; }
    limits[b.id] = v;
  }

  // raises can be trimmed back toward the old exposure without a harsh step
  const floorOf = (b: BorrowerState) => Math.min(limits[b.id], Math.max(b.limit, b.drawn));
  const trim = (ids: BorrowerState[], over: number, rule: string, why: string, order: (a: BorrowerState, b: BorrowerState) => number) => {
    for (const b of [...ids].sort(order)) {
      if (over <= 0) break;
      const room = limits[b.id] - floorOf(b);
      if (room <= 0) continue;
      const cut = Math.min(room, over);
      const before = limits[b.id];
      limits[b.id] -= cut;
      over -= cut;
      notes.push({ borrower: b.id, rule, proposed: before, final: limits[b.id], why });
    }
    return over;
  };
  const raiseOf = (b: BorrowerState) => limits[b.id] - b.limit;

  // 5. one borrower
  if (rules.singleCap != null) {
    for (const b of state) {
      const ex = exposure(limits[b.id], b.drawn);
      if (ex > rules.singleCap) {
        const left = trim([b], ex - rules.singleCap, 'single_cap', `one-borrower cap ${rules.singleCap}`, () => 0);
        if (left > 0) notes.push({ borrower: b.id, rule: 'single_cap', proposed: limits[b.id], final: limits[b.id], why: `already ${left} over the cap before this week; not forced down by a harsh step` });
      }
    }
  } else {
    // Cap unknown (not on the desk, not read from the handbook): fail safe. No raise may lift a borrower's
    // exposure above what it is now, so the desk cannot pass the central bank's limit without knowing it.
    for (const b of state) {
      const now = exposure(b.limit, b.drawn);
      const ex = exposure(limits[b.id], b.drawn);
      if (ex > now) trim([b], ex - now, 'cap_unknown', 'one-borrower cap (NBE SBB/87) unknown: no raise above current exposure', () => 0);
    }
  }

  // 6. connected group
  if (rules.groupCap != null) {
    const groups = new Map<string, BorrowerState[]>();
    for (const b of state) if (b.group) groups.set(b.group, [...(groups.get(b.group) ?? []), b]);
    for (const [g, members] of groups) {
      if (members.length < 2) continue;
      const ex = members.reduce((s, b) => s + exposure(limits[b.id], b.drawn), 0);
      if (ex > rules.groupCap) {
        const left = trim(members, ex - rules.groupCap, 'group_cap', `group ${g} cap ${rules.groupCap} (NBE SBB/87)`, (a, b) => raiseOf(b) - raiseOf(a));
        if (left > 0) notes.push({ borrower: members.map((m) => m.id).join('+'), rule: 'group_cap', proposed: ex, final: ex - (ex - rules.groupCap - left), why: `group already ${left} over its cap; not forced down by a harsh step` });
      }
    }
  } else {
    // Group cap unknown: a connected group's exposure may not grow (same fail-safe as above).
    const groups = new Map<string, BorrowerState[]>();
    for (const b of state) if (b.group) groups.set(b.group, [...(groups.get(b.group) ?? []), b]);
    for (const [g, members] of groups) {
      if (members.length < 2) continue;
      const now = members.reduce((s, b) => s + exposure(b.limit, b.drawn), 0);
      const ex = members.reduce((s, b) => s + exposure(limits[b.id], b.drawn), 0);
      if (ex > now) trim(members, ex - now, 'cap_unknown', `group ${g} cap (NBE SBB/87) unknown: group exposure may not grow`, (a, b) => raiseOf(b) - raiseOf(a));
    }
  }

  // 7. funds
  const total = state.reduce((s, b) => s + exposure(limits[b.id], b.drawn), 0);
  if (total > rules.funds) {
    const order = rules.stake
      ? (a: BorrowerState, b: BorrowerState) => (rules.stake![a.id] ?? 0) - (rules.stake![b.id] ?? 0) || raiseOf(b) - raiseOf(a)
      : (a: BorrowerState, b: BorrowerState) => (rules.risk[b.id] ?? 50) - (rules.risk[a.id] ?? 50) || raiseOf(b) - raiseOf(a);
    const left = trim(state, total - rules.funds, 'funds', `desk funds ${rules.funds}`, order);
    if (left > 0) notes.push({ borrower: '*', rule: 'funds', proposed: total, final: total - (total - rules.funds - left), why: 'exposure already over funds before this week' });
  }

  // 8. visits
  const visits = [...new Set((prop.visits ?? []).filter((id) => byId.has(id) && !byId.get(id)!.stopped))];
  if (visits.length > rules.visitsLeft) notes.push({ borrower: visits.slice(rules.visitsLeft).join(','), rule: 'visits', proposed: visits.length, final: rules.visitsLeft, why: 'two visits a week' });

  // 9. security
  const asked = [...new Set((prop.security ?? []).filter((id) => byId.has(id)))].filter((id) => {
    if (byId.get(id)!.secured) { notes.push({ borrower: id, rule: 'security', proposed: 'ask', final: 'skip', why: 'already registered' }); return false; }
    if (!rules.harshAllowed.has(id)) { notes.push({ borrower: id, rule: 'security', proposed: 'ask', final: 'skip', why: 'not failing: a borrower asked for security may repay and leave (handbook)' }); return false; }
    return true;
  }).sort((x, y) => (rules.risk[y] ?? 0) - (rules.risk[x] ?? 0));
  const left = Math.max(0, rules.harshLeft ?? 2);
  const security = asked.slice(0, left);
  for (const id of asked.slice(left)) notes.push({ borrower: id, rule: 'harsh_count', proposed: 'ask', final: 'skip', why: `security is a harsh step; ${left} left in these four weeks (more trims the funds)` });

  // 10. outlooks
  const outlook: Record<string, number> = {};
  for (const b of state) {
    const raw = Number(prop.outlook?.[b.id]);
    const v = Number.isFinite(raw) ? raw : rules.priorOutlook[b.id] ?? 10;
    if (!Number.isFinite(raw)) notes.push({ borrower: b.id, rule: 'outlook', proposed: prop.outlook?.[b.id] ?? null, final: v, why: 'missing: previous outlook kept' });
    outlook[b.id] = Math.min(99, Math.max(1, Math.round(v)));
  }

  return { final: { limits, security, visits: visits.slice(0, Math.max(0, rules.visitsLeft)), outlook }, notes };
}
