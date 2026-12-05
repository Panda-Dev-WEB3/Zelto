/**
 * Monthly statements (M8b): activity rows for one UTC month -> lines and totals -> CSV or an A4 PDF (pdf-lib,
 * standard Helvetica, no external assets). Pure: the router fetches the rows.
 *
 * There is no running balance on purpose: USDC sent to the account from outside Zelto is not tracked, so a
 * balance built from Zelto's records alone would be wrong.
 */
import { PDFDocument, type PDFFont, type PDFPage, rgb, StandardFonts } from 'pdf-lib';

/** An activity item as `account.history` returns it. */
export type ActivityItem = {
  id: string;
  type: 'reload' | 'cashback' | 'card' | 'paid' | 'received';
  at: string;
  status: string;
  /** Signed dollars, as a decimal string (6 decimals max). */
  amount: string;
  fee: string;
  merchant?: string | null;
  kind?: string;
  counterparty?: number | null;
  auto?: boolean;
};

export type StatementMeta = {
  month: string; // YYYY-MM
  address: string;
  number: number | null;
  testnet: boolean;
  generatedAt: Date;
};

export type StatementLine = {
  date: string;
  type: string;
  description: string;
  status: string;
  amount: number;
  fee: number;
};
export type StatementTotals = {
  reloads: number;
  reloadFees: number;
  refundedReloads: number;
  cardSpend: number;
  cardRefunds: number;
  cashback: number;
  paid: number;
  received: number;
};

const CARD_SPEND = ['purchase'];
const CARD_REFUND = ['refund', 'reversal'];
const num = (s: string) => Number.parseFloat(s);
const fmtNumber = (n: number) => `${String(n).slice(0, 4)} ${String(n).slice(4)}`;
export const money = (v: number) => `${v < 0 ? '-' : ''}$${Math.abs(v).toFixed(2)}`;

/** First instant of `month` and of the month after, in UTC. */
export function monthRange(month: string): { from: Date; to: Date } {
  const m = /^(\d{4})-(\d{2})$/.exec(month);
  if (!m) throw new Error('month must be YYYY-MM');
  const y = Number(m[1]);
  const mo = Number(m[2]);
  if (mo < 1 || mo > 12) throw new Error('month must be YYYY-MM');
  return { from: new Date(Date.UTC(y, mo - 1, 1)), to: new Date(Date.UTC(y, mo, 1)) };
}

function lineOf(i: ActivityItem): StatementLine | null {
  const date = i.at.slice(0, 10);
  const amount = num(i.amount);
  const fee = num(i.fee);
  switch (i.type) {
    case 'reload':
      return {
        date,
        type: i.status === 'refunded' ? 'Reload refunded' : i.auto ? 'Auto-reload' : 'Card reload',
        description: i.status === 'refunded' ? 'Returned to your USDC balance' : 'USDC to your card',
        status: i.status,
        amount,
        fee,
      };
    case 'cashback':
      return {
        date,
        type: 'Cashback',
        description: 'Weekly cashback claimed',
        status: i.status,
        amount,
        fee: 0,
      };
    case 'paid':
      return {
        date,
        type: 'Payment sent',
        description: i.counterparty ? `To Zelto ${fmtNumber(i.counterparty)}` : 'To a Zelto account',
        status: i.status,
        amount,
        fee: 0,
      };
    case 'received':
      return {
        date,
        type: 'Payment received',
        description: i.counterparty ? `From Zelto ${fmtNumber(i.counterparty)}` : 'From a Zelto account',
        status: i.status,
        amount,
        fee: 0,
      };
    case 'card': {
      const k = i.kind ?? '';
      if (!CARD_SPEND.includes(k) && !CARD_REFUND.includes(k)) return null; // top-ups are the reload lines
      return {
        date,
        type: CARD_SPEND.includes(k) ? 'Card purchase' : 'Card refund',
        description: i.merchant ?? 'Card transaction',
        status: i.status,
        amount,
        fee: 0,
      };
    }
  }
}

/** Lines (oldest first) and totals for the items inside `month`. */
export function buildStatement(items: ActivityItem[], month: string) {
  const { from, to } = monthRange(month);
  const inMonth = items.filter((i) => {
    const t = Date.parse(i.at);
    return t >= from.getTime() && t < to.getTime();
  });
  const lines = inMonth
    .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0))
    .map(lineOf)
    .filter((l): l is StatementLine => l !== null);
  const totals: StatementTotals = {
    reloads: 0,
    reloadFees: 0,
    refundedReloads: 0,
    cardSpend: 0,
    cardRefunds: 0,
    cashback: 0,
    paid: 0,
    received: 0,
  };
  for (const i of inMonth) {
    const a = Math.abs(num(i.amount));
    if (i.type === 'reload') {
      if (i.status === 'refunded') totals.refundedReloads += a;
      else if (i.status === 'filled') {
        totals.reloads += a;
        totals.reloadFees += num(i.fee);
      }
    } else if (i.type === 'cashback') totals.cashback += a;
    else if (i.type === 'paid') totals.paid += a;
    else if (i.type === 'received') totals.received += a;
    else if (i.type === 'card' && i.status !== 'declined' && i.status !== 'failed') {
      if (CARD_SPEND.includes(i.kind ?? '')) totals.cardSpend += a;
      else if (CARD_REFUND.includes(i.kind ?? '')) totals.cardRefunds += a;
    }
  }
  for (const k of Object.keys(totals) as (keyof StatementTotals)[])
    totals[k] = Math.round(totals[k] * 100) / 100;
  return { lines, totals };
}

export const TOTAL_LABELS: [keyof StatementTotals, string][] = [
  ['reloads', 'Card reloads (filled)'],
  ['reloadFees', 'Reload fees'],
  ['refundedReloads', 'Reloads refunded to you'],
  ['cardSpend', 'Card purchases'],
  ['cardRefunds', 'Card refunds'],
  ['cashback', 'Cashback claimed'],
  ['paid', 'Payments sent'],
  ['received', 'Payments received'],
];

const csvCell = (v: string | number) => {
  const s = String(v);
  // Quote everything; neutralise spreadsheet formulas in text cells.
  const safe = /^[=+\-@\t\r]/.test(s) && typeof v === 'string' ? `'${s}` : s;
  return `"${safe.replace(/"/g, '""')}"`;
};

export function statementCsv(s: ReturnType<typeof buildStatement>, meta: StatementMeta): string {
  const rows: (string | number)[][] = [
    ['Zelto statement', meta.month],
    ['Account', meta.address],
    ['Zelto number', meta.number ? fmtNumber(meta.number) : 'not registered yet'],
    ...(meta.testnet ? [['Network', 'TESTNET: test USDC, no real value']] : []),
    [],
    ['Date', 'Type', 'Description', 'Status', 'Amount (USD)', 'Fee (USD)'],
    ...s.lines.map((l) => [l.date, l.type, l.description, l.status, l.amount.toFixed(2), l.fee.toFixed(2)]),
    [],
    ['Totals'],
    ...TOTAL_LABELS.map(([k, label]) => [label, s.totals[k].toFixed(2)]),
  ];
  return `${rows.map((r) => r.map(csvCell).join(',')).join('\r\n')}\r\n`;
}

const A4: [number, number] = [595.28, 841.89];
const M = 48;
const INK = rgb(0.09, 0.1, 0.12);
const MUTED = rgb(0.42, 0.45, 0.5);
const RULE = rgb(0.86, 0.87, 0.9);

/** pdf-lib's standard fonts only encode WinAnsi: drop anything else rather than fail. */
const ascii = (s: string) => s.replace(/[^\x20-\x7e]/g, '?');

function fit(font: PDFFont, text: string, size: number, width: number) {
  let t = ascii(text);
  while (t.length > 1 && font.widthOfTextAtSize(t, size) > width) t = t.slice(0, -1);
  return t.length < ascii(text).length ? `${t.slice(0, -1)}.` : t;
}

export async function statementPdf(
  s: ReturnType<typeof buildStatement>,
  meta: StatementMeta,
): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.setTitle(`Zelto statement ${meta.month}`);
  doc.setProducer('Zelto');
  doc.setCreationDate(meta.generatedAt);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const cols = [M, M + 70, M + 180, M + 345, M + 410, A4[0] - M]; // date, type, description, status, amount, fee(right)
  let page: PDFPage = doc.addPage(A4);
  let y = A4[1] - M;
  let pageNo = 1;

  const text = (t: string, x: number, size = 9, f = font, color = INK) =>
    page.drawText(ascii(t), { x, y, size, font: f, color });
  const right = (t: string, xRight: number, size = 9, f = font, color = INK) =>
    page.drawText(ascii(t), { x: xRight - f.widthOfTextAtSize(ascii(t), size), y, size, font: f, color });
  const footer = () => {
    const saveY = y;
    y = M - 20;
    text(`Zelto statement ${meta.month} - page ${pageNo}`, M, 8, font, MUTED);
    right(`Generated ${meta.generatedAt.toISOString().slice(0, 10)}`, A4[0] - M, 8, font, MUTED);
    y = saveY;
  };
  const header = () => {
    text('Date', cols[0] as number, 8, bold, MUTED);
    text('Type', cols[1] as number, 8, bold, MUTED);
    text('Description', cols[2] as number, 8, bold, MUTED);
    text('Status', cols[3] as number, 8, bold, MUTED);
    right('Amount', (cols[5] as number) - 60, 8, bold, MUTED);
    right('Fee', cols[5] as number, 8, bold, MUTED);
    y -= 6;
    page.drawLine({ start: { x: M, y }, end: { x: A4[0] - M, y }, thickness: 0.5, color: RULE });
    y -= 14;
  };
  const newPage = () => {
    footer();
    page = doc.addPage(A4);
    pageNo += 1;
    y = A4[1] - M;
    header();
  };

  text('Zelto', M, 20, bold);
  right(`Statement ${meta.month}`, A4[0] - M, 12, bold);
  y -= 26;
  text(`Account ${meta.address}`, M, 9, font, MUTED);
  y -= 13;
  text(`Zelto number ${meta.number ? fmtNumber(meta.number) : 'not registered yet'}`, M, 9, font, MUTED);
  y -= 13;
  if (meta.testnet) {
    page.drawRectangle({ x: M, y: y - 5, width: A4[0] - 2 * M, height: 18, color: rgb(1, 0.95, 0.8) });
    text('TESTNET: test USDC, no real value', M + 6, 9, bold, rgb(0.55, 0.35, 0));
    y -= 22;
  }
  y -= 12;
  header();
  if (!s.lines.length) {
    text('No activity this month.', M, 9, font, MUTED);
    y -= 14;
  }
  for (const l of s.lines) {
    if (y < M + 30) newPage();
    text(l.date, cols[0] as number);
    text(fit(font, l.type, 9, 105), cols[1] as number);
    text(fit(font, l.description, 9, 160), cols[2] as number);
    text(fit(font, l.status, 9, 60), cols[3] as number);
    right(money(l.amount), (cols[5] as number) - 60);
    right(l.fee ? money(l.fee) : '-', cols[5] as number);
    y -= 14;
  }
  y -= 10;
  if (y < M + 30 + TOTAL_LABELS.length * 14) newPage();
  page.drawLine({ start: { x: M, y: y + 8 }, end: { x: A4[0] - M, y: y + 8 }, thickness: 0.5, color: RULE });
  text('Totals', M, 11, bold);
  y -= 16;
  for (const [k, label] of TOTAL_LABELS) {
    text(label, M);
    right(money(s.totals[k]), A4[0] - M);
    y -= 14;
  }
  y -= 8;
  text(
    'Amounts in US dollars (USDC). Card lines come from the card program and may change until settled.',
    M,
    7.5,
    font,
    MUTED,
  );
  footer();
  return doc.save();
}
