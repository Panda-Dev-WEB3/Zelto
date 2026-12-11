/**
 * Admin-path check (backend spec §9, M9a): every function that can change state, in every deployable contract under
 * contracts/src, must be reviewed in contracts/admin-paths.json (who can call it, what it can move, why). The
 * reviewed file is the manual-review record; this keeps it complete and current.
 */
import { type Abi, type AbiFunction, toFunctionSignature } from 'viem';

export type FunctionReview = { access: string; moves: string; reason: string };
export type ContractReview = {
  deployment: string | null;
  testnetOnly?: boolean;
  note?: string;
  functions: Record<string, FunctionReview>;
};
export type AdminPaths = { contracts: Record<string, ContractReview>; external: Record<string, string> };
export type Artifact = { name: string; source: string; abi: Abi; deployable: boolean };

/** Deployment record keys that are not contracts. */
export const NON_CONTRACT_KEYS = ['chainId', 'startBlock', 'operator'];

/**
 * Every ABI entry that can change state: non-view/pure functions by canonical signature, plus `receive()` and
 * `fallback()` (they can take value or run code, so they need a review record too).
 */
export const stateChanging = (abi: Abi): string[] =>
  abi
    .flatMap((x) => {
      if (x.type === 'receive') return ['receive()'];
      if (x.type === 'fallback') return ['fallback()'];
      if (x.type !== 'function') return [];
      const f = x as AbiFunction;
      return f.stateMutability === 'view' || f.stateMutability === 'pure' ? [] : [toFunctionSignature(f)];
    })
    .sort();

/**
 * Contract name of a Foundry artifact file, or an error. Forge writes `Name.0.8.28.json` when one contract is
 * compiled by more than one solc version; the scan cannot tell which one ships, so that fails loudly.
 */
export function artifactName(file: string): { name: string } | { error: string } {
  const base = file.replace(/\.json$/, '');
  if (/\.\d+\.\d+\.\d+$/.test(base))
    return {
      error: `${file}: versioned artifact name (compiled with several solc versions); pin one version`,
    };
  return { name: base };
}

export function checkAdminPaths(
  paths: AdminPaths,
  artifacts: Artifact[],
  deployment: Record<string, unknown>,
): string[] {
  const problems: string[] = [];
  const deployable = new Map<string, Artifact>();
  for (const a of artifacts.filter((x) => x.deployable)) {
    const first = deployable.get(a.name);
    if (first)
      problems.push(
        `${a.name} is defined in both ${first.source} and ${a.source}: contract names must be unique to be reviewed`,
      );
    else deployable.set(a.name, a);
  }
  for (const a of deployable.values())
    if (!paths.contracts[a.name])
      problems.push(`${a.name} (${a.source}) is not in contracts/admin-paths.json`);
  const covered = new Set(Object.keys(paths.external));
  for (const [name, c] of Object.entries(paths.contracts)) {
    const a = deployable.get(name);
    if (!a) {
      problems.push(`${name} is listed but has no deployable artifact in contracts/src`);
      continue;
    }
    if (c.deployment) covered.add(c.deployment);
    if (a.source.includes('/test-tokens/') && !c.testnetOnly)
      problems.push(`${name}: a test token must be marked testnetOnly`);
    const actual = stateChanging(a.abi);
    for (const sig of actual) {
      const f = c.functions[sig];
      if (!f) problems.push(`${name}.${sig} is not reviewed in contracts/admin-paths.json`);
      else if (!f.access?.trim() || !f.moves?.trim() || !f.reason?.trim())
        problems.push(`${name}.${sig}: access, moves and reason are all required`);
    }
    for (const sig of Object.keys(c.functions))
      if (!actual.includes(sig))
        problems.push(`${name}.${sig} is listed but not in the ABI (removed or renamed?)`);
  }
  for (const k of Object.keys(deployment))
    if (!NON_CONTRACT_KEYS.includes(k) && !covered.has(k))
      problems.push(`deployment key ${k} is not covered by contracts/admin-paths.json`);
  return problems;
}
