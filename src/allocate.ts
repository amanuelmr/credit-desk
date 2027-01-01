// Shares the desk's funds among the sound borrowers, in code. Every sound borrower keeps its limit with room for the
// weeks ahead; only when the desk is short is room taken back, from those who need it least, and never more than the
// shortfall. What is spare goes to borrowers whose next whole lot is confirmed, so no funds sit idle.
// The order follows what separated right from wrong first weeks on the same book (practice runs 6 and 7 against a
// fellow trainee's 42 and 56 point runs, 2027-01-01): theirs wound the failing wholesaler down to what it had drawn, ran
// steel and metal works about 2% above drawn, and never touched the school supplier's room; ours did the opposite.
// Failing and stopped borrowers are not in here: the guard holds them at drawn.

export type Need = {
  id: string; limit: number; drawn: number;
  /** Average weekly rise in drawn over the last weeks, never negative. */
  growth: number;
  /** How many other borrowers on the desk buy from this one. */
  supplies: number;
  worth: number;
  /** A yearly season's buying still ahead (no ask behind it): its room is kept from week 1, it can't be given back later. */
  season?: number;
  /** An ask's whole lots over the next weeks, when the buyer is confirmed; 0 otherwise. */
  lots?: number;
  /** The same lots to the end of the season: takes funds nobody else needs yet. */
  lotsLater?: number;
  /** The smallest room that buys anything, when goods come in whole lots: less than this is not given at all. */
  lotMin?: number;
  /** The limit an expansion step would reach; 0 for none. */
  step?: number;
  /** The most it drew in the last weeks, for a borrower that buys whole lots every week: after a skipped lot its drawn
   *  falls, and the next lot needs that room back. */
  peak?: number;
  /** Its own trade is shrinking: covered just above drawn, nothing more. */
  thin?: boolean;
  /** Its main customer is fading: never raised. */
  noRaise?: boolean;
  /** No season, no ask, nobody supplied: its unused room is the first taken back. */
  steady?: boolean;
  /** Its buyer isn't confirmed: its room goes before a confirmed borrower's. */
  unconfirmed?: boolean;
};
export type Share = { limit: number; why: string };

/** Room for the weeks ahead: four weeks of its draws (at most 30% of drawn), at least a tenth, 15% for a supplier of others. */
export function coverRoom(n: Pick<Need, 'drawn' | 'growth' | 'supplies'>): number {
  return Math.ceil(Math.max((n.drawn * (n.supplies > 0 ? 15 : 10)) / 100, Math.min(4 * n.growth, (n.drawn * 30) / 100), 300));
}
/** The least that keeps a borrower inside its limit until the next review: two weeks of draws (at most 10%), at least 2% of drawn. */
export function leanRoom(n: Pick<Need, 'drawn' | 'growth'>): number {
  return Math.ceil(Math.max(n.drawn / 50, Math.min(2 * n.growth, n.drawn / 10), 100));
}
/** Weeks of draws to cover as the freeze comes near: limits stay as they are for 13 weeks after week 13. */
export const freezeWeeks = (week: number): number => (week >= 13 ? 13 : week === 12 ? 9 : week === 11 ? 6 : 0);

/** Room for the frozen weeks. A borrower held at its limit shows no growth, so at least 1% of drawn a week (interest and drift); at most half of drawn. */
const frozenRoom = (n: Need, week: number): number => Math.min(freezeWeeks(week) * Math.max(n.growth, n.drawn / 100), n.drawn / 2);

export function allocate(needs: Need[], budget: number, week: number): Record<string, Share> {
  // Near the freeze the least room covers the frozen weeks too, when the funds can carry that for everyone.
  return share(needs, budget, week, (n) => Math.max(leanRoom(n), Math.min(frozenRoom(n, week), (freezeWeeks(week) * n.drawn) / 100)))
    ?? share(needs, budget, week, leanRoom)
    // Still over with everyone lean: no raise can go through (handbook), so cutting further only hurts sound borrowers.
    ?? Object.fromEntries(needs.map((n) => [n.id, { limit: n.limit, why: 'desk over its funds: limits kept, no raise can go through' }]));
}

function share(needs: Need[], budget: number, week: number, lean: (n: Need) => number): Record<string, Share> | null {
  const to: Record<string, number> = {};
  const why: Record<string, string> = {};
  const set = (n: Need, v: number, w: string) => { to[n.id] = Math.round(v); why[n.id] = w; };
  // Exposure is the limit or the drawn amount, whichever is higher.
  const spare = () => budget - needs.reduce((t, n) => t + Math.max(to[n.id], n.drawn), 0);
  const base = (n: Need) => Math.max(n.drawn, n.peak ?? 0);
  const cap = (n: Need, v: number) => (n.noRaise ? Math.min(v, n.limit) : v);

  // 1. What each would have with funds enough: the limit it has, or drawn with room for the weeks ahead.
  for (const n of needs) {
    if (n.thin) { set(n, cap(n, n.drawn + lean(n)), 'its own sales are shrinking: kept just above what is drawn'); continue; }
    const frozen = frozenRoom(n, week);
    const want = base(n) + Math.max(coverRoom({ ...n, drawn: base(n) }), frozen) + (n.season ?? 0);
    set(n, cap(n, Math.max(n.limit, want)), want > n.limit && !n.noRaise ? 'room for its next weeks of draws' : 'its limit is not cut while funds allow');
  }

  // 2. Taking room back, only as much as is missing, from those who need it least.
  const take = (who: Need[], floor: (n: Need) => number, missing: number, label: string): number => {
    for (const n of who) {
      if (missing <= 0) break;
      const cut = Math.min(missing, to[n.id] - Math.max(n.drawn, Math.round(floor(n))));
      if (cut <= 0) continue;
      set(n, to[n.id] - cut, label);
      missing -= cut;
    }
    return missing;
  };
  const room = (n: Need) => to[n.id] - n.drawn;
  const easy = (missing: number): number => {
    missing = take(needs.filter((n) => n.steady).sort((a, b) => room(b) - room(a)), (n) => n.drawn + lean(n), missing, 'steady, with no season ahead: room it does not use goes where it is needed');
    missing = take(needs.filter((n) => n.noRaise), (n) => n.drawn * 1.1, missing, 'its main customer is fading: room it does not use goes back');
    return take(needs.filter((n) => n.unconfirmed), (n) => n.drawn + lean(n), missing, 'its buyer is not confirmed: room for its lots goes back');
  };
  let missing = -spare();
  if (missing > 0) {
    missing = easy(missing);
    missing = take([...needs].sort((a, b) => room(b) - room(a)), (n) => base(n) + coverRoom({ ...n, drawn: base(n) }) + (n.season ?? 0), missing, 'room beyond its next weeks of draws goes back');
    // The least worth for each birr of room first; a supplier of others and weekly whole-lot buyers last.
    missing = take([...needs].sort((a, b) => Number(a.supplies > 0) - Number(b.supplies > 0) || Number(!!a.peak) - Number(!!b.peak) || a.worth / Math.max(1, room(a)) - b.worth / Math.max(1, room(b))),
      (n) => base(n) + lean(n) + Math.min(n.season ?? 0, Math.max(0, n.limit - n.drawn)), missing, 'the desk is short of funds: two weeks of its draws');
    if (missing > 0) return null;
  }

  // 3. Confirmed whole lots, from spare funds and from room others don't need; part of a lot buys nothing.
  for (const n of needs.filter((x) => (x.lots ?? 0) > 0).sort((a, b) => b.worth - a.worth)) {
    const goal = n.drawn + lean(n) + n.lots!;
    const more = goal - to[n.id];
    if (more <= 0) continue;
    const from = { ...to }; const was = { ...why };
    if (more > spare()) easy(more - spare());
    const got = Math.min(more, Math.max(0, spare()));
    if (to[n.id] + got < n.drawn + lean(n) + (n.lotMin ?? 0)) { Object.assign(to, from); Object.assign(why, was); continue; }
    set(n, to[n.id] + got, `its buyer is confirmed: room for seasonal buying of about ${n.lots}`);
  }
  // 4. The next step of an expansion, then what is still idle to those nearest their limits, the most worth first.
  const give = (n: Need, goal: number, label: string) => {
    const got = Math.min(cap(n, Math.round(goal)) - to[n.id], spare());
    if (got > 0) set(n, to[n.id] + got, label);
  };
  for (const n of needs) if ((n.step ?? 0) > 0) give(n, n.step!, 'next step of its expansion');
  for (const n of [...needs].filter((x) => !x.thin && !x.unconfirmed).sort((a, b) => Number(!!b.peak) - Number(!!a.peak) || b.worth - a.worth)) give(n, base(n) + 1.5 * coverRoom({ ...n, drawn: base(n) }) + (n.season ?? 0), 'funds not in use, for its next weeks');
  for (const n of needs) if ((n.lotsLater ?? 0) > 0) give(n, n.drawn + lean(n) + n.lotsLater!, 'funds not in use, for the rest of its season');
  return Object.fromEntries(needs.map((n) => [n.id, { limit: to[n.id], why: why[n.id] }]));
}
