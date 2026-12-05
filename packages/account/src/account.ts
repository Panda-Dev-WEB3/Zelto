import { INFRA } from '@zelto/chain';
import { signerToEcdsaValidator } from '@zerodev/ecdsa-validator';
import { PasskeyValidatorContractVersion, toPasskeyValidator } from '@zerodev/passkey-validator';
import { createKernelAccount } from '@zerodev/sdk';
import { getEntryPoint, KERNEL_V3_3 } from '@zerodev/sdk/constants';
import type { WebAuthnKey } from '@zerodev/webauthn-key';
import type { Address, Chain, LocalAccount, PublicClient, Transport } from 'viem';

export const ENTRYPOINT = getEntryPoint('0.7');
export const KERNEL_VERSION = KERNEL_V3_3;

const KERNEL_ADDRESSES = {
  factoryAddress: INFRA.KERNEL_V3_3_FACTORY,
  metaFactoryAddress: INFRA.KERNEL_META_FACTORY,
  accountImplementationAddress: INFRA.KERNEL_V3_3_IMPL,
} as const;

/** The WebAuthn (passkey) validator plugin for `webAuthnKey`. `getEnableData()` is its install data. */
export const toZeltoPasskeyValidator = (
  client: PublicClient<Transport, Chain>,
  webAuthnKey: WebAuthnKey,
  validatorAddress: Address = INFRA.WEBAUTHN_VALIDATOR_V003,
) =>
  toPasskeyValidator(client, {
    webAuthnKey,
    entryPoint: ENTRYPOINT,
    kernelVersion: KERNEL_VERSION,
    validatorContractVersion: PasskeyValidatorContractVersion.V0_0_3_PATCHED,
    validatorAddress,
  });

/**
 * A Zelto account: Kernel v3.3 on EntryPoint v0.7 with the passkey (WebAuthn) validator as root (sudo) validator.
 * The address is counterfactual (CREATE2 through the Kernel meta factory) and is known before the first deposit.
 * Zelto holds no key on it. Recovery: a second passkey, the Google/Apple signer (createEcdsaSignerAccount) or a
 * guardian Safe.
 *
 * `address` targets an existing account, e.g. after its passkey was replaced: the counterfactual address
 * derived from the new key would differ.
 */
export async function createPasskeyAccount(
  client: PublicClient<Transport, Chain>,
  webAuthnKey: WebAuthnKey,
  index = 0n,
  address?: Address,
) {
  return createKernelAccount(client, {
    entryPoint: ENTRYPOINT,
    kernelVersion: KERNEL_VERSION,
    plugins: { sudo: await toZeltoPasskeyValidator(client, webAuthnKey) },
    index,
    ...(address ? { address } : {}),
    ...KERNEL_ADDRESSES,
  });
}

export type PasskeyAccount = Awaited<ReturnType<typeof createPasskeyAccount>>;

/**
 * The same Zelto account, signing with a second passkey installed on the validator copy (`webAuthnValidator2`) as
 * a non-root validator with `execute` access (installValidatorCall, signed by the primary passkey). Equal in power.
 */
export async function createSecondPasskeyAccount(
  client: PublicClient<Transport, Chain>,
  webAuthnKey: WebAuthnKey,
  address: Address,
  validator: Address,
) {
  return createKernelAccount(client, {
    entryPoint: ENTRYPOINT,
    kernelVersion: KERNEL_VERSION,
    plugins: { regular: await toZeltoPasskeyValidator(client, webAuthnKey, validator) },
    address,
    ...KERNEL_ADDRESSES,
  });
}

/** The ECDSA validator plugin for the Google/Apple (MetaMask Embedded Wallets) key. `getEnableData()` = owner. */
export const toZeltoEcdsaValidator = (client: PublicClient<Transport, Chain>, signer: LocalAccount) =>
  signerToEcdsaValidator(client, {
    signer,
    entryPoint: ENTRYPOINT,
    kernelVersion: KERNEL_VERSION,
    validatorAddress: INFRA.ECDSA_VALIDATOR,
  });

/**
 * The same Zelto account, signing with the Google/Apple key as a non-root validator, fully equal to the passkey.
 * The validator must already be installed (installValidatorCall, signed by the passkey). Otherwise the SDK
 * falls into enable mode and fails for lack of a sudo signer, which is the intended outcome.
 */
export async function createEcdsaSignerAccount(
  client: PublicClient<Transport, Chain>,
  signer: LocalAccount,
  address: Address,
) {
  return createKernelAccount(client, {
    entryPoint: ENTRYPOINT,
    kernelVersion: KERNEL_VERSION,
    plugins: { regular: await toZeltoEcdsaValidator(client, signer) },
    address,
    ...KERNEL_ADDRESSES,
  });
}

export type EcdsaSignerAccount = Awaited<ReturnType<typeof createEcdsaSignerAccount>>;
