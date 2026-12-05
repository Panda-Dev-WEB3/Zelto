import {
  type Account,
  type Address,
  type Chain,
  concatHex,
  type Hex,
  numberToHex,
  type PublicClient,
  size,
  type Transport,
  type WalletClient,
} from 'viem';
import { INFRA } from './addresses';
import { create2Address, deployCreate2, zeltoSalt } from './create2';

/**
 * The second-passkey validator: an exact copy of the WebAuthn validator v0.0.3 runtime at its own address.
 *
 * The validator keeps one key per account, so a second passkey needs a second instance. The copy is deployed from
 * the original's runtime bytecode (read from chain) behind a 12-byte copier, through the CREATE2 deployer with a
 * fixed salt: the same address on every chain that carries the same original. Nothing is compiled or changed.
 */
export const VALIDATOR_COPY_SALT: Hex = zeltoSalt('WebAuthnValidatorV003.copy2');

/** Init code returning `runtime` unchanged: PUSH2 len DUP1 PUSH1 0x0c PUSH1 0 CODECOPY PUSH1 0 RETURN. */
export function copierInitCode(runtime: Hex): Hex {
  const len = size(runtime);
  if (len === 0 || len > 0xffff) throw new Error(`runtime size ${len} out of range`);
  return concatHex([`0x61${numberToHex(len, { size: 2 }).slice(2)}80600c6000396000f3`, runtime]);
}

async function originalRuntime(publicClient: PublicClient<Transport, Chain>): Promise<Hex> {
  const code = await publicClient.getCode({ address: INFRA.WEBAUTHN_VALIDATOR_V003 });
  if (!code || code === '0x') throw new Error('no WebAuthn validator v0.0.3 on this chain');
  return code;
}

/** Where the copy lives on this chain (whether or not it is deployed yet). */
export async function validatorCopyAddress(publicClient: PublicClient<Transport, Chain>): Promise<Address> {
  return create2Address(VALIDATOR_COPY_SALT, copierInitCode(await originalRuntime(publicClient)));
}

/** Deploys the copy if missing; checks its code equals the original's byte for byte. */
export async function deployValidatorCopy(
  publicClient: PublicClient<Transport, Chain>,
  wallet: WalletClient<Transport, Chain, Account>,
): Promise<{ address: Address; deployed: boolean; txHash?: Hex }> {
  const runtime = await originalRuntime(publicClient);
  const r = await deployCreate2(publicClient, wallet, VALIDATOR_COPY_SALT, copierInitCode(runtime));
  const copy = await publicClient.getCode({ address: r.address });
  if (copy?.toLowerCase() !== runtime.toLowerCase())
    throw new Error('validator copy differs from the original');
  return r;
}
