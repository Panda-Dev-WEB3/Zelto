// View model: API data -> what the dashboard renders. Pure functions only (checked by scripts/dashboard-check.mjs).
// Display amounts are integer USDC cents; on-chain amounts stay exact (6-decimal base units, as strings or bigint).

export const money = cents => (cents / 100).toLocaleString('en-US', {minimumFractionDigits: 2, maximumFractionDigits: 2});

/** "12.5" -> "12.50" after checking: up to two decimals, above zero. Throws a user-facing message otherwise. */
export function amount(value) {
  const v = String(value).trim();
  if (!/^\d{1,7}(\.\d{1,2})?$/.test(v)) throw Error('Enter an amount with up to two decimal places.');
  const cents = Number(v.split('.')[0]) * 100 + Number((v.split('.')[1] ?? '').padEnd(2, '0'));
  if (!Number.isSafeInteger(cents) || cents <= 0) throw Error('Enter an amount greater than zero.');
  return (cents / 100).toFixed(2);
}

/** USDC base units (6 decimals, string or bigint) -> whole cents, rounded down (never shows more than there is). */
export const unitsToCents = units => Number(BigInt(units) / 10000n);

/** M9a copy (spec, verbatim). */
export const PAUSED_COPY = 'Reloads are paused on this account. Contact Zelto support.';
export const REGION_COPY = "Card ordering and reloads aren't available in your region.";
export const capLine = cents => `You can reload $${money(cents)} more today`;
/** Why reloads are unavailable right now (null: available). */
export const reloadBlocker = s => (s.held ? PAUSED_COPY : s.regionBlocked ? REGION_COPY : null);
/** A quote the account may not go ahead with: hold, region, over today's cap. */
export const quoteBlocker = q => (q.held ? PAUSED_COPY : q.blocked ? REGION_COPY : BigInt(q.amount) > BigInt(q.capLeft) ? `${capLine(unitsToCents(q.capLeft))}.` : null);

/**
 * Task 12b: a reload op is signed only for the amount and total the quote showed. The op itself is checked against
 * the op's own summary (opcheck), so this binds that summary to what the person reviewed. Base-unit strings compared
 * as bigints; anything missing counts as changed.
 */
export const PRICE_CHANGED_COPY = 'The price changed. Review the new total.';
export const priceChanged = (shown, summary) => {
  try {
    return BigInt(shown.amount) !== BigInt(summary.amount) || BigInt(shown.total) !== BigInt(summary.total);
  } catch {
    return true;
  }
};
/** The quote to show after a price change: the new amount, cost, fee and total, the rest as before. */
export const requoted = (shown, summary) => ({...shown, amount: summary.amount, cost: summary.cost, fee: summary.fee, total: summary.total});

/** "12.340000" (USDC decimal string) -> cents, rounded down. */
export const decimalToCents = d => {
  const neg = String(d).startsWith('-');
  const [w, f = ''] = String(d).replace('-', '').split('.');
  const c = Number(w) * 100 + Number(f.padEnd(2, '0').slice(0, 2));
  return neg ? -c : c;
};

/** Cashback epochs this account can claim now: posted on chain, challenge window over, not expired, not claimed. */
export function claimable(epochs, now = Date.now()) {
  return epochs.filter(e => e.mine && !e.claimed && e.status === 'posted' && e.claimableAt && Date.parse(e.claimableAt) <= now && Date.parse(e.expiresAt) > now);
}

const STATUS = {open: 'Pending', filled: 'Filled', refunded: 'Refunded'};

/** "12345678" -> "1234 5678" (Zelto numbers, pay-a-user). */
export const zeltoNumber = n => {
  const v = String(n ?? '').replace(/[^0-9]/g, '');
  return v.length === 8 ? `${v.slice(0, 4)} ${v.slice(4)}` : v;
};

/** API history items -> activity rows the dashboard lists. */
export function activityFrom(history) {
  return history.map(h => {
    if (h.type === 'reload') {
      const total = decimalToCents(h.amount) + decimalToCents(h.fee);
      return {id: h.id, type: 'Reload', label: h.auto ? 'Automatic card reload' : 'Card reload', amount: -total, fee: decimalToCents(h.fee), status: STATUS[h.status] ?? h.status, date: h.at, orderId: h.orderId, deadline: h.deadline, tx: h.tx};
    }
    if (h.type === 'paid' || h.type === 'received') {
      const who = h.counterparty ? zeltoNumber(h.counterparty) : 'a Zelto account';
      return {id: h.id, type: 'Payment', label: h.type === 'paid' ? `Paid ${who}` : `Received from ${who}`, amount: decimalToCents(h.amount), fee: 0, status: 'Completed', date: h.at, tx: h.tx};
    }
    if (h.type === 'cashback') return {id: h.id, type: 'Cashback', label: 'Weekly cashback claimed', amount: decimalToCents(h.amount), fee: 0, status: 'Completed', date: h.at, tx: h.tx};
    const credit = !String(h.amount).startsWith('-');
    return {id: h.id, type: 'Card', label: h.merchant || (credit ? 'Card credit' : 'Card purchase'), amount: decimalToCents(h.amount), fee: 0, status: h.status === 'success' ? 'Completed' : h.status, date: h.at, card: true};
  });
}

/** Reloads with their refund deadline (refundable once it has passed). `amount` is the total taken, fee included. */
export const ordersFrom = activity => activity.filter(a => a.type === 'Reload').map(a => ({id: a.orderId, amount: -a.amount, fee: a.fee, status: a.status, deadline: Date.parse(a.deadline), created: Date.parse(a.date), auto: a.label.startsWith('Automatic')}));

/** Everything the views render, from the API's answers. Time is the chain's (balance.chainTime) when known. */
export function viewState({account, balance, card, history, epochs, autoreload = null, passkeys = null, months = []}, fallbackNow = Date.now()) {
  const now = balance.chainTime ? Date.parse(balance.chainTime) : fallbackNow;
  const activity = activityFrom(history);
  const open = claimable(epochs, now);
  return {
    now,
    address: account.address,
    number: account.number,
    tier: account.tier,
    frozen: balance.frozen,
    held: !!balance.held,
    regionBlocked: !!balance.regionBlocked,
    capLeft: balance.capLeft === null || balance.capLeft === undefined ? null : unitsToCents(balance.capLeft),
    balance: unitsToCents(balance.usdc),
    card: balance.cardCents === null ? null : Number(balance.cardCents),
    pendingReloads: unitsToCents(balance.pendingReloads),
    cardInfo: card,
    rewards: open.reduce((n, e) => n + decimalToCents(e.mine.amount), 0),
    claimable: open,
    epochs,
    activity,
    orders: ordersFrom(activity),
    autoreload,
    passkeys: passkeys ?? {passkeys: [], canAdd: false, available: false},
    months,
  };
}

const cents = v => Math.round(Number(v) * 100);

/**
 * Smallest "most per reload", in cents: the total of a minimum reload (autoreload.get's minPerReload, already rounded
 * up to the cent). The policy counts what leaves the account, costs and fees included, against the caps.
 */
const leastPerReload = limits => cents(limits.minPerReload ?? limits.minReload);

/** The auto-reload form's limits line. */
export const PER_RELOAD_COPY = limits =>
  `Up to $${money(cents(limits.perReload))} per reload and $${money(cents(limits.perAccountDay))} a day, fees included. Each reload needs at least $${money(leastPerReload(limits))} with fees.`;

/**
 * Auto-reload form -> rules for autoreload.build, checked against the limits autoreload.get returned (the API and
 * the contract check them again). Throws a user-facing message.
 */
export function rulesInput(v, limits) {
  const floor = amount(v.floor), target = amount(v.target), maxPerReload = amount(v.maxPerReload), dailyCap = amount(v.dailyCap);
  const days = Number(v.days);
  if (!Number.isInteger(days) || days < 1 || days > limits.maxDays) throw Error(`Choose between 1 and ${limits.maxDays} days.`);
  if (cents(target) <= cents(floor)) throw Error('The target must be above the floor.');
  if (cents(target) > cents(limits.maxTarget)) throw Error(`The target can be at most $${money(cents(limits.maxTarget))}.`);
  if (cents(maxPerReload) < leastPerReload(limits)) throw Error(`Each reload must allow at least $${money(leastPerReload(limits))}, fees included.`);
  if (cents(maxPerReload) > cents(limits.perReload)) throw Error(`Each reload can be at most $${money(cents(limits.perReload))}.`);
  if (cents(dailyCap) < cents(maxPerReload)) throw Error('The daily cap must be at least the amount per reload.');
  if (cents(dailyCap) > cents(limits.perAccountDay)) throw Error(`The daily cap can be at most $${money(cents(limits.perAccountDay))}.`);
  return {floor, target, maxPerReload, dailyCap, days};
}

/** Base64 file from statements.get -> Blob. */
export const fileBlob = f => new Blob([Uint8Array.from(atob(f.base64), c => c.charCodeAt(0))], {type: f.mime});

export const ACTIVITY_TYPES = ['All', 'Reload', 'Card', 'Payment', 'Cashback'];

export function rowsFor(activity, query = '', type = 'All', month = '') {
  return [...activity].sort((a, b) => b.date.localeCompare(a.date)).filter(e => (type === 'All' || e.type === type) && (!month || e.date.startsWith(month)) && (`${e.label} ${e.id} ${e.type} ${e.status}`).toLowerCase().includes(query.toLowerCase()));
}

/** CSV with formula injection neutralised (a leading = + @ or a non-numeric -). */
export function csv(rows) {
  const safe = x => '"' + String(x).replace(/^[=+@]|^-(?![0-9])/, "'$&").replaceAll('"', '""') + '"';
  return '﻿Date,Reference,Type,Description,Amount USDC,Fee USDC,Status\r\n' + rows.map(e => [e.date, e.id, e.type, e.label, (e.amount / 100).toFixed(2), (e.fee / 100).toFixed(2), e.status].map(safe).join(',')).join('\r\n');
}

/** Short form of an address for display. */
export const shortAddress = a => (a ? `${a.slice(0, 6)}…${a.slice(-4)}` : '');
