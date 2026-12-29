// Starts the credit desk and connects out to Sim Hours over the relay (SIMHOURS_RELAY_KEY).
import { execSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { CreditDesk } from './desk.ts';
import { startRelay } from './operator/relay.ts';

// The version that plays a run: package version plus the commit, so runs/ can name the code behind each run.
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
let commit = 'unknown';
try { commit = execSync('git rev-parse --short HEAD', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(); } catch {}
// lessons.json: "carry" holds what held on more than one quarter and goes to the decider;
// "held_once" is kept apart and is not shown to it.
const lessonsFile = new URL('../lessons.json', import.meta.url);
const lessons: string[] = existsSync(lessonsFile) ? JSON.parse(readFileSync(lessonsFile, 'utf8')).carry ?? [] : [];

const desk = new CreditDesk({
  dataDir: resolve(process.env.DATA_DIR ?? './data'),
  capUsd: Number(process.env.LLM_SPEND_CAP_USD ?? 2.8),
  version: process.env.DESK_VERSION ?? `${pkg.version}+${commit}`,
  lessons,
});
desk.log('desk.started', { version: desk.describe().version, lessons: lessons.length, models: desk.describe().models, spend_usd: desk.llm.totalSpend() });
desk.resume();
if (process.env.SIMHOURS_RELAY_KEY) startRelay(desk);
else desk.log('relay.off', { reason: 'SIMHOURS_RELAY_KEY is empty' });
process.on('SIGINT', () => { desk.log('desk.stopping'); process.exit(0); });
