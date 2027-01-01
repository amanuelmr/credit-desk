// The desk's world over MCP: world.mcp_url + the door token (world.app_token) from start_session.
// Tool names come from the brief (credit_open_desk ... credit_file_outlook). Their argument and answer
// fields are not documented, so arguments are fitted to each tool's input schema by field-name synonyms,
// answers are read by common spellings, and on connect the full tool list (names, descriptions, input
// schemas; no values) is saved to the run folder so the first practice run shows the real shapes.
// Every answer is also saved raw (raw/<tool>-<borrower>-w<week>.json): runs/ cites them as evidence.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

type ToolInfo = { name: string; description?: string; inputSchema?: any };
export type DeskBorrower = { id: string; name: string; limit: number; drawn: number; group: string | null; secured: boolean; stopped: boolean; left: boolean; weeks_over: number; suppliers_waiting: number; raw: any };
export type DeskState = { week: number | null; funds: number | null; in_use: number | null; single_cap: number | null; group_cap: number | null; quarter_over: boolean; borrowers: DeskBorrower[]; raw: any };
export type CallResult = { ok: boolean; data?: any; error?: any; status?: string };
/** security is "none" until registered; true, "registered", "held" and the like mean it is in place. */
export const isSecured = (v: unknown): boolean => v === true || (typeof v === 'string' && !/^(none|no|false|not registered|unsecured|pending|requested|asked|)$/i.test(v.trim()));

export interface DeskWorld {
  call(tool: string, values: Record<string, unknown>, save?: string): Promise<CallResult>;
  readDesk(save?: string): Promise<DeskState | null>;
  schemaOf(tool: string): any;
}

const n = (v: unknown): number | null => {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '') { const x = Number(v.replace(/[, ]/g, '')); return Number.isFinite(x) ? x : null; }
  return null;
};
export const pick = (o: any, ...paths: string[]): any => {
  for (const p of paths) {
    let v = o;
    for (const k of p.split('.')) v = v?.[k];
    if (v !== undefined && v !== null && v !== '') return v;
  }
  return undefined;
};

/**
 * The desk answers {ok, data: {status, replayed, response, tool}}: the tool's own answer is in response.
 * A status other than ok (a refusal) makes the call not ok, with the answer kept as the error.
 */
export function unwrap(r: CallResult): CallResult {
  const d = r.data;
  if (!r.ok || !d || typeof d !== 'object' || !('response' in d) || !('status' in d)) return r;
  const status = String(d.status);
  const good = /^(ok|accepted|done|success|applied|filed|sent|replayed)$/i.test(status) && d.response?.ok !== false;
  return good ? { ok: true, data: d.response, status } : { ok: false, error: { code: status, ...(typeof d.response === 'object' ? d.response : { message: d.response }) }, data: d.response, status };
}

/** Reads credit_read_desk's answer, whatever its field spellings. */
export function parseDesk(d: any): DeskState {
  const list: any[] = (() => {
    const b = pick(d, 'borrowers', 'book', 'limits', 'accounts', 'facilities', 'desk.borrowers');
    if (Array.isArray(b)) return b;
    if (b && typeof b === 'object') return Object.entries(b).map(([id, v]: [string, any]) => (typeof v === 'object' ? { id, ...v } : { id, limit: v }));
    return [];
  })();
  const borrowers: DeskBorrower[] = list.map((x) => {
    const status = String(pick(x, 'status', 'state', 'trading') ?? '').toLowerCase();
    return {
      id: String(pick(x, 'id', 'borrower', 'borrower_id', 'code') ?? ''),
      name: String(pick(x, 'name', 'business', 'borrower_name') ?? ''),
      limit: n(pick(x, 'limit', 'credit_limit', 'limit_kbirr')) ?? 0,
      drawn: n(pick(x, 'drawn', 'balance', 'outstanding', 'drawn_kbirr')) ?? 0,
      group: (pick(x, 'group', 'group_id', 'connected_group', 'owners_group') ?? null) as string | null,
      secured: isSecured(pick(x, 'secured', 'security', 'security_registered', 'has_security')),
      stopped: /stop|fail|default|insolv|ceased/.test(status) || pick(x, 'stopped', 'stopped_trading') === true,
      // "left the bank": it banks elsewhere now, so its file is closed but it has not stopped trading.
      left: /left|moved|closed/.test(status) && !/stop|fail|default|insolv|ceased/.test(status),
      weeks_over: n(pick(x, 'weeks_over_limit', 'weeks_over')) ?? 0,
      suppliers_waiting: n(pick(x, 'suppliers_waiting')) ?? 0,
      raw: x,
    };
  }).filter((b) => b.id);
  const wk = n(pick(d, 'week', 'current_week', 'desk_week', 'week_number'));
  const phase = String(pick(d, 'phase', 'status', 'state') ?? '').toLowerCase();
  return {
    week: wk,
    funds: n(pick(d, 'funds', 'funds.total', 'funds.limit', 'desk_funds', 'funds_total', 'total_funds')),
    in_use: n(pick(d, 'funds_in_use', 'in_use', 'funds.in_use', 'used', 'funds.used')),
    single_cap: n(pick(d, 'one_borrower_or_group_limit', 'single_borrower_cap', 'borrower_cap', 'caps.borrower', 'limits.single', 'central_bank_limit', 'nbe_limit', 'large_exposure_limit')),
    group_cap: n(pick(d, 'one_borrower_or_group_limit', 'group_cap', 'caps.group', 'limits.group', 'group_limit', 'central_bank_limit', 'nbe_limit', 'large_exposure_limit')),
    quarter_over: /valu|closed|over|ended|final/.test(phase) || pick(d, 'valued', 'quarter_over', 'closed') === true || (d?.open === false && n(d?.week) != null && n(d?.week)! >= 13),
    borrowers, raw: d,
  };
}

/** Fills a tool's arguments from our values by field-name synonyms. */
export function fitArgs(schema: any, values: Record<string, unknown>): Record<string, unknown> {
  const props: Record<string, any> = schema?.properties ?? {};
  if (!Object.keys(props).length) return values;
  const syn: Record<string, string[]> = {
    borrower: ['borrower', 'borrower_id', 'id', 'code', 'account'],
    limit: ['limit', 'new_limit', 'amount', 'limit_kbirr'],
    reason: ['reason', 'note', 'why', 'rationale', 'comment'],
    page: ['page', 'name', 'page_id', 'which'],
    outlooks: ['outlooks', 'chances', 'probabilities', 'forecasts', 'items', 'entries'],
    chance: ['chance', 'probability', 'percent', 'pct', 'outlook', 'p_stop', 'chance_pct'],
    key: ['idempotency_key', 'request_id', 'dedupe_key', 'key'],
  };
  const out: Record<string, unknown> = {};
  for (const field of Object.keys(props)) {
    if (values[field] !== undefined) { out[field] = values[field]; continue; }
    for (const [ours, names] of Object.entries(syn)) if (names.includes(field) && values[ours] !== undefined) { out[field] = values[ours]; break; }
  }
  return out;
}

export class McpDesk implements DeskWorld {
  private client: Client | null = null;
  private tools: ToolInfo[] = [];
  private url: string; private token: string; private dir: string;
  private log: (e: string, d?: any) => void;
  constructor(url: string, token: string, runDir: string, log: (e: string, d?: any) => void) {
    this.url = url; this.token = token; this.dir = runDir; this.log = log;
  }

  private async connect(): Promise<Client> {
    if (this.client) return this.client;
    const c = new Client({ name: 'credit-desk', version: '0.1.0' });
    await c.connect(new StreamableHTTPClientTransport(new URL(this.url), { requestInit: { headers: { authorization: `Bearer ${this.token}` } } }));
    this.tools = ((await c.listTools()).tools ?? []).map((t: any) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema }));
    mkdirSync(this.dir, { recursive: true });
    writeFileSync(join(this.dir, 'world-tools.json'), JSON.stringify(this.tools, null, 2));
    this.log('world.connected', { tools: this.tools.map((t) => t.name) });
    this.client = c;
    return c;
  }

  schemaOf(tool: string): any { return this.tools.find((t) => t.name === tool)?.inputSchema; }

  /** A dropped connection is retried twice; reads and limit or outlook writes (setting a value twice is harmless) also on a failed call. */
  async call(tool: string, values: Record<string, unknown>, save?: string): Promise<CallResult> {
    const safeToRepeat = /^credit_(read_|set_limit|file_outlook|open_desk)/.test(tool);
    let r = await this.callOnce(tool, values, save);
    for (let i = 0; i < 2 && !r.ok && (r.error?.code === 'connect_failed' || (safeToRepeat && r.error?.code === 'call_failed')); i++) {
      await new Promise((z) => setTimeout(z, 1500 * (i + 1)));
      this.log('world.retry', { tool, try: i + 2 });
      r = await this.callOnce(tool, values, save);
    }
    return r;
  }

  private async callOnce(tool: string, values: Record<string, unknown>, save?: string): Promise<CallResult> {
    let c: Client;
    try { c = await this.connect(); } catch (e) { this.client = null; return { ok: false, error: { code: 'connect_failed', message: (e as Error).message } }; }
    const args = fitArgs(this.schemaOf(tool), values);
    let r: CallResult;
    try {
      const res: any = await c.callTool({ name: tool, arguments: args }, undefined, { timeout: 30_000 });
      let body: any = res.structuredContent;
      if (!body) { const t = (res.content ?? []).map((x: any) => x.text ?? '').join(''); try { body = JSON.parse(t); } catch { body = t; } }
      r = body && typeof body === 'object' && 'ok' in body ? body : { ok: !res.isError, data: body };
    } catch (e) {
      if (/session|closed|fetch failed|ECONN|socket/i.test((e as Error).message)) this.client = null;
      r = { ok: false, error: { code: 'call_failed', message: (e as Error).message } };
    }
    if (save) { mkdirSync(join(this.dir, 'raw'), { recursive: true }); writeFileSync(join(this.dir, 'raw', `${save}.json`), JSON.stringify({ tool, args, result: r }, null, 2)); }
    r = unwrap(r);
    this.log('world.call', { tool, ok: r.ok, error: r.error?.code ?? r.error, status: r.status });
    return r;
  }

  async readDesk(save?: string): Promise<DeskState | null> {
    const r = await this.call('credit_read_desk', {}, save);
    return r.ok && r.data ? parseDesk(r.data) : null;
  }
}
