/**
 * Fails if the indexer's hand-written event ABIs (packages/chain/src/events.ts) differ from what the contracts
 * actually emit (Foundry artefacts in contracts/out). Run after `forge build`; CI runs it in the contracts job.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ARTIFACT_NAMES, ZELTO_EVENTS, type ZeltoContract } from '@zelto/chain';
import { type AbiEvent, toEventSignature } from 'viem';

const OUT = join(import.meta.dir, '..', 'contracts', 'out');
let failed = false;
for (const [key, name] of Object.entries(ARTIFACT_NAMES) as [ZeltoContract, string][]) {
  const artifact = JSON.parse(readFileSync(join(OUT, `${name}.sol`, `${name}.json`), 'utf8')) as {
    abi: AbiEvent[];
  };
  const sig = (e: AbiEvent) =>
    `${toEventSignature(e)} [${e.inputs.map((i) => (i.indexed ? 'i' : '-')).join('')}]`;
  const actual = new Set(artifact.abi.filter((x) => x.type === 'event').map(sig));
  const ours = new Set((ZELTO_EVENTS[key] as readonly AbiEvent[]).map(sig));
  const missing = [...actual].filter((s) => !ours.has(s));
  const extra = [...ours].filter((s) => !actual.has(s));
  if (missing.length || extra.length) {
    failed = true;
    console.error(`${name}: missing ${JSON.stringify(missing)} extra ${JSON.stringify(extra)}`);
  } else {
    console.log(`ok   ${name} (${actual.size} events)`);
  }
}
if (failed) process.exit(1);
