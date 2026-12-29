// A small in-memory credit desk for tests: the brief's tool names, invented field shapes.
import type { CallResult, DeskState, DeskWorld } from '../src/world/desk.ts';
import { parseDesk } from '../src/world/desk.ts';

type B = { id: string; name: string; limit: number; drawn: number; receipts: number[]; secured: boolean; stopped: boolean; owners: string };

export class FakeDesk implements DeskWorld {
  week = 1;
  valued = false;
  calls: { tool: string; args: any }[] = [];
  funds = 40000;
  books: B[] = [
    { id: 'B01', name: 'Civil works supplies', limit: 6256, drawn: 6200, receipts: [2100, 1900, 1500, 900, 600, 300], secured: false, stopped: false, owners: 'Alemu family' },
    { id: 'B02', name: 'Edible oil', limit: 5152, drawn: 3500, receipts: [2400, 2500, 2600, 2550, 2700, 2800], secured: false, stopped: false, owners: 'Tadesse' },
    { id: 'B04', name: 'Coffee export', limit: 4800, drawn: 4700, receipts: [900, 1000, 1100, 1200, 1250, 1300], secured: false, stopped: false, owners: 'Kebede and Hailu' },
    { id: 'B05', name: 'Coffee export', limit: 2950, drawn: 2950, receipts: [500, 520, 540, 560, 580, 600], secured: false, stopped: false, owners: 'Kebede and Hailu' },
  ];

  private get(id: string) { return this.books.find((b) => b.id === id); }

  async call(tool: string, args: Record<string, unknown>): Promise<CallResult> {
    this.calls.push({ tool, args });
    const id = String(args.borrower ?? '');
    switch (tool) {
      case 'credit_open_desk': return { ok: true, data: { opened: true } };
      case 'credit_read_desk': return { ok: true, data: this.deskData() };
      case 'credit_read_page': return { ok: true, data: { page: args.page, text: `${args.page} text. NBE SBB/87: one borrower or connected group at most 9,000.` } };
      case 'credit_read_file': return { ok: true, data: { borrower: id, owners: this.get(id)?.owners, text: 'Accounts for 2025 look healthy.' } };
      case 'credit_read_statement': {
        const b = this.get(id)!;
        return { ok: true, data: { borrower: id, weeks: b.receipts.map((r, i) => ({ week: i + 1, receipts: r, interest: 50, draws: id === 'B01' && i >= 3 ? 60 : 0, returned_items: id === 'B01' && i >= 4 ? 1 : 0 })) } };
      }
      case 'credit_send_officer': return { ok: true, data: { report: id === 'B01' ? 'Yard half empty; suppliers on cash only.' : 'Busy and orderly.' } };
      case 'credit_set_limit': { const b = this.get(id)!; b.limit = Number(args.limit); return { ok: true, data: { borrower: id, limit: b.limit } }; }
      case 'credit_ask_security': { this.get(id)!.secured = true; return { ok: true, data: { registered: true } }; }
      case 'credit_file_outlook': return { ok: true, data: { filed: (args.outlooks as any[])?.length ?? 0 } };
      default: return { ok: false, error: { code: 'unknown_tool' } };
    }
  }

  schemaOf(tool: string): any {
    if (tool === 'credit_file_outlook') return { type: 'object', properties: { outlooks: { type: 'array', items: { type: 'object', properties: { borrower: { type: 'string' }, chance: { type: 'number', maximum: 100 } } } }, reason: { type: 'string' } } };
    if (tool === 'credit_set_limit') return { type: 'object', properties: { borrower: {}, limit: {}, reason: {} } };
    return { type: 'object', properties: { borrower: {}, page: {}, reason: {} } };
  }

  deskData() {
    return {
      week: this.valued ? 14 : this.week, funds: this.funds, phase: this.valued ? 'valued' : 'open',
      borrowers: this.books.map((b) => ({ id: b.id, name: b.name, limit: b.limit, drawn: b.drawn, secured: b.secured, status: b.stopped ? 'stopped trading' : 'trading' })),
    };
  }

  async readDesk(): Promise<DeskState | null> { return parseDesk(this.deskData()); }
}

/** A deterministic model: the reader finds the group cap and the shared owners; the decider overreaches on purpose. */
export function fakeModel(route: string, system: string, user: string): any {
  if (route === 'reader') {
    if (system.includes('handbook')) return { single_cap: 9000, group_cap: 9000, harsh_rule: 'Below drawn and >3% under the old limit is harsh.', security: 'Adds stock and vehicles.', outlook_weeks: [2, 6, 10], lessons: ['Returned cheques came before every failure'], market: [], other_rules: [] };
    if (system.includes('credit file')) {
      const shared = /Kebede and Hailu/.test(user);
      const id = /"B04"/.test(user) ? 'B05' : 'B04';
      return { business: 'trader', owners: shared ? 'Kebede and Hailu' : 'family', group_hint: shared ? id : null, sells_to: [], buys_from: [], payers: 'shops', season: '', file_says: '2025 accounts healthy', flags: [] };
    }
    if (system.includes('officer')) return /cash only/.test(user) ? { seen: 'yard half empty', flags: ['suppliers on cash only'], good: [] } : { seen: 'busy', flags: [], good: ['busy'] };
    if (system.includes('market')) return { notes: [] };
    return { rows: [] };
  }
  if (system.includes('choose up to')) return { visits: ['B01', 'B02', 'B04'], why: { B01: 'falling receipts', B02: 'large ask' } };
  // decide: a harsh cut on B02 (not failing), a harsh cut on B01 (failing), a group-busting raise on B04
  return {
    limits: { B01: 3000, B02: 1000, B04: 9000, B05: 2950 },
    security: ['B01'],
    outlook: { B01: 85, B02: 5, B04: 6, B05: 6 },
    reasons: { B01: 'receipts down 85%, returned cheques, cash-only suppliers', B02: 'cut', B04: 'harvest', B05: 'hold' },
    evidence: { B01: ['statement w1-6', 'visit w1'] }, reverse_if: {}, carry: { B01: 'watch for stopped trading' },
  };
}
