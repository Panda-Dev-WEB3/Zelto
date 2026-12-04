/**
 * Fails unless every production contract (contracts/src, except test tokens) has 100% line and branch coverage.
 * Input: contracts/lcov.info from `forge coverage --report lcov`.
 *
 *   bun run contracts:coverage
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const file = join(import.meta.dir, '..', 'contracts', 'lcov.info');
const lcov = readFileSync(file, 'utf8');

type Record = { path: string; lf: number; lh: number; brf: number; brh: number };
const records: Record[] = [];
let cur: Record | undefined;
for (const line of lcov.split(/\r?\n/)) {
  const [key, value = ''] = line.split(':', 2);
  if (key === 'SF') cur = { path: value.replaceAll('\\', '/'), lf: 0, lh: 0, brf: 0, brh: 0 };
  else if (cur && key === 'LF') cur.lf = Number(value);
  else if (cur && key === 'LH') cur.lh = Number(value);
  else if (cur && key === 'BRF') cur.brf = Number(value);
  else if (cur && key === 'BRH') cur.brh = Number(value);
  else if (cur && line === 'end_of_record') {
    records.push(cur);
    cur = undefined;
  }
}

const gated = records.filter((r) => r.path.startsWith('src/') && !r.path.startsWith('src/test-tokens/'));
if (gated.length === 0) {
  console.error('coverage-gate: no src/ files found in lcov.info');
  process.exit(1);
}

let ok = true;
for (const r of gated) {
  const full = r.lh === r.lf && r.brh === r.brf;
  ok &&= full;
  console.log(`${full ? 'ok  ' : 'FAIL'} ${r.path}  lines ${r.lh}/${r.lf}  branches ${r.brh}/${r.brf}`);
}
if (!ok) {
  console.error('coverage-gate: production contracts need 100% line and branch coverage');
  process.exit(1);
}
