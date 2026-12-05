import { describe, expect, test } from 'bun:test';
import { p256 } from '@noble/curves/nist.js';
import { bytesToHex, type Hex, hexToBytes } from 'viem';
import { buildAssertion, newSoftPasskey, toSoftWebAuthnKey } from './softPasskey';
import {
  AssertionError,
  encodeWebAuthnSignature,
  parseDerSignature,
  type RawAssertion,
  type StoredPasskey,
  verifyAssertion,
} from './webauthn';

const ORIGIN = 'https://zelto.test';
function browserLike(challenge: Uint8Array) {
  const data = newSoftPasskey('zelto.test', ORIGIN);
  const a = buildAssertion(data, challenge, 1);
  const raw: RawAssertion = {
    credentialId: data.credentialId,
    authenticatorData: bytesToHex(a.authenticatorData),
    clientDataJSON: a.clientDataJSON,
    signature: bytesToHex(new p256.Signature(a.r, a.s).toBytes('der')),
  };
  const key = toSoftWebAuthnKey(data, () => true);
  const stored: StoredPasskey = {
    credentialId: data.credentialId,
    pubX: `0x${key.pubX.toString(16).padStart(64, '0')}` as Hex,
    pubY: `0x${key.pubY.toString(16).padStart(64, '0')}` as Hex,
    rpId: 'zelto.test',
  };
  return { data, a, raw, stored };
}

describe('webauthn', () => {
  const challenge = crypto.getRandomValues(new Uint8Array(32));

  test('a genuine assertion verifies; any mismatch is refused', () => {
    const { raw, stored } = browserLike(challenge);
    const ok = { challenge, origins: [ORIGIN] };
    expect(() => verifyAssertion(raw, stored, ok)).not.toThrow();
    const bad = (r: RawAssertion, k = stored, e = ok) =>
      expect(() => verifyAssertion(r, k, e)).toThrow(AssertionError);
    bad(raw, stored, { challenge: new Uint8Array(32), origins: [ORIGIN] });
    bad(raw, stored, { challenge, origins: ['https://evil.test'] });
    bad(raw, { ...stored, rpId: 'other.test' });
    bad(raw, { ...stored, pubX: browserLike(challenge).stored.pubX });
    const flags = hexToBytes(raw.authenticatorData);
    flags[32] = 0x01; // present, not verified
    bad({ ...raw, authenticatorData: bytesToHex(flags) });
    bad({ ...raw, clientDataJSON: raw.clientDataJSON.replace('webauthn.get', 'webauthn.create') });
  });

  test('the validator signature equals what the ZeroDev passkey path produces, with low s', async () => {
    const { data, raw } = browserLike(challenge);
    const sign = toSoftWebAuthnKey(data, () => true).signMessageCallback as NonNullable<
      ReturnType<typeof toSoftWebAuthnKey>['signMessageCallback']
    >;
    const viaSdk = await sign({ raw: challenge }, 'zelto.test', 46630, []);
    // the soft key counts signatures from 1, as buildAssertion(…, 1) did, so both sign the same bytes
    expect(encodeWebAuthnSignature(raw, true)).toBe(viaSdk as Hex);
    const n = BigInt('0xFFFFFFFF00000000FFFFFFFFFFFFFFFFBCE6FAADA7179E84F3B9CAC2FC632551');
    const { r, s } = parseDerSignature(raw.signature);
    const high = bytesToHex(new p256.Signature(r, n - s).toBytes('der'));
    expect(parseDerSignature(high).s).toBe(s);
  });
});
