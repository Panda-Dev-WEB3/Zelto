/**
 * bun run check:admin-paths (CI, contracts job, after forge build): every state-changing function of every deployable
 * contract in contracts/src is reviewed in contracts/admin-paths.json, every deployed address is covered, test tokens
 * are marked testnet-only. contracts/test/AdminPaths.t.sol is the behavioural half (an attacker with every role).
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import type { Abi } from 'viem';
import {
  type AdminPaths,
  type Artifact,
  artifactName,
  checkAdminPaths,
  stateChanging,
} from './lib/admin-paths';

const CONTRACTS = join(import.meta.dir, '..', 'contracts');
const sources: string[] = [];
const walk = (d: string) => {
  for (const f of readdirSync(d)) {
    const p = join(d, f);
    if (statSync(p).isDirectory()) walk(p);
    else if (f.endsWith('.sol')) sources.push(p);
  }
};
walk(join(CONTRACTS, 'src'));

const artifacts: Artifact[] = [];
const nameErrors: string[] = [];
for (const src of sources) {
  const dir = join(CONTRACTS, 'out', basename(src));
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.json'))) {
    const n = artifactName(f);
    if ('error' in n) {
      nameErrors.push(n.error);
      continue;
    }
    const j = JSON.parse(readFileSync(join(dir, f), 'utf8')) as { abi: Abi; bytecode?: { object?: string } };
    const code = j.bytecode?.object ?? '0x';
    artifacts.push({
      name: n.name,
      source: relative(CONTRACTS, src).replaceAll('\\', '/'),
      abi: j.abi,
      deployable: code !== '0x' && code !== '',
    });
  }
}

const paths = JSON.parse(readFileSync(join(CONTRACTS, 'admin-paths.json'), 'utf8')) as AdminPaths;
const deployment = JSON.parse(readFileSync(join(CONTRACTS, 'deployments', '46630.json'), 'utf8')) as Record<
  string,
  unknown
>;
const problems = [...nameErrors, ...checkAdminPaths(paths, artifacts, deployment)];
if (problems.length) {
  console.error(problems.join('\n'));
  console.error(`[admin-paths] ${problems.length} problem(s)`);
  process.exit(1);
}
const reviewed = artifacts.filter((a) => a.deployable);
const n = reviewed.reduce((s, a) => s + stateChanging(a.abi).length, 0);
console.log(`[admin-paths] ok: ${reviewed.length} contracts, ${n} state-changing functions reviewed`);
