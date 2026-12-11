import { describe, expect, test } from 'bun:test';
import {
  capLeftOf,
  DEFAULT_BLOCKED,
  escrowDay,
  formatUsd,
  geoFromBuffer,
  isBlocked,
  NEW_ACCOUNT_DAY_CAP,
  newAccountLeft,
  normalizeAddress,
  parseBlocked,
  parseExploits,
  parseSdnXml,
} from './index';
import { countryMmdb } from './testing/mmdb';

const A = `0x${'ab'.repeat(20)}`;
const B = `0x${'00'.repeat(19)}aa`;

const SDN = `<?xml version="1.0" standalone="yes"?>
<sdnList xmlns="https://tempuri.org/sdnList.xsd">
  <publshInformation><Publish_Date>12/09/2026</Publish_Date><Record_Count>2</Record_Count></publshInformation>
  <sdnEntry>
    <uid>1001</uid><lastName>EXAMPLE MIXER</lastName><sdnType>Entity</sdnType>
    <idList>
      <id><uid>9001</uid><idType>Digital Currency Address - ETH</idType><idNumber>0x${'AB'.repeat(20)}</idNumber></id>
      <id><uid>9002</uid><idType>Digital Currency Address - XBT</idType><idNumber>bc1qexampleexample</idNumber></id>
      <id><uid>9003</uid><idType>Digital Currency Address - USDT</idType><idNumber>${B}</idNumber></id>
      <id><uid>9004</uid><idType>Digital Currency Address - TRX</idType><idNumber>TXexampleTron0000000000000000000</idNumber></id>
      <id><uid>9005</uid><idType>Passport</idType><idNumber>0x${'11'.repeat(20)}</idNumber></id>
    </idList>
  </sdnEntry>
  <sdnEntry>
    <uid>1002</uid><lastName>SMITH &amp; CO</lastName>
    <idList><id><uid>9006</uid><idType>Digital Currency Address - ETH</idType><idNumber>${A}</idNumber></id></idList>
  </sdnEntry>
</sdnList>`;

describe('lists', () => {
  test('SDN XML: every 0x+40-hex digital currency address, lowercased, once', () => {
    expect(parseSdnXml(SDN)).toEqual([
      { address: A, label: 'OFAC SDN: EXAMPLE MIXER (Digital Currency Address - ETH)' },
      { address: B, label: 'OFAC SDN: EXAMPLE MIXER (Digital Currency Address - USDT)' },
    ]);
    expect(parseSdnXml('<html>maintenance</html>')).toEqual([]);
  });

  test('exploits.json entries need an address, a label and an https source', () => {
    expect(
      parseExploits([
        { address: A.toUpperCase().replace('0X', '0x'), label: 'Hack', source_url: 'https://example.org/pm' },
      ]),
    ).toEqual([{ address: A, label: 'Hack', source_url: 'https://example.org/pm' }]);
    expect(parseExploits([])).toEqual([]);
    expect(() => parseExploits({})).toThrow('exploits.json must be an array');
    expect(() => parseExploits([{ address: '0x12', label: 'x', source_url: 'https://e.org' }])).toThrow(
      /entry 0/,
    );
    expect(() => parseExploits([{ address: A, label: 'x', source_url: 'http://e.org' }])).toThrow(/entry 0/);
    expect(normalizeAddress(` ${A.toUpperCase().replace('0X', '0x')} `)).toBe(A);
    expect(normalizeAddress('nope')).toBeNull();
  });
});

describe('geo', () => {
  const geo = geoFromBuffer(
    countryMmdb([
      { cidr: '203.0.113.0/24', country: 'IR' },
      { cidr: '198.51.100.0/24', country: 'US' },
    ]),
  );
  test('country of an IP from the MMDB; unknown or unplaceable IPs are null', () => {
    expect(geo.country('203.0.113.7')).toBe('IR');
    expect(geo.country('198.51.100.200')).toBe('US');
    expect(geo.country('192.0.2.1')).toBeNull();
    expect(geo.country('::1')).toBeNull(); // IPv6 against an IPv4 database
    expect(geo.country('not an ip')).toBeNull();
    expect(geo.country(null)).toBeNull();
    expect(geo.builtAt.toISOString().slice(0, 7)).toBe('2026-12');
  });
  test('blocked countries: default list, overrides, unknown allowed', () => {
    expect([...parseBlocked()].sort()).toEqual(['BY', 'CU', 'IR', 'KP', 'RU', 'SY']);
    expect(DEFAULT_BLOCKED).toBe('CU,IR,KP,SY,RU,BY');
    const set = parseBlocked(' ir, us ');
    expect([...set].sort()).toEqual(['IR', 'US']);
    expect(isBlocked(set, 'IR')).toBe(true);
    expect(isBlocked(set, 'FR')).toBe(false);
    expect(isBlocked(set, null)).toBe(false);
    expect(isBlocked(set, 'ir')).toBe(true);
  });
  test('blocked countries: whitespace around commas is fine; an empty or malformed list throws', () => {
    expect([...parseBlocked('IR , us,\tKP')].sort()).toEqual(['IR', 'KP', 'US']);
    for (const bad of ['', '  ', ',', 'IR,,US', 'IR,USA', 'IR,U', 'IR;US', 'I1', ' ir, us ,, '])
      expect(() => parseBlocked(bad)).toThrow(/RISK_BLOCKED_COUNTRIES/);
  });
});

describe('caps', () => {
  const created = new Date('2026-12-08T09:00:00Z');
  test('new-account cap: $250 minus today for 7 days, then none', () => {
    expect(newAccountLeft(created, new Date('2026-12-10T12:00:00Z'), 100_000_000n)).toBe(
      NEW_ACCOUNT_DAY_CAP - 100_000_000n,
    );
    expect(newAccountLeft(created, new Date('2026-12-10T12:00:00Z'), 300_000_000n)).toBe(-50_000_000n);
    expect(newAccountLeft(created, new Date('2026-12-15T08:59:59Z'), 0n)).toBe(NEW_ACCOUNT_DAY_CAP);
    expect(newAccountLeft(created, new Date('2026-12-15T09:00:00Z'), 0n)).toBeNull();
  });
  test('capLeft = min(escrow day left, new-account left), never below zero', () => {
    expect(capLeftOf(1_000_000_000n, 250_000_000n)).toBe(250_000_000n);
    expect(capLeftOf(100_000_000n, 250_000_000n)).toBe(100_000_000n);
    expect(capLeftOf(100_000_000n, null)).toBe(100_000_000n);
    expect(capLeftOf(-5n, null)).toBe(0n);
    expect(capLeftOf(100_000_000n, -1n)).toBe(0n);
  });
  test('escrow day and dollar formatting', () => {
    expect(escrowDay(new Date('1970-01-02T00:00:00Z'))).toBe(1n);
    expect(formatUsd(250_000_000n)).toBe('250.00');
    expect(formatUsd(1_234_567n)).toBe('1.23');
    expect(formatUsd(0n)).toBe('0.00');
  });
});
