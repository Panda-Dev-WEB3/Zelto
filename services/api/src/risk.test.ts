import { describe, expect, test } from 'bun:test';
import { capMessage, clientIp, PAUSED_MESSAGE, REGION_MESSAGE } from './risk';

const h = (ip?: string) => new Headers(ip === undefined ? {} : { 'x-real-ip': ip });

describe('client IP', () => {
  test('X-Real-IP only behind the trusted proxy, and only a well-formed IP', () => {
    expect(clientIp(h('203.0.113.7'), true)).toBe('203.0.113.7');
    expect(clientIp(h(' 2001:db8::1 '), true)).toBe('2001:db8::1');
    expect(clientIp(h('203.0.113.7'), false)).toBeNull();
    expect(clientIp(h('evil, 1.2.3.4'), true)).toBeNull();
    expect(clientIp(h(), true)).toBeNull();
  });
  test('the user-facing messages are the approved copy', () => {
    expect(PAUSED_MESSAGE).toBe('Reloads are paused on this account. Contact Zelto support.');
    expect(REGION_MESSAGE).toBe("Card ordering and reloads aren't available in your region.");
    expect(capMessage(250_000_000n)).toBe('You can reload $250.00 more today.');
  });
});
