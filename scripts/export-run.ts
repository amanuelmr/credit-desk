// Copies one run from data/runs/<run> into the repository's runs/<name>/: README.md (the report) and
// the week files it was built from. Run:
// node scripts/export-run.ts <run-id> <name> <practice|final> [link] [score]
import { copyFileSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runMarkdown } from '../src/report.ts';

const [runId, name, kind, link, score] = process.argv.slice(2);
if (!runId || !name || (kind !== 'practice' && kind !== 'final')) {
  console.error('usage: node scripts/export-run.ts <run-id> <name> <practice|final> [link] [score]');
  process.exit(1);
}
const src = join(process.env.DATA_DIR ?? 'data', 'runs', runId.replace(/[^\w.-]/g, '_'));
const dst = join('runs', name);
mkdirSync(dst, { recursive: true });
for (const f of readdirSync(src)) if (/^(session|outcome|world-tools|week-\d+)\.json$/.test(f)) copyFileSync(join(src, f), join(dst, f));
writeFileSync(join(dst, 'README.md'), runMarkdown(src, { title: name, kind, link, score }));
console.log(`wrote ${dst}/README.md`);
