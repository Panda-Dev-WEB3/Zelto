/**
 * Screening list formats: Treasury's SDN.XML (OFAC) and Zelto's own exploits.json. Parsing is tolerant: any element
 * prefix, any order; an address counts when its ID type mentions "Digital Currency Address" and it is 0x + 40 hex
 * (ETH, USDT, USDC, ARB, ... all share the EVM format).
 */
export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
export type ListEntry = { address: string; label: string };
export type ExploitEntry = { address: string; label: string; source_url: string };

export const OFAC_SDN_URL =
  'https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/SDN.XML';

const EVM = /^0x[0-9a-fA-F]{40}$/;
export function normalizeAddress(a: string): string | null {
  const v = a.trim();
  return EVM.test(v) ? v.toLowerCase() : null;
}

const decodeXml = (s: string) =>
  s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
const tag = (s: string, name: string) =>
  s.match(new RegExp(`<(?:\\w+:)?${name}>([^<]*)</(?:\\w+:)?${name}>`))?.[1]?.trim();

export function parseSdnXml(xml: string): ListEntry[] {
  const out = new Map<string, string>();
  for (const entry of xml.matchAll(/<(?:\w+:)?sdnEntry>([\s\S]*?)<\/(?:\w+:)?sdnEntry>/g)) {
    const body = entry[1] ?? '';
    const name = decodeXml(tag(body, 'lastName') ?? `uid ${tag(body, 'uid') ?? '?'}`);
    for (const id of body.matchAll(/<(?:\w+:)?id>([\s\S]*?)<\/(?:\w+:)?id>/g)) {
      const type = decodeXml(tag(id[1] ?? '', 'idType') ?? '');
      if (!type.includes('Digital Currency Address')) continue;
      const address = normalizeAddress(decodeXml(tag(id[1] ?? '', 'idNumber') ?? ''));
      if (address && !out.has(address)) out.set(address, `OFAC SDN: ${name} (${type})`);
    }
  }
  return [...out].map(([address, label]) => ({ address, label }));
}

export function parseExploits(json: unknown): ExploitEntry[] {
  if (!Array.isArray(json)) throw new Error('exploits.json must be an array');
  return json.map((e, i) => {
    const x = (e ?? {}) as Record<string, unknown>;
    const address = typeof x.address === 'string' ? normalizeAddress(x.address) : null;
    const label = typeof x.label === 'string' ? x.label.trim() : '';
    const source = typeof x.source_url === 'string' ? x.source_url.trim() : '';
    if (!address || !label || !source.startsWith('https://'))
      throw new Error(`exploits.json entry ${i}: needs a 0x address, a label and an https source_url`);
    return { address, label, source_url: source };
  });
}
