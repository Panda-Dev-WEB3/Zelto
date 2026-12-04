import type { Address } from 'viem';
import { ELYSIUM_CHAIN_ID, ROBINHOOD_TESTNET_CHAIN_ID } from './chains';

/**
 * Account-abstraction infrastructure Zelto relies on. All of these are deterministic (CREATE2) deployments,
 * so the address is the same on every chain where they exist. Presence per chain is recorded in INFRA_STATUS
 * and re-checked by `verifyInfra` before anything is sent.
 */
export const INFRA = {
  ENTRYPOINT_V07: '0x0000000071727De22E5E9d8BAf0edAc6f37da032',
  KERNEL_V3_3_IMPL: '0xd6CEDDe84be40893d153Be9d467CD6aD37875b28',
  KERNEL_V3_3_FACTORY: '0x2577507b78c2008Ff367261CB6285d44ba5eF2E9',
  KERNEL_META_FACTORY: '0xd703aaE79538628d27099B8c4f621bE4CCd142d5',
  /** ZeroDev WebAuthn (passkey) validator, contract version 0.0.3 (patched), for Kernel 0.3.x. */
  WEBAUTHN_VALIDATOR_V003: '0x7ab16Ff354AcB328452F1D445b3Ddee9a91e9e69',
  /**
   * Daimo's Solidity P256Verifier, hardcoded in the WebAuthn validator as the fallback when a signature says
   * usePrecompiled=false. Required on any chain without the RIP-7212 precompile (Elysium: unchecked).
   */
  P256_VERIFIER_FALLBACK: '0xc2b78104907F722DABAc4C69f826a522B2754De4',
  /** ZeroDev ECDSA validator for Kernel >= 0.3.1: the Google/Apple (MetaMask Embedded Wallets) second signer. */
  ECDSA_VALIDATOR: '0x845ADb2C711129d4f3966735eD98a9F09fC4cE57',
  /** Arachnid deterministic deployment proxy, used to deploy Zelto contracts at the same address everywhere. */
  CREATE2_DEPLOYER: '0x4e59b44847b379578588920ca78fbf26c0b4956c',
  PERMIT2: '0x000000000022D473030F116dDEE9F6B43aC78BA3',
  MULTICALL3: '0xcA11bde05977b3631167028862bE2a173976CA11',
} as const satisfies Record<string, Address>;

/** RIP-7212 P-256 signature verification precompile. */
export const P256_PRECOMPILE: Address = '0x0000000000000000000000000000000000000100';

export type InfraName = keyof typeof INFRA;

/**
 * What has been checked on chain (eth_getCode), and when. `true` = code present, `false` = absent,
 * `undefined` = not checked yet. Update when re-verified.
 */
export const INFRA_STATUS: Record<number, { checked: string; present: Partial<Record<InfraName, boolean>> }> =
  {
    [ROBINHOOD_TESTNET_CHAIN_ID]: {
      checked: '2026-12-04',
      present: {
        ECDSA_VALIDATOR: true,
        ENTRYPOINT_V07: true,
        KERNEL_V3_3_IMPL: true,
        KERNEL_V3_3_FACTORY: true,
        KERNEL_META_FACTORY: true,
        WEBAUTHN_VALIDATOR_V003: true,
        P256_VERIFIER_FALLBACK: true,
        CREATE2_DEPLOYER: true,
        PERMIT2: true,
        MULTICALL3: true,
      },
    },
    // Elysium mainnet: the spec lists Permit2, Safe and the CREATE2 deployers; Kernel is not checked yet.
    [ELYSIUM_CHAIN_ID]: { checked: 'never', present: {} },
  };
