/**
 * Real-passkey plumbing for the web app (M8a): the server builds an UNSIGNED UserOperation for a passkey account,
 * the browser checks it and signs its hash with WebAuthn, and the server turns the raw assertion into the
 * WebAuthn validator's signature.
 *
 * Measured against WebAuthn validator v0.0.3 (patched): the passkey signs the raw userOpHash as the challenge, and
 * the UserOperation signature is exactly
 *   abi.encode(bytes authenticatorData, string clientDataJSON, uint256 responseTypeLocation, uint256 r, uint256 s,
 *              bool usePrecompiled)
 * with s normalised to the low half (as @zerodev/webauthn-key does).
 */
import { p256 } from '@noble/curves/nist.js';
import { sha256 } from '@noble/hashes/sha2.js';
import type { WebAuthnKey } from '@zerodev/webauthn-key';
import {
  type Address,
  bytesToHex,
  type Chain,
  encodeAbiParameters,
  type Hex,
  hexToBytes,
  keccak256,
  type PublicClient,
  type Transport,
} from 'viem';
import { getUserOperationHash, type UserOperation } from 'viem/account-abstraction';
import { createPasskeyAccount, createSecondPasskeyAccount, ENTRYPOINT } from './account';
import { executeSingle } from './autoreload';
import { type Call, GAS } from './bundler';

const P256_N = BigInt('0xFFFFFFFF00000000FFFFFFFFFFFFFFFFBCE6FAADA7179E84F3B9CAC2FC632551');

/** What a browser returns from navigator.credentials.get, as sent to the API. */
export type RawAssertion = {
  credentialId: string; // base64url
  authenticatorData: Hex;
  clientDataJSON: string;
  signature: Hex; // DER, as WebAuthn returns it
};

export type StoredPasskey = { credentialId: string; pubX: Hex; pubY: Hex; rpId: string };

const b64urlToBytes = (s: string) => new Uint8Array(Buffer.from(s, 'base64url'));
const b64url = (b: Uint8Array) => Buffer.from(b).toString('base64url');

/** DER signature -> (r, s) with s in the low half (the on-chain verifier refuses malleable signatures). */
export function parseDerSignature(der: Hex): { r: bigint; s: bigint } {
  const sig = p256.Signature.fromBytes(hexToBytes(der), 'der');
  return { r: sig.r, s: sig.s > P256_N / 2n ? P256_N - sig.s : sig.s };
}

/** The WebAuthn validator signature for a browser assertion (UserOperation signature or ERC-1271 inner data). */
export function encodeWebAuthnSignature(a: RawAssertion, usePrecompiled: boolean): Hex {
  const { r, s } = parseDerSignature(a.signature);
  const responseTypeLocation = BigInt(a.clientDataJSON.lastIndexOf('"type":"webauthn.get"'));
  if (responseTypeLocation < 0n) throw new Error('clientDataJSON is not a webauthn.get response');
  return encodeAbiParameters(
    [
      { name: 'authenticatorData', type: 'bytes' },
      { name: 'clientDataJSON', type: 'string' },
      { name: 'responseTypeLocation', type: 'uint256' },
      { name: 'r', type: 'uint256' },
      { name: 's', type: 'uint256' },
      { name: 'usePrecompiled', type: 'bool' },
    ],
    [a.authenticatorData, a.clientDataJSON, responseTypeLocation, r, s, usePrecompiled],
  );
}

export class AssertionError extends Error {}

/**
 * Checks a WebAuthn assertion as a relying party: type, challenge, origin, rpId hash, user present + verified, and
 * the P-256 signature over authenticatorData || sha256(clientDataJSON) against the stored public key.
 */
export function verifyAssertion(
  a: RawAssertion,
  key: StoredPasskey,
  expect: { challenge: Uint8Array; origins: readonly string[] },
): void {
  let client: { type?: string; challenge?: string; origin?: string };
  try {
    client = JSON.parse(a.clientDataJSON);
  } catch {
    throw new AssertionError('clientDataJSON is not JSON');
  }
  if (client.type !== 'webauthn.get') throw new AssertionError('not an assertion');
  if (client.challenge !== b64url(expect.challenge)) throw new AssertionError('challenge mismatch');
  if (!client.origin || !expect.origins.includes(client.origin))
    throw new AssertionError('origin not allowed');
  const auth = hexToBytes(a.authenticatorData);
  if (auth.length < 37) throw new AssertionError('authenticatorData too short');
  if (bytesToHex(auth.slice(0, 32)) !== bytesToHex(sha256(new TextEncoder().encode(key.rpId))))
    throw new AssertionError('rpId mismatch');
  const flags = auth[32] as number;
  if ((flags & 0x01) === 0 || (flags & 0x04) === 0) throw new AssertionError('user not present and verified');
  const signed = new Uint8Array([...auth, ...sha256(new TextEncoder().encode(a.clientDataJSON))]);
  const pub = new Uint8Array([
    0x04,
    ...hexToBytes(key.pubX, { size: 32 }),
    ...hexToBytes(key.pubY, { size: 32 }),
  ]);
  const sig = p256.Signature.fromBytes(hexToBytes(a.signature), 'der');
  if (!p256.verify(sig.toBytes('compact'), signed, pub, { prehash: true, lowS: false }))
    throw new AssertionError('bad signature');
}

/** A WebAuthnKey for a stored passkey that can build (never sign) UserOperations. */
export function verifyOnlyWebAuthnKey(key: StoredPasskey, usePrecompiled: boolean): WebAuthnKey {
  const callback = (async () => {
    throw new Error('the server never signs: the browser signs with the passkey');
  }) as unknown as WebAuthnKey['signMessageCallback'];
  Object.defineProperty(callback, 'usePrecompiled', { value: () => usePrecompiled });
  return {
    pubX: BigInt(key.pubX),
    pubY: BigInt(key.pubY),
    authenticatorId: key.credentialId,
    authenticatorIdHash: keccak256(b64urlToBytes(key.credentialId)),
    rpID: key.rpId,
    signMessageCallback: callback,
  };
}

/** The counterfactual Zelto account address of a passkey (same derivation as createPasskeyAccount). */
export async function passkeyAccountAddress(
  client: PublicClient<Transport, Chain>,
  key: StoredPasskey,
): Promise<Address> {
  return (await createPasskeyAccount(client, verifyOnlyWebAuthnKey(key, true))).address;
}

/**
 * An unsigned v0.7 UserOperation for `calls` from the passkey account at `address`, and its hash.
 * `opts.validator` (the validator copy) builds it for a second passkey: a non-root nonce key for that validator.
 */
export async function buildUnsignedUserOp(
  client: PublicClient<Transport, Chain>,
  key: StoredPasskey,
  address: Address,
  calls: readonly Call[],
  opts: { callGasLimit?: bigint; validator?: Address } = {},
): Promise<{ op: UserOperation<'0.7'>; userOpHash: Hex }> {
  const webAuthnKey = verifyOnlyWebAuthnKey(key, true);
  const account = opts.validator
    ? await createSecondPasskeyAccount(client, webAuthnKey, address, opts.validator)
    : await createPasskeyAccount(client, webAuthnKey, 0n, address);
  const deployed = await account.isDeployed();
  const [nonce, callData, fees] = await Promise.all([
    account.getNonce(),
    // A lone self-call is wrapped in `execute` (the SDK would send it bare): a second passkey may only call `execute`.
    calls.length === 1 && calls[0]?.to.toLowerCase() === address.toLowerCase()
      ? executeSingle(address, calls[0].value ?? 0n, calls[0].data ?? '0x')
      : account.encodeCalls(calls),
    client.estimateFeesPerGas(),
  ]);
  const factoryArgs = deployed ? {} : await account.getFactoryArgs();
  const op: UserOperation<'0.7'> = {
    sender: address,
    nonce,
    ...(factoryArgs.factory ? { factory: factoryArgs.factory, factoryData: factoryArgs.factoryData } : {}),
    callData,
    callGasLimit: opts.callGasLimit ?? GAS.call * BigInt(Math.max(1, calls.length)),
    verificationGasLimit: deployed ? GAS.verification : GAS.verificationDeploy,
    preVerificationGas: GAS.preVerification,
    maxFeePerGas: fees.maxFeePerGas,
    maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
    signature: '0x',
  };
  const userOpHash = getUserOperationHash({
    userOperation: op,
    entryPointAddress: ENTRYPOINT.address,
    entryPointVersion: '0.7',
    chainId: client.chain.id,
  });
  return { op, userOpHash };
}

/** JSON form of a UserOperation (bigints as decimal strings) and back. */
export const userOpToJson = (op: UserOperation<'0.7'>): Record<string, string> =>
  Object.fromEntries(
    Object.entries(op)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => [k, typeof v === 'bigint' ? v.toString() : String(v)]),
  );

const BIG = [
  'nonce',
  'callGasLimit',
  'verificationGasLimit',
  'preVerificationGas',
  'maxFeePerGas',
  'maxPriorityFeePerGas',
  'paymasterVerificationGasLimit',
  'paymasterPostOpGasLimit',
];
export const userOpFromJson = (j: Record<string, string>): UserOperation<'0.7'> =>
  Object.fromEntries(Object.entries(j).map(([k, v]) => [k, BIG.includes(k) ? BigInt(v) : v])) as never;
