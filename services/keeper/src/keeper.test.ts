import { describe, expect, test } from 'bun:test';
import { size } from 'viem';
import { deriveSessionKey, permissionIdFor } from './keeper';

const SECRET = new Uint8Array(32).fill(7);
const A = '0x00000000000000000000000000000000000a11ce';
const B = '0x0000000000000000000000000000000000000b0b';

describe('session keys', () => {
  test('deterministic per (secret, account, nonce), distinct otherwise', () => {
    const k = deriveSessionKey(SECRET, A, 1).address;
    expect(deriveSessionKey(SECRET, A, 1).address).toBe(k);
    expect(deriveSessionKey(SECRET, A.toUpperCase().replace('0X', '0x') as `0x${string}`, 1).address).toBe(k);
    expect(deriveSessionKey(SECRET, A, 2).address).not.toBe(k); // rotation
    expect(deriveSessionKey(SECRET, B, 1).address).not.toBe(k);
    expect(deriveSessionKey(new Uint8Array(32).fill(8), A, 1).address).not.toBe(k);
  });

  test('refuses a short secret', () => {
    expect(() => deriveSessionKey(new Uint8Array(16), A, 1)).toThrow('at least 32 bytes');
  });

  test('permission ids are 4 bytes and differ per account and nonce', () => {
    const id = permissionIdFor(A, 1);
    expect(size(id)).toBe(4);
    expect(permissionIdFor(A, 2)).not.toBe(id);
    expect(permissionIdFor(B, 1)).not.toBe(id);
  });
});
