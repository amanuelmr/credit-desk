// Starts the credit desk and connects out to Sim Hours over the relay (SIMHOURS_RELAY_KEY).
import { resolve } from 'node:path';
import { CreditDesk } from './desk.ts';
import { startRelay } from './operator/relay.ts';

const desk = new CreditDesk({
  dataDir: resolve(process.env.DATA_DIR ?? './data'),
  capUsd: Number(process.env.LLM_SPEND_CAP_USD ?? 2.8),
  version: process.env.DESK_VERSION ?? '0.1.0',
});
desk.log('desk.started', { models: desk.describe().models, spend_usd: desk.llm.totalSpend() });
desk.resume();
if (process.env.SIMHOURS_RELAY_KEY) startRelay(desk);
else desk.log('relay.off', { reason: 'SIMHOURS_RELAY_KEY is empty' });
process.on('SIGINT', () => { desk.log('desk.stopping'); process.exit(0); });
