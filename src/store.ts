// One SQLite file holds the desk's own state for the current run:
//   events    every deliver event by id, with its first answer (a repeated event gets that answer, no second action)
//   answers   first answers of start_session and stop, by id
//   kv        session, clock, desk rules and the last desk state
//   journal   every model answer by step key, with its cost (a replayed step is not paid twice; spend = sum)
//   weeks     one row per desk week once its cycle has run (a second tick in the same week does nothing new)
//   notebook  what the desk carries from week to week, per borrower: short notes, not the whole history
//   actions   every write to the world (limit, security, outlook, visit) with its key, so it is sent once
// A new run_id archives the file and starts clean: nothing carries across books.

import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, renameSync, existsSync } from 'node:fs';
import { dirname } from 'node:path';

const j = (v: unknown) => JSON.stringify(v ?? null);
const p = (s: unknown) => (typeof s === 'string' ? JSON.parse(s) : null);
const now = () => new Date().toISOString();

export type Store = ReturnType<typeof openStore>;

export function openStore(path: string) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  let db = open(path);

  function open(file: string) {
    const d = new DatabaseSync(file);
    d.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS events (event_id TEXT PRIMARY KEY, kind TEXT, vnow TEXT, payload TEXT, answer TEXT, status TEXT, at TEXT);
      CREATE TABLE IF NOT EXISTS answers (tool TEXT, id TEXT, answer TEXT, at TEXT, PRIMARY KEY (tool, id));
      CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT, at TEXT);
      CREATE TABLE IF NOT EXISTS journal (key TEXT PRIMARY KEY, model TEXT, response TEXT, cost REAL, at TEXT);
      CREATE TABLE IF NOT EXISTS weeks (week INTEGER PRIMARY KEY, record TEXT, at TEXT);
      CREATE TABLE IF NOT EXISTS notebook (borrower TEXT PRIMARY KEY, note TEXT, at TEXT);
      CREATE TABLE IF NOT EXISTS actions (key TEXT PRIMARY KEY, kind TEXT, borrower TEXT, week INTEGER, args TEXT, result TEXT, ok INTEGER, at TEXT);
    `);
    return d;
  }

  return {
    // ---- events: a repeated event id returns the first answer
    event(id: string): { answer: any; status: string } | null {
      const r: any = db.prepare('SELECT answer, status FROM events WHERE event_id = ?').get(id);
      return r ? { answer: p(r.answer), status: r.status } : null;
    },
    /** Records the event and its answer in one step; false if the id was already there. */
    claimEvent(e: { event_id: string; kind: string; vnow?: string | null; payload?: any }, answer: any): boolean {
      const r = db.prepare('INSERT OR IGNORE INTO events (event_id, kind, vnow, payload, answer, status, at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(e.event_id, e.kind, e.vnow ?? null, j(e.payload), j(answer), 'accepted', now());
      return r.changes === 1;
    },
    /** Replaces an event's answer (the tick was worked inside its delivery: the final answer is kept for a repeat). */
    setEventAnswer(id: string, answer: any) {
      db.prepare('UPDATE events SET answer = ? WHERE event_id = ?').run(j(answer), id);
    },
    markEvent(id: string, status: string, detail?: any) {
      db.prepare('UPDATE events SET status = ?, payload = CASE WHEN ? IS NULL THEN payload ELSE json_set(COALESCE(payload, \'{}\'), \'$._result\', json(?)) END WHERE event_id = ?')
        .run(status, detail === undefined ? null : 1, j(detail), id);
    },
    /** This run's ticks that never finished, or found the desk not ready: worked again after a restart. */
    unfinishedTicks(runPrefix: string): { event_id: string; vnow: string | null; payload: any }[] {
      return (db.prepare("SELECT event_id, vnow, payload FROM events WHERE kind = 'tick' AND event_id LIKE ? AND (status = 'accepted' OR json_extract(payload, '$._result.summary') = 'desk not ready') ORDER BY at").all(`${runPrefix}::%`) as any[])
        .map((r) => ({ event_id: r.event_id, vnow: r.vnow, payload: p(r.payload) }));
    },
    eventCount(): number {
      return Number((db.prepare('SELECT COUNT(*) n FROM events').get() as any).n);
    },

    // ---- first answers of start_session / stop
    firstAnswer(tool: string, id: string): any {
      const r: any = db.prepare('SELECT answer FROM answers WHERE tool = ? AND id = ?').get(tool, id);
      return r ? p(r.answer) : null;
    },
    saveAnswer<T>(tool: string, id: string, answer: T): T {
      db.prepare('INSERT OR IGNORE INTO answers (tool, id, answer, at) VALUES (?, ?, ?, ?)').run(tool, id, j(answer), now());
      return this.firstAnswer(tool, id);
    },

    // ---- key/value
    get<T = any>(k: string): T | null {
      const r: any = db.prepare('SELECT v FROM kv WHERE k = ?').get(k);
      return r ? (p(r.v) as T) : null;
    },
    set(k: string, v: unknown) {
      db.prepare('INSERT INTO kv (k, v, at) VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v, at = excluded.at').run(k, j(v), now());
    },

    // ---- model journal and spend
    journal(key: string): any {
      const r: any = db.prepare('SELECT response FROM journal WHERE key = ?').get(key);
      return r ? p(r.response) : null;
    },
    putJournal(key: string, model: string, response: any, cost: number) {
      db.prepare('INSERT OR REPLACE INTO journal (key, model, response, cost, at) VALUES (?, ?, ?, ?, ?)').run(key, model, j(response), cost, now());
    },
    runSpend(): number {
      return Number((db.prepare('SELECT COALESCE(SUM(cost), 0) s FROM journal').get() as any).s);
    },

    // ---- weeks
    week(n: number): any {
      const r: any = db.prepare('SELECT record FROM weeks WHERE week = ?').get(n);
      return r ? p(r.record) : null;
    },
    /** Claims a desk week for its cycle; false if the week was already claimed. */
    claimWeek(n: number): boolean {
      return db.prepare('INSERT OR IGNORE INTO weeks (week, record, at) VALUES (?, ?, ?)').run(n, j({ status: 'working' }), now()).changes === 1;
    },
    saveWeek(n: number, record: any) {
      db.prepare('UPDATE weeks SET record = ?, at = ? WHERE week = ?').run(j(record), now(), n);
    },
    releaseWeek(n: number) {
      db.prepare('DELETE FROM weeks WHERE week = ?').run(n);
    },
    weeks(): { week: number; record: any }[] {
      return (db.prepare('SELECT week, record FROM weeks ORDER BY week').all() as any[]).map((r) => ({ week: r.week, record: p(r.record) }));
    },

    // ---- notebook
    note(b: string): any {
      const r: any = db.prepare('SELECT note FROM notebook WHERE borrower = ?').get(b);
      return r ? p(r.note) : null;
    },
    setNote(b: string, note: any) {
      db.prepare('INSERT INTO notebook (borrower, note, at) VALUES (?, ?, ?) ON CONFLICT(borrower) DO UPDATE SET note = excluded.note, at = excluded.at').run(b, j(note), now());
    },
    notes(): Record<string, any> {
      return Object.fromEntries((db.prepare('SELECT borrower, note FROM notebook').all() as any[]).map((r) => [r.borrower, p(r.note)]));
    },

    // ---- world writes
    action(key: string): { ok: boolean; result: any } | null {
      const r: any = db.prepare('SELECT ok, result FROM actions WHERE key = ?').get(key);
      return r ? { ok: !!r.ok, result: p(r.result) } : null;
    },
    /** Harsh steps taken (security asks that went through) in weeks from..to of a run. */
    harshSteps(runPrefix: string, from: number, to: number): number {
      return (db.prepare("SELECT COUNT(*) AS n FROM actions WHERE kind = 'security' AND ok = 1 AND key LIKE ? AND week BETWEEN ? AND ?").get(`${runPrefix}:%`, from, to) as any).n;
    },
    putAction(a: { key: string; kind: string; borrower: string | null; week: number; args: any; result: any; ok: boolean }) {
      db.prepare('INSERT OR REPLACE INTO actions (key, kind, borrower, week, args, result, ok, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(a.key, a.kind, a.borrower, a.week, j(a.args), j(a.result), a.ok ? 1 : 0, now());
    },
    actions(week?: number): any[] {
      const rows: any[] = week === undefined ? db.prepare('SELECT * FROM actions ORDER BY at').all() as any[] : db.prepare('SELECT * FROM actions WHERE week = ? ORDER BY at').all(week) as any[];
      return rows.map((r) => ({ ...r, args: p(r.args), result: p(r.result), ok: !!r.ok }));
    },
    visitsInWeek(week: number): number {
      return Number((db.prepare("SELECT COUNT(*) n FROM actions WHERE kind = 'visit' AND week = ? AND ok = 1").get(week) as any).n);
    },

    /** A new run: move this file aside and open a clean one. */
    archiveTo(file: string) {
      if (path === ':memory:') { db.close(); db = open(':memory:'); return; }
      db.close();
      mkdirSync(dirname(file), { recursive: true });
      for (const ext of ['', '-wal', '-shm']) if (existsSync(path + ext)) renameSync(path + ext, file + ext);
      db = open(path);
    },
  };
}
