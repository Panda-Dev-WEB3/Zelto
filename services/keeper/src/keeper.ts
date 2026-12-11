/**
 * Auto-reload keeper (backend spec §4): every 60 s, for each active auto-reload policy, read the card balance and,
 * below the floor, open a reload of min(target - balance, maxPerReload, today's remaining cap) with the account's
 * session key, reduced until its quoted total (cost and fee included) fits maxPerReload and today's remaining cap;
 * `open` carries that total as its maximum. Only for issued, unfrozen cards, never with an order already open, and
 * every decision is logged.
 *
 * Session keys are derived, never stored: HKDF(KEEPER_SESSION_SECRET, account, nonce). The on-chain
 * AutoReloadPolicy is the guard: whatever the keeper (or a thief of its secret) signs, the account will only ever
 * execute ReloadEscrow.open for its own card, within its caps.
 */
import { hkdfSync } from 'node:crypto';
import {
  autoReloadPolicyAbi,
  type Bundler,
  buildSessionUserOp,
  executeSingle,
  openCalldata,
  permissionId32,
  utcDay,
} from '@zelto/account';
import { decimalToCents, type IzipayClient } from '@zelto/cards';
import { accounts, autoreloadPolicies, autoreloadRuns, cards, type Db, reloadOrders } from '@zelto/db';
import { and, eq, gt } from 'drizzle-orm';
import {
  type Address,
  type Chain,
  encodePacked,
  formatUnits,
  getAddress,
  type Hex,
  keccak256,
  type PublicClient,
  parseAbi,
  parseUnits,
  slice,
  type Transport,
  toHex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

/** The session key for `account` (deterministic from the keeper secret; rotate by bumping `nonce`). */
export function deriveSessionKey(secret: Uint8Array, account: Address, nonce: number) {
  if (secret.length < 32) throw new Error('keeper session secret must be at least 32 bytes');
  const okm = Buffer.from(
    hkdfSync('sha256', secret, 'zelto.autoreload.v1', `${getAddress(account)}:${nonce}`, 32),
  );
  const k = BigInt(`0x${okm.toString('hex')}`);
  if (k === 0n || k >= SECP256K1_N) throw new Error('derived key out of range: bump the nonce');
  return privateKeyToAccount(`0x${okm.toString('hex')}` as Hex);
}

/** The Kernel permission id (bytes4) for an account's auto-reload permission at `nonce`. */
export const permissionIdFor = (account: Address, nonce: number): Hex =>
  slice(
    keccak256(
      encodePacked(['string', 'address', 'uint32'], ['zelto.autoreload', getAddress(account), nonce]),
    ),
    0,
    4,
  );

const erc20 = parseAbi(['function balanceOf(address) view returns (uint256)']);
const escrowQuote = parseAbi([
  'function quote(uint256 amount) view returns (uint256 cost, uint256 fee, uint256 total)',
]);

export type KeeperDeps = {
  db: Db;
  izipay: IzipayClient;
  publicClient: PublicClient<Transport, Chain>;
  bundler: Bundler;
  secret: Uint8Array;
  contracts: { reloadEscrow: Address; usdc: Address; autoReloadPolicy: Address };
};

/** Risk controls (M9a): reload holds, the new-account / escrow day cap, the account's last country. */
export type KeeperRisk = {
  held(accountId: string): Promise<boolean>;
  capLeft(account: { id: string; address: string; createdAt: Date }, at: Date): Promise<bigint>;
  countryBlocked(country: string | null): boolean;
};

export type KeeperConfig = {
  /** Smallest reload worth opening (the escrow minimum), USDC base units. Default $5. */
  minReload?: bigint;
  now?: () => Date;
  log?: (msg: string) => void;
  risk?: KeeperRisk;
};

export type Decision = { account: string; decision: string; amount?: bigint; userOpHash?: Hex };

export class Keeper {
  private readonly minReload: bigint;
  private readonly now: () => Date;
  private readonly log: (msg: string) => void;
  private readonly risk?: KeeperRisk;

  constructor(
    private readonly deps: KeeperDeps,
    cfg: KeeperConfig = {},
  ) {
    this.minReload = cfg.minReload ?? parseUnits('5', 6);
    this.now = cfg.now ?? (() => new Date());
    this.log = cfg.log ?? (() => {});
    this.risk = cfg.risk;
  }

  async tick(): Promise<Decision[]> {
    const { db } = this.deps;
    const rows = await db
      .select({ p: autoreloadPolicies, a: accounts, c: cards })
      .from(autoreloadPolicies)
      .innerJoin(accounts, eq(accounts.id, autoreloadPolicies.accountId))
      .innerJoin(cards, eq(cards.id, autoreloadPolicies.cardId))
      .where(and(eq(autoreloadPolicies.active, true), gt(autoreloadPolicies.expiresAt, this.now())));
    const out: Decision[] = [];
    for (const { p, a, c } of rows) {
      let d: Decision;
      if (a.frozen) {
        // Zelto-side freeze: no automatic reloads while frozen (the permission is also removed when the user signs).
        await this.record(p.accountId, 'skip: account frozen');
        out.push({ account: a.address, decision: 'skip: account frozen' });
        continue;
      }
      try {
        d = await this.evaluate(p, a, c);
      } catch (e) {
        d = { account: a.address, decision: 'error' };
        await this.record(p.accountId, 'error', {
          note: e instanceof Error ? e.message.slice(0, 500) : String(e),
        });
      }
      out.push(d);
    }
    return out;
  }

  private async record(
    accountId: string,
    decision: string,
    x: { balance?: bigint; amount?: bigint; userOpHash?: Hex; txHash?: Hex; note?: string } = {},
  ) {
    await this.deps.db.insert(autoreloadRuns).values({
      accountId,
      decision,
      balanceUsd: x.balance === undefined ? null : formatUnits(x.balance, 6),
      amountUsd: x.amount === undefined ? null : formatUnits(x.amount, 6),
      userOpHash: x.userOpHash,
      txHash: x.txHash,
      note: x.note,
    });
  }

  private async evaluate(
    p: typeof autoreloadPolicies.$inferSelect,
    a: typeof accounts.$inferSelect,
    c: typeof cards.$inferSelect,
  ): Promise<Decision> {
    const account = a.address as Address;
    const skip = async (decision: string, x: Parameters<Keeper['record']>[2] = {}) => {
      await this.record(p.accountId, decision, x);
      return { account, decision };
    };
    if (this.risk) {
      if (await this.risk.held(a.id)) return skip('skip: reloads on hold');
      if (this.risk.countryBlocked(a.lastCountry))
        return skip('skip: region blocked', { note: a.lastCountry ?? '' });
    }
    if (c.status !== 'issued') return skip('skip: card not active', { note: c.status });
    const pending = await this.deps.db
      .select({ id: reloadOrders.id })
      .from(reloadOrders)
      .where(and(eq(reloadOrders.cardRef, c.cardRef), eq(reloadOrders.status, 'open')));
    if (pending.length) return skip('skip: reload already open');

    const balance = decimalToCents((await this.deps.izipay.getCard(c.providerCardId)).balanceUsd) * 10_000n;
    const floor = parseUnits(p.floor, 6);
    if (balance >= floor) return skip('ok: above floor', { balance });

    const day = utcDay(Math.floor(this.now().getTime() / 1000));
    const remaining = await this.deps.publicClient.readContract({
      address: this.deps.contracts.autoReloadPolicy,
      abi: autoReloadPolicyAbi,
      functionName: 'remaining',
      args: [permissionId32(p.permissionId as Hex), account, day],
    });
    let amount = parseUnits(p.target, 6) - balance;
    const max = parseUnits(p.maxPerReload, 6);
    if (amount > max) amount = max;
    if (amount > remaining) amount = remaining;
    if (this.risk) {
      const left = await this.risk.capLeft(a, this.now());
      if (amount > left) amount = left;
    }
    amount -= amount % 10_000n; // whole cents
    if (amount < this.minReload) return skip('skip: below minimum reload', { balance, amount });

    // The policy bounds the total that leaves the account (cost and fee included), per reload and per day; `remaining`
    // already counts totals. If the total is over, the reload is the largest whole-cent amount whose total fits.
    const quote = async (x: bigint) =>
      (
        await this.deps.publicClient.readContract({
          address: this.deps.contracts.reloadEscrow,
          abi: escrowQuote,
          functionName: 'quote',
          args: [x],
        })
      )[2];
    let budget = max; // bigints: no Math.min
    if (remaining < budget) budget = remaining;
    let total = await quote(amount);
    if (total > budget) {
      // The total grows at least 1:1 with the amount (cost and fee never fall as it rises), so cutting the amount by
      // the excess lands at or just under the best fit (by about the bps share of the excess). If that is under the
      // minimum, the minimum itself may still fit. Then search whole cents between what fits and what does not.
      const CENT = 10_000n;
      let hi = amount; // its total is over the budget
      let lo = amount - (total - budget);
      lo -= lo % CENT;
      const cut = lo;
      if (lo < this.minReload) lo = this.minReload;
      let loTotal = await quote(lo);
      if (loTotal > budget) {
        if (cut < this.minReload) return skip('skip: below minimum reload', { balance, amount: cut });
        return skip('skip: total above the caps', { balance, amount: lo }); // only if the 1:1 premise is broken
      }
      while (hi - lo > CENT) {
        const mid = lo + ((hi - lo) / CENT / 2n) * CENT;
        const t = await quote(mid);
        if (t <= budget) {
          lo = mid;
          loTotal = t;
        } else hi = mid;
      }
      amount = lo;
      total = loTotal;
    }
    const funds = await this.deps.publicClient.readContract({
      address: this.deps.contracts.usdc,
      abi: erc20,
      functionName: 'balanceOf',
      args: [account],
    });
    if (funds < total) return skip('skip: insufficient account balance', { balance, amount });

    const sessionKey = deriveSessionKey(this.deps.secret, account, p.keyNonce);
    const orderRef = keccak256(toHex(`auto:${account}:${this.now().getTime()}:${crypto.randomUUID()}`));
    const op = await buildSessionUserOp(this.deps.publicClient, {
      account,
      permissionId: p.permissionId as Hex,
      sessionKey,
      callData: executeSingle(
        this.deps.contracts.reloadEscrow,
        0n,
        openCalldata(c.cardRef as Hex, amount, total, orderRef),
      ),
      day,
    });
    const res = await this.deps.bundler.send(op);
    const decision = res.success ? 'opened' : 'open reverted';
    await this.record(p.accountId, decision, {
      balance,
      amount,
      userOpHash: res.userOpHash,
      txHash: res.txHash,
    });
    this.log(`${account}: ${decision} ${formatUnits(amount, 6)} USDC (balance ${formatUnits(balance, 6)})`);
    return { account, decision, amount, userOpHash: res.userOpHash };
  }

  /** Runs `tick` every `intervalMs` (spec: 60 s). Returns a stop function that resolves when the loop ends. */
  run(intervalMs = 60_000, onError: (e: unknown) => void = console.error): () => Promise<void> {
    let stopped = false;
    const loop = async () => {
      while (!stopped) {
        const t0 = Date.now();
        try {
          await this.tick();
        } catch (e) {
          onError(e);
        }
        while (!stopped && Date.now() - t0 < intervalMs) await Bun.sleep(Math.min(250, intervalMs));
      }
    };
    const done = loop();
    return () => {
      stopped = true;
      return done;
    };
  }
}
