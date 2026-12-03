import { p256 } from '@noble/curves/nist.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, type Client, concatHex, type Hex, hexToBigInt, padHex, toHex } from 'viem';
import { call } from 'viem/actions';
import { P256_PRECOMPILE } from './addresses';

/** RIP-7212 input: hash(32) || r(32) || s(32) || x(32) || y(32). */
export type P256Vector = { input: Hex; corrupted: Hex };

const word = (v: bigint): Hex => padHex(toHex(v), { size: 32 });

/** A fresh, valid P-256 vector plus the same vector with a flipped hash bit (must not verify). */
export function makeP256Vector(seed?: Uint8Array): P256Vector {
  const priv = seed ?? p256.utils.randomSecretKey();
  const pub = p256.getPublicKey(priv, false); // 0x04 || x || y
  const hash = sha256(new TextEncoder().encode(`zelto rip-7212 probe ${Date.now()}`));
  const sig = p256.Signature.fromBytes(p256.sign(hash, priv, { prehash: false }));
  const x = hexToBigInt(bytesToHex(pub.slice(1, 33)));
  const y = hexToBigInt(bytesToHex(pub.slice(33, 65)));
  const h = hexToBigInt(bytesToHex(hash));
  const input = concatHex([word(h), word(sig.r), word(sig.s), word(x), word(y)]);
  const corrupted = concatHex([word(h ^ 1n), word(sig.r), word(sig.s), word(x), word(y)]);
  return { input, corrupted };
}

export type P256ProbeResult = {
  /** True only if the precompile accepts a valid signature AND rejects a corrupted one. */
  present: boolean;
  validResult: Hex | undefined;
  corruptedResult: Hex | undefined;
};

const ONE = word(1n);

/**
 * Checks for the RIP-7212 precompile with two eth_calls. Per RIP-7212 a valid signature returns
 * uint256(1) and an invalid one returns empty data; a chain without the precompile returns empty for both.
 */
export async function probeRip7212(
  client: Client,
  vector: P256Vector = makeP256Vector(),
): Promise<P256ProbeResult> {
  const [valid, corrupted] = await Promise.all([
    call(client, { to: P256_PRECOMPILE, data: vector.input }),
    call(client, { to: P256_PRECOMPILE, data: vector.corrupted }),
  ]);
  const validResult = valid.data;
  const corruptedResult = corrupted.data;
  const present = validResult === ONE && (corruptedResult === undefined || corruptedResult !== ONE);
  return { present, validResult, corruptedResult };
}
