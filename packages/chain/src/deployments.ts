import type { Address } from 'viem';
import robinhoodTestnet from '../../../contracts/deployments/46630.json' with { type: 'json' };

/** Zelto contract addresses per chain, as recorded by contracts/script/DeployTestnet.s.sol. */
export type ZeltoDeployment = {
  chainId: number;
  /** Block the deployment started at: where the indexer begins. */
  startBlock: number;
  operator: Address;
  usdc: Address;
  zelt: Address;
  reloadEscrow: Address;
  /** The escrow `reloadEscrow` replaced (M9a Task 12b, RedeployReload.s.sol): paused and retired, never used again. */
  previousReloadEscrow?: Address;
  feeSplitter: Address;
  cashbackDistributor: Address;
  zeltStaking: Address;
  burnRouter: Address;
  numberRegistry: Address;
  /** Auto-reload permission modules (M6), when deployed. */
  autoReloadPolicy?: Address;
  sessionKeySigner?: Address;
  /** Second-passkey validator: a copy of the WebAuthn validator v0.0.3 runtime (M8b), when deployed. */
  webAuthnValidator2?: Address;
};

export const DEPLOYMENTS: Record<number, ZeltoDeployment> = {
  46630: robinhoodTestnet as ZeltoDeployment,
};

export function deploymentFor(chainId: number): ZeltoDeployment {
  const d = DEPLOYMENTS[chainId];
  if (!d) throw new Error(`no Zelto deployment for chain ${chainId}`);
  return d;
}
