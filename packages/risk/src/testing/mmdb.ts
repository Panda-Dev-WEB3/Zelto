/**
 * Writes a tiny MaxMind DB (IPv4, 24-bit records) mapping CIDR ranges to `{ country: { iso_code } }`, the shape of
 * DB-IP's Country Lite, so tests and the local end-to-end run never download the real database.
 * Format (https://maxmind.github.io/MaxMind-DB/): search tree, 16 zero bytes, data section, "\xAB\xCD\xEFMaxMind.com",
 * metadata map. A record equal to node_count means "not found"; a data pointer is node_count + 16 + offset.
 */
export type CountryRange = { cidr: string; country: string };

const utf8 = new TextEncoder();
const control = (type: number, size: number): number[] => {
  if (size >= 29) throw new Error('fixture MMDB writer: field too large');
  return type <= 7 ? [(type << 5) | size] : [size, type - 7]; // extended types: type bits 0, next byte type - 7
};
const str = (s: string): number[] => {
  const b = [...utf8.encode(s)];
  return [...control(2, b.length), ...b];
};
const u32 = (n: number): number[] => [
  ...control(6, 4),
  (n >>> 24) & 255,
  (n >>> 16) & 255,
  (n >>> 8) & 255,
  n & 255,
];
const map = (entries: [string, number[]][]): number[] => [
  ...control(7, entries.length),
  ...entries.flatMap(([k, v]) => [...str(k), ...v]),
];
const array = (items: number[][]): number[] => [...control(11, items.length), ...items.flat()];

type Rec = { node: number } | { data: number } | null;

/** buildEpoch default: 2026-12-01T00:00:00Z. */
export function countryMmdb(ranges: CountryRange[], buildEpoch = 1_796_083_200): Buffer {
  const data: number[] = [];
  const offsets = new Map<string, number>();
  const dataFor = (country: string) => {
    let at = offsets.get(country);
    if (at === undefined) {
      at = data.length;
      offsets.set(country, at);
      data.push(...map([['country', map([['iso_code', str(country)]])]]));
    }
    return at;
  };
  const nodes: [Rec, Rec][] = [[null, null]];
  for (const { cidr, country } of ranges) {
    const [ip = '', bits = ''] = cidr.split('/');
    const prefix = Number(bits);
    const value = ip.split('.').reduce((n, o) => n * 256 + Number(o), 0);
    let node = 0;
    for (let i = 0; i < prefix; i++) {
      const side: 0 | 1 = Math.floor(value / 2 ** (31 - i)) % 2 === 0 ? 0 : 1;
      const here = nodes[node] as [Rec, Rec];
      if (i === prefix - 1) {
        here[side] = { data: dataFor(country) };
        break;
      }
      const next = here[side];
      if (next && 'node' in next) {
        node = next.node;
      } else {
        nodes.push([null, null]);
        node = nodes.length - 1;
        here[side] = { node };
      }
    }
  }
  const count = nodes.length;
  const record = (r: Rec) => (r === null ? count : 'node' in r ? r.node : count + 16 + r.data);
  const tree = nodes.flatMap((pair) =>
    pair.flatMap((r) => {
      const v = record(r);
      return [(v >>> 16) & 255, (v >>> 8) & 255, v & 255];
    }),
  );
  const meta = map([
    ['node_count', u32(count)],
    ['record_size', u32(24)],
    ['ip_version', u32(4)],
    ['database_type', str('DBIP-Country-Lite')],
    ['languages', array([str('en')])],
    ['binary_format_major_version', u32(2)],
    ['binary_format_minor_version', u32(0)],
    ['build_epoch', u32(buildEpoch)],
    ['description', map([['en', str('Zelto test fixture')]])],
  ]);
  return Buffer.from([
    ...tree,
    ...new Array<number>(16).fill(0),
    ...data,
    0xab,
    0xcd,
    0xef,
    ...utf8.encode('MaxMind.com'),
    ...meta,
  ]);
}
