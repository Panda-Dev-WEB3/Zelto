/**
 * Browser WebAuthn for Zelto: create a passkey (ES256, discoverable, user verification required) and sign a
 * challenge with it. Returns raw parts; the API verifies them and builds the validator signature.
 */
import { bytesToHex, type Hex } from 'viem';
import { b64url, fromB64url } from './b64';

export type NewPasskey = { credentialId: string; pubX: Hex; pubY: Hex };
export type Assertion = {
  credentialId: string;
  authenticatorData: Hex;
  clientDataJSON: string;
  signature: Hex;
};

/** P-256 public key from a SubjectPublicKeyInfo (getPublicKey()): the last 65 bytes are 04 || x || y. */
export function p256FromSpki(spki: Uint8Array): { pubX: Hex; pubY: Hex } {
  const point = spki.slice(spki.length - 65);
  if (point[0] !== 0x04 || spki.length < 65) throw new Error('not an uncompressed P-256 key');
  return { pubX: bytesToHex(point.slice(1, 33)), pubY: bytesToHex(point.slice(33, 65)) };
}

export async function createPasskey(p: {
  rpId: string;
  rpName: string;
  userName: string;
}): Promise<NewPasskey> {
  const cred = (await navigator.credentials.create({
    publicKey: {
      challenge: crypto.getRandomValues(new Uint8Array(32)),
      rp: { id: p.rpId, name: p.rpName },
      user: { id: crypto.getRandomValues(new Uint8Array(16)), name: p.userName, displayName: p.userName },
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }], // ES256: what the on-chain verifier checks
      authenticatorSelection: {
        residentKey: 'required',
        requireResidentKey: true,
        userVerification: 'required',
      },
      attestation: 'none',
      timeout: 120_000,
    },
  })) as PublicKeyCredential | null;
  if (!cred) throw new Error('No passkey was created.');
  const res = cred.response as AuthenticatorAttestationResponse;
  if (res.getPublicKeyAlgorithm?.() !== -7) throw new Error('This passkey does not use P-256 (ES256).');
  const spki = res.getPublicKey?.();
  if (!spki) throw new Error('This browser cannot read the passkey public key.');
  return { credentialId: b64url(new Uint8Array(cred.rawId)), ...p256FromSpki(new Uint8Array(spki)) };
}

/** Signs `challenge` (raw bytes) with a passkey; `credentialIds` empty = let the user pick (discoverable). */
export async function signWithPasskey(p: {
  rpId: string;
  challenge: Uint8Array<ArrayBuffer>;
  credentialIds?: string[];
}): Promise<Assertion> {
  const cred = (await navigator.credentials.get({
    publicKey: {
      challenge: p.challenge,
      rpId: p.rpId,
      userVerification: 'required',
      allowCredentials: (p.credentialIds ?? []).map((id) => ({ type: 'public-key', id: fromB64url(id) })),
      timeout: 120_000,
    },
  })) as PublicKeyCredential | null;
  if (!cred) throw new Error('The passkey prompt was dismissed.');
  const res = cred.response as AuthenticatorAssertionResponse;
  return {
    credentialId: b64url(new Uint8Array(cred.rawId)),
    authenticatorData: bytesToHex(new Uint8Array(res.authenticatorData)),
    clientDataJSON: new TextDecoder().decode(res.clientDataJSON),
    signature: bytesToHex(new Uint8Array(res.signature)),
  };
}
