import { describe, expect, test } from 'bun:test';
import { p256 } from '@noble/curves/nist.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { decodeAbiParameters, hexToBytes, keccak256 } from 'viem';
import { b64url, buildAssertion, newSoftPasskey, toSoftWebAuthnKey } from './softPasskey';

const N = p256.Point.CURVE().n;
const SIG_PARAMS = [
  { name: 'authenticatorData', type: 'bytes' },
  { name: 'clientDataJSON', type: 'string' },
  { name: 'responseTypeLocation', type: 'uint256' },
  { name: 'r', type: 'uint256' },
  { name: 's', type: 'uint256' },
  { name: 'usePrecompiled', type: 'bool' },
] as const;

describe('buildAssertion', () => {
  const pk = newSoftPasskey();
  const challenge = crypto.getRandomValues(new Uint8Array(32));
  const a = buildAssertion(pk, challenge, 7);

  test('authenticatorData = sha256(rpId) || UP|UV || counter', () => {
    expect(a.authenticatorData.slice(0, 32)).toEqual(sha256(new TextEncoder().encode(pk.rpId)));
    expect(a.authenticatorData[32]).toBe(0x05);
    expect(new DataView(a.authenticatorData.buffer).getUint32(33)).toBe(7);
  });

  test('clientDataJSON carries the base64url challenge and origin', () => {
    const c = JSON.parse(a.clientDataJSON);
    expect(c).toEqual({
      type: 'webauthn.get',
      challenge: b64url(challenge),
      origin: pk.origin,
      crossOrigin: false,
    });
  });

  test('signature verifies over sha256(authData || sha256(clientDataJSON)) and is low-s', () => {
    const pub = p256.getPublicKey(hexToBytes(pk.privateKey), false);
    const sig = new p256.Signature(a.r, a.s).toBytes();
    expect(p256.verify(sig, a.signed, pub, { prehash: true })).toBe(true);
    expect(a.s <= N / 2n).toBe(true);
  });
});

describe('toSoftWebAuthnKey', () => {
  test('encodes the validator signature with the probe-driven precompile flag', async () => {
    const pk = newSoftPasskey();
    const key = toSoftWebAuthnKey(pk, (id) => id === 46630);
    const hash = `0x${'ab'.repeat(32)}` as const;
    const cb = key.signMessageCallback;
    if (!cb) throw new Error('no callback');

    const [authData, clientDataJSON, typeLoc, r, s, usePre] = decodeAbiParameters(
      SIG_PARAMS,
      await cb({ raw: hash }, pk.rpId, 46630),
    );
    expect(usePre).toBe(true);
    expect(clientDataJSON.slice(Number(typeLoc)).startsWith('"type":"webauthn.get"')).toBe(true);
    expect(JSON.parse(clientDataJSON).challenge).toBe(b64url(hexToBytes(hash)));

    const signed = new Uint8Array([
      ...hexToBytes(authData),
      ...sha256(new TextEncoder().encode(clientDataJSON)),
    ]);
    const pub = new Uint8Array([
      4,
      ...hexToBytes(`0x${key.pubX.toString(16).padStart(64, '0')}`),
      ...hexToBytes(`0x${key.pubY.toString(16).padStart(64, '0')}`),
    ]);
    expect(p256.verify(new p256.Signature(r, s).toBytes(), signed, pub, { prehash: true })).toBe(true);

    const [, , , , , usePreOther] = decodeAbiParameters(SIG_PARAMS, await cb({ raw: hash }, pk.rpId, 31337));
    expect(usePreOther).toBe(false);
    expect(cb.usePrecompiled?.(46630)).toBe(true);
  });

  test('authenticatorIdHash is keccak256 of the raw credential id', () => {
    const pk = newSoftPasskey();
    const key = toSoftWebAuthnKey(pk, () => false);
    expect(key.authenticatorIdHash).toBe(
      keccak256(new Uint8Array(Buffer.from(pk.credentialId, 'base64url'))),
    );
  });
});
