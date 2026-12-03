import { INFRA } from '@zelto/chain';
import { PasskeyValidatorContractVersion, toPasskeyValidator } from '@zerodev/passkey-validator';
import { createKernelAccount } from '@zerodev/sdk';
import { getEntryPoint, KERNEL_V3_3 } from '@zerodev/sdk/constants';
import type { WebAuthnKey } from '@zerodev/webauthn-key';
import type { Chain, PublicClient, Transport } from 'viem';

export const ENTRYPOINT = getEntryPoint('0.7');
export const KERNEL_VERSION = KERNEL_V3_3;

/**
 * A Zelto account: Kernel v3.3 on EntryPoint v0.7 with the passkey (WebAuthn) validator as sudo validator.
 * The address is counterfactual (CREATE2 through the Kernel meta factory) and is known before the first deposit.
 * Zelto holds no key on it. Recovery (second passkey, optional guardian Safe) comes in a later milestone.
 */
export async function createPasskeyAccount(
  client: PublicClient<Transport, Chain>,
  webAuthnKey: WebAuthnKey,
  index = 0n,
) {
  const validator = await toPasskeyValidator(client, {
    webAuthnKey,
    entryPoint: ENTRYPOINT,
    kernelVersion: KERNEL_VERSION,
    validatorContractVersion: PasskeyValidatorContractVersion.V0_0_3_PATCHED,
    validatorAddress: INFRA.WEBAUTHN_VALIDATOR_V003,
  });
  return createKernelAccount(client, {
    entryPoint: ENTRYPOINT,
    kernelVersion: KERNEL_VERSION,
    plugins: { sudo: validator },
    index,
    factoryAddress: INFRA.KERNEL_V3_3_FACTORY,
    metaFactoryAddress: INFRA.KERNEL_META_FACTORY,
    accountImplementationAddress: INFRA.KERNEL_V3_3_IMPL,
  });
}

export type PasskeyAccount = Awaited<ReturnType<typeof createPasskeyAccount>>;
