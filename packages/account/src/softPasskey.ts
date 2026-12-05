import { p256 } from '@noble/curves/nist.js';
import { sha256 } from '@noble/hashes/sha2.js';
import type { WebAuthnKey, WebAuthnSignMessageCallback } from '@zerodev/webauthn-key';
import {
  bytesToHex,
  encodeAbiParameters,
  type Hex,
  hexToBigInt,
  hexToBytes,
  keccak256,
  type SignableMessage,
  toBytes,
} from 'viem';

/**
 * A software WebAuthn authenticator (P-256 key in memory) that produces the same assertion format a real
 * passkey does. Used for headless tests and testnet scripts only. Real users sign with a device passkey.
 */
export type SoftPasskeyData = {
  /** P-256 private key, 32 bytes hex. Never use a software passkey for real funds. */
  privateKey: Hex;
  /** Credential id, base64url. */
  credentialId: string;
  rpId: string;
  origin: string;
};

export const b64url = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64url');

/** authenticatorData flags: UP (user present, 0x01) | UV (user verified, 0x04). */
const FLAGS_UP_UV = 0x05;

export function newSoftPasskey(rpId = 'zelto.test', origin = `https://${rpId}`): SoftPasskeyData {
  return {
    privateKey: bytesToHex(p256.utils.randomSecretKey()),
    credentialId: b64url(crypto.getRandomValues(new Uint8Array(16))),
    rpId,
    origin,
  };
}

/** The raw bytes a WebAuthn assertion signs over for `challenge`, plus its parts. */
export function buildAssertion(data: SoftPasskeyData, challenge: Uint8Array, signCount = 0) {
  const rpIdHash = sha256(new TextEncoder().encode(data.rpId));
  const authenticatorData = new Uint8Array(37);
  authenticatorData.set(rpIdHash, 0);
  authenticatorData[32] = FLAGS_UP_UV;
  new DataView(authenticatorData.buffer).setUint32(33, signCount);

  const clientDataJSON = JSON.stringify({
    type: 'webauthn.get',
    challenge: b64url(challenge),
    origin: data.origin,
    crossOrigin: false,
  });
  const signed = new Uint8Array([...authenticatorData, ...sha256(new TextEncoder().encode(clientDataJSON))]);
  // prehash: true signs sha256(signed), exactly as an authenticator does. lowS is noble's default.
  const sig = p256.Signature.fromBytes(p256.sign(signed, hexToBytes(data.privateKey), { prehash: true }));
  return { authenticatorData, clientDataJSON, signed, r: sig.r, s: sig.s };
}

const messageBytes = (message: SignableMessage): Uint8Array => {
  if (typeof message === 'string') return toBytes(message);
  return typeof message.raw === 'string' ? hexToBytes(message.raw) : message.raw;
};

/**
 * Wraps a software passkey as a ZeroDev WebAuthnKey. `usePrecompiled(chainId)` decides whether the on-chain
 * validator uses the RIP-7212 precompile or its Solidity P-256 fallback. Set it from `probeRip7212`, not from
 * a hardcoded chain list.
 */
export function toSoftWebAuthnKey(
  data: SoftPasskeyData,
  usePrecompiled: (chainId: number) => boolean,
): WebAuthnKey {
  const pub = p256.getPublicKey(hexToBytes(data.privateKey), false);
  let signCount = 0;

  const callback = (async (message: SignableMessage, _rpId: string, chainId: number) => {
    signCount += 1;
    const a = buildAssertion(data, messageBytes(message), signCount);
    const responseTypeLocation = BigInt(a.clientDataJSON.lastIndexOf('"type":"webauthn.get"'));
    return encodeAbiParameters(
      [
        { name: 'authenticatorData', type: 'bytes' },
        { name: 'clientDataJSON', type: 'string' },
        { name: 'responseTypeLocation', type: 'uint256' },
        { name: 'r', type: 'uint256' },
        { name: 's', type: 'uint256' },
        { name: 'usePrecompiled', type: 'bool' },
      ],
      [
        bytesToHex(a.authenticatorData),
        a.clientDataJSON,
        responseTypeLocation,
        a.r,
        a.s,
        usePrecompiled(chainId),
      ],
    );
  }) as WebAuthnSignMessageCallback;
  Object.defineProperty(callback, 'usePrecompiled', { value: usePrecompiled });

  return {
    pubX: hexToBigInt(bytesToHex(pub.slice(1, 33))),
    pubY: hexToBigInt(bytesToHex(pub.slice(33, 65))),
    authenticatorId: data.credentialId,
    // Same derivation as @zerodev/webauthn-key: keccak256 of the raw credential id bytes.
    authenticatorIdHash: keccak256(new Uint8Array(Buffer.from(data.credentialId, 'base64url'))),
    rpID: data.rpId,
    signMessageCallback: callback,
  };
}

/** A browser-shaped assertion (DER signature, as navigator.credentials.get returns it) from a software passkey. */
export function softAssertion(data: SoftPasskeyData, challenge: Uint8Array, signCount = 1) {
  const a = buildAssertion(data, challenge, signCount);
  return {
    credentialId: data.credentialId,
    authenticatorData: bytesToHex(a.authenticatorData),
    clientDataJSON: a.clientDataJSON,
    signature: bytesToHex(new p256.Signature(a.r, a.s).toBytes('der')),
  };
}
