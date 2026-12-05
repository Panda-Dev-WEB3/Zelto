/**
 * Card details (PAN, expiry, CVV) travel encrypted to a key that never leaves this device (spec §2):
 * ECDH P-256 (device key, non-extractable private half, kept in IndexedDB) + HKDF-SHA256 + AES-256-GCM.
 * `sealForDevice` runs on the server (Bun WebCrypto), `openFromServer` in the browser.
 */
import { b64url, fromB64url } from './b64';

const INFO = new TextEncoder().encode('zelto-card-secrets-v1');
export type Sealed = { epk: string; iv: string; ct: string }; // base64url

async function aesKey(priv: CryptoKey, peerRaw: Uint8Array<ArrayBuffer>, salt: Uint8Array<ArrayBuffer>) {
  const peer = await crypto.subtle.importKey(
    'raw',
    peerRaw,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    [],
  );
  const bits = await crypto.subtle.deriveBits({ name: 'ECDH', public: peer }, priv, 256);
  const hkdf = await crypto.subtle.importKey('raw', bits, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt, info: INFO },
    hkdf,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

/** A fresh device key pair (private half not extractable). */
export async function newDeviceKey(): Promise<CryptoKeyPair> {
  return crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
}

export async function devicePublicKey(pair: CryptoKeyPair): Promise<string> {
  return b64url(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)));
}

/** Server: encrypt `plaintext` to the device's public key (uncompressed P-256 point, base64url). */
export async function sealForDevice(devicePub: string, plaintext: string): Promise<Sealed> {
  const peer = fromB64url(devicePub);
  if (peer.length !== 65 || peer[0] !== 0x04)
    throw new Error('device key must be an uncompressed P-256 point');
  const eph = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const epk = new Uint8Array(await crypto.subtle.exportKey('raw', eph.publicKey));
  const key = await aesKey(eph.privateKey, peer, epk);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: epk },
      key,
      new TextEncoder().encode(plaintext),
    ),
  );
  return { epk: b64url(epk), iv: b64url(iv), ct: b64url(ct) };
}

/** Browser: decrypt with the device key. */
export async function openFromServer(pair: CryptoKeyPair, s: Sealed): Promise<string> {
  const epk = fromB64url(s.epk);
  const key = await aesKey(pair.privateKey, epk, epk);
  const pt = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: fromB64url(s.iv), additionalData: epk },
    key,
    fromB64url(s.ct),
  );
  return new TextDecoder().decode(pt);
}

/** The device key, created once and kept in IndexedDB (CryptoKey objects are stored, never their bytes). */
export async function loadDeviceKey(): Promise<CryptoKeyPair> {
  const db = await new Promise<IDBDatabase>((res, rej) => {
    const r = indexedDB.open('zelto', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('keys');
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  const get = () =>
    new Promise<CryptoKeyPair | undefined>((res, rej) => {
      const r = db.transaction('keys').objectStore('keys').get('device');
      r.onsuccess = () => res(r.result as CryptoKeyPair | undefined);
      r.onerror = () => rej(r.error);
    });
  const existing = await get();
  if (existing) return existing;
  const pair = await newDeviceKey();
  await new Promise<void>((res, rej) => {
    const tx = db.transaction('keys', 'readwrite');
    tx.objectStore('keys').put(pair, 'device');
    tx.oncomplete = () => res();
    tx.onerror = () => rej(tx.error);
  });
  return pair;
}
