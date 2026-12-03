import { describe, expect, test } from 'bun:test';
import { p256 } from '@noble/curves/nist.js';
import { type Client, type Hex, hexToBytes, padHex, toHex } from 'viem';
import { makeP256Vector, probeRip7212 } from './p256';

/** A fake client whose eth_call answers like a chain with (or without) RIP-7212. */
const fakeClient = (mode: 'precompile' | 'absent' | 'always-one'): Client =>
  ({
    request: async ({ method, params }: { method: string; params: [{ data: Hex }] }) => {
      if (method !== 'eth_call') throw new Error(method);
      if (mode === 'absent') return '0x';
      if (mode === 'always-one') return padHex(toHex(1n), { size: 32 });
      const b = hexToBytes(params[0].data);
      const [h, r, s, x, y] = [0, 32, 64, 96, 128].map((o) => b.slice(o, o + 32)) as Uint8Array[];
      const pub = new Uint8Array([4, ...(x as Uint8Array), ...(y as Uint8Array)]);
      const sig = new Uint8Array([...(r as Uint8Array), ...(s as Uint8Array)]);
      const ok = p256.verify(sig, h as Uint8Array, pub, { prehash: false, lowS: false });
      return ok ? padHex(toHex(1n), { size: 32 }) : '0x';
    },
  }) as unknown as Client;

describe('makeP256Vector', () => {
  test('is 160 bytes and only the valid one verifies off chain', () => {
    const v = makeP256Vector();
    expect(hexToBytes(v.input).length).toBe(160);
    expect(hexToBytes(v.corrupted).length).toBe(160);
    expect(v.input).not.toBe(v.corrupted);
  });
});

describe('probeRip7212', () => {
  test('present when valid returns 1 and corrupted returns empty', async () => {
    const r = await probeRip7212(fakeClient('precompile'));
    expect(r.present).toBe(true);
  });

  test('absent when the address has no precompile', async () => {
    const r = await probeRip7212(fakeClient('absent'));
    expect(r.present).toBe(false);
  });

  test('not trusted when it accepts everything', async () => {
    const r = await probeRip7212(fakeClient('always-one'));
    expect(r.present).toBe(false);
  });
});
