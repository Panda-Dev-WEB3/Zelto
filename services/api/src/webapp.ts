/**
 * Web-app procedures (M8a): passkey registration and sign-in, card, reload, refund, cashback claim, freeze, and the
 * build -> (browser checks + passkey signs) -> submit path for UserOperations. Everything is bound to the session
 * account; the UI never names an account, a card or a destination. M8b adds the shared pieces for auto-reload,
 * payments, the second passkey and Zelto numbers (their routers live in web-*.ts).
 */
import { TRPCError } from '@trpc/server';
import {
  AssertionError,
  buildUnsignedUserOp,
  type Call,
  cashbackDistributorAbi,
  claimCashbackCalls,
  encodeWebAuthnSignature,
  passkeyAccountAddress,
  type RawAssertion,
  revokeAutoReloadCalls,
  type StoredPasskey,
  userOpFromJson,
  userOpToJson,
  verifyAssertion,
} from '@zelto/account';
import { decimalToCents } from '@zelto/cards';
import { INFRA } from '@zelto/chain';
import { b64url, fromB64url, sealForDevice } from '@zelto/client';
import {
  accounts,
  autoreloadPolicies,
  autoreloadRuns,
  cards,
  cardTopups,
  cardTxns,
  cashbackClaims,
  cashbackEpochs,
  cashbackLeaves,
  cashbackRuns,
  type Db,
  passkeyChallenges,
  passkeys,
  payments,
  pendingOps,
  reloadOrders,
} from '@zelto/db';
import { issueCardFor } from '@zelto/filler';
import { isHeld, logEvent } from '@zelto/risk';
import { and, desc, eq, gt, gte, inArray, isNull, lt, lte, or } from 'drizzle-orm';
import {
  type Address,
  encodeFunctionData,
  erc20Abi,
  formatUnits,
  getAddress,
  type Hex,
  isHex,
  keccak256,
  parseAbi,
  parseUnits,
  toHex,
} from 'viem';
import { z } from 'zod';
import { AuthError, issueSession, refreshSession } from './auth';
import { assertAllowed, capMessage, regionBlocked, reloadCapLeft } from './risk';
import { type ApiServices, authedSvc, t, withSvc } from './trpc';

export const NONCE_TTL_MS = 5 * 60_000;
export const STEP_UP_TTL_MS = 60_000;
export const OP_TTL_MS = 5 * 60_000;
const CLAIM_PERIOD_MS = 180 * 86_400_000;
export const FAUCET_AMOUNT = 100_000_000n; // 100 tUSDC
export const FAUCET_EVERY_MS = 24 * 3_600_000;

const escrowAbi = parseAbi([
  'struct Config { uint128 minReload; uint128 perReload; uint128 perAccountDay; uint128 globalDay; uint64 timeout; uint16 feeBps; uint16 costBps; uint128 costFlat; }',
  'function quote(uint256 amount) view returns (uint256 cost, uint256 fee, uint256 total)',
  'function config() view returns (Config)',
  'function open(bytes32 cardRef, uint256 amount, uint256 maxTotal, bytes32 orderRef) returns (uint256)',
  'function refund(uint256 id)',
]);
const mintAbi = parseAbi(['function mint(address to, uint256 amount)']);
/** ZeroDev WebAuthn validator storage: the passkey currently installed on an account. */
const webAuthnValidatorAbi = parseAbi([
  'function webAuthnValidatorStorage(address account) view returns (uint256 pubKeyX, uint256 pubKeyY)',
]);
const WEBAUTHN_VALIDATOR: Address = INFRA.WEBAUTHN_VALIDATOR_V003;
const registryAbi = parseAbi([
  'function numberOf(address account) view returns (uint32)',
  'function register(uint256 salt) returns (uint32)',
]);

// ------------------------------------------------------------------ inputs

const hex = z.string().refine((v) => isHex(v), 'not hex');
export const b64 = z.string().regex(/^[A-Za-z0-9_-]{16,512}$/, 'not base64url');
export const assertion = z.object({
  credentialId: b64,
  authenticatorData: hex,
  clientDataJSON: z.string().max(4_096),
  signature: hex,
});
/** Dollars with at most 2 decimals (the card is in cents). */
export const usd = z.string().regex(/^\d{1,7}(\.\d{1,2})?$/, 'enter an amount with up to two decimals');
export const coord = z.string().regex(/^0x[0-9a-fA-F]{64}$/, 'not a 32-byte coordinate');

// ------------------------------------------------------------------ helpers

export const bad = (message: string): never => {
  throw new TRPCError({ code: 'BAD_REQUEST', message });
};
export const now = (ctx: { auth: { now?: () => Date } }) => ctx.auth.now?.() ?? new Date();
/** Latest block time: what the contracts judge windows and deadlines by. */
export const chainTime = async (svc: ApiServices) =>
  new Date(Number((await svc.publicClient.getBlock()).timestamp) * 1000);

export async function accountOf(db: Db, address: Address) {
  const [a] = await db
    .select()
    .from(accounts)
    .where(eq(accounts.address, getAddress(address)));
  if (!a) throw new TRPCError({ code: 'NOT_FOUND', message: 'account not found' });
  return a;
}

export type SlotKey = StoredPasskey & { slot: 'primary' | 'second' };

/**
 * The passkey ops are built for: the one the session signed in with (if it is an installed passkey of this
 * account), otherwise the newest primary passkey.
 */
export async function passkeyOf(db: Db, accountId: string, preferred?: string | null): Promise<SlotKey> {
  const rows = await db
    .select()
    .from(passkeys)
    .where(and(eq(passkeys.accountId, accountId), eq(passkeys.pending, false)))
    .orderBy(desc(passkeys.createdAt));
  const p = rows.find((r) => r.credentialId === preferred) ?? rows.find((r) => r.slot === 'primary');
  if (!p)
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'this account has no passkey registered here',
    });
  return {
    credentialId: p.credentialId,
    pubX: p.pubX as Hex,
    pubY: p.pubY as Hex,
    rpId: p.rpId,
    slot: p.slot,
  };
}

/** The validator holding a passkey slot's key on chain. */
export function validatorFor(svc: ApiServices, slot: 'primary' | 'second'): Address {
  if (slot === 'primary') return WEBAUTHN_VALIDATOR;
  const v = svc.deployment.webAuthnValidator2;
  if (!v)
    throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'second passkeys are not deployed here' });
  return v;
}

/** The passkey key installed on chain for `account` in `validator` ([0n, 0n] if none). */
export async function onchainKey(svc: ApiServices, validator: Address, account: Address) {
  return svc.publicClient
    .readContract({
      address: validator,
      abi: webAuthnValidatorAbi,
      functionName: 'webAuthnValidatorStorage',
      args: [account],
    })
    .catch(() => [0n, 0n] as const);
}

/** The account's Zelto number on chain (null if it has none yet or numbers are not deployed). */
export async function numberOf(svc: ApiServices, account: Address): Promise<number | null> {
  const registry = svc.deployment.numberRegistry;
  if (!registry) return null;
  const n = await svc.publicClient.readContract({
    address: registry,
    abi: registryAbi,
    functionName: 'numberOf',
    args: [account],
  });
  return n === 0 ? null : n;
}

export async function cardOf(db: Db, accountId: string) {
  const [c] = await db.select().from(cards).where(eq(cards.accountId, accountId));
  return c;
}

/** Checks a passkey assertion against a stored key; refuses with UNAUTHORIZED. */
function checkAssertion(svc: ApiServices, a: RawAssertion, key: StoredPasskey, challenge: Uint8Array) {
  try {
    verifyAssertion(a, key, { challenge, origins: svc.webauthn.origins });
  } catch (e) {
    if (e instanceof AssertionError) throw new TRPCError({ code: 'UNAUTHORIZED', message: e.message });
    throw e;
  }
}

/** Takes a single-use challenge (unused, unexpired, right purpose and account), atomically. */
async function takeChallenge(
  db: Db,
  nonce: string,
  purpose: 'login' | 'secrets',
  at: Date,
  accountId: string | null,
): Promise<void> {
  const taken = await db
    .update(passkeyChallenges)
    .set({ usedAt: at })
    .where(
      and(
        eq(passkeyChallenges.nonce, nonce),
        eq(passkeyChallenges.purpose, purpose),
        isNull(passkeyChallenges.usedAt),
        gt(passkeyChallenges.expiresAt, at),
        ...(accountId ? [eq(passkeyChallenges.accountId, accountId)] : []),
      ),
    )
    .returning({ nonce: passkeyChallenges.nonce });
  if (!taken.length)
    throw new TRPCError({ code: 'UNAUTHORIZED', message: 'unknown, used or expired challenge' });
}

const challengeOf = (clientDataJSON: string): string => {
  try {
    const c = JSON.parse(clientDataJSON) as { challenge?: unknown };
    if (typeof c.challenge === 'string') return c.challenge;
  } catch {}
  throw new TRPCError({ code: 'UNAUTHORIZED', message: 'malformed clientDataJSON' });
};

type ClaimLine = { epoch: string; amount: string };

/** Posted epochs this account can claim now (inside the window, not claimed on chain), as calls. */
async function claimable(
  db: Db,
  svc: ApiServices,
  account: Address,
  accountId: string,
  at: Date,
): Promise<{ lines: ClaimLine[]; calls: Call[] }> {
  const rows = await db
    .select({ leaf: cashbackLeaves, chain: cashbackEpochs, claim: cashbackClaims })
    .from(cashbackLeaves)
    .innerJoin(cashbackRuns, eq(cashbackRuns.epoch, cashbackLeaves.epoch))
    .innerJoin(cashbackEpochs, eq(cashbackEpochs.epoch, cashbackLeaves.epoch))
    .leftJoin(
      cashbackClaims,
      and(eq(cashbackClaims.epoch, cashbackLeaves.epoch), eq(cashbackClaims.account, account)),
    )
    .where(
      and(
        eq(cashbackLeaves.accountId, accountId),
        eq(cashbackRuns.status, 'posted'),
        eq(cashbackEpochs.status, 'posted'),
        lte(cashbackEpochs.claimableAt, at),
        gt(cashbackEpochs.claimableAt, new Date(at.getTime() - CLAIM_PERIOD_MS)),
        isNull(cashbackClaims.epoch),
      ),
    )
    .orderBy(cashbackLeaves.epoch);
  const open: typeof rows = [];
  for (const r of rows) {
    // The indexer may lag a fresh claim: ask the contract, so a stale row never makes a whole op revert.
    const done = await svc.publicClient.readContract({
      address: svc.deployment.cashbackDistributor,
      abi: cashbackDistributorAbi,
      functionName: 'hasClaimed',
      args: [r.leaf.epoch, account],
    });
    if (!done) open.push(r);
  }
  const claims = open.map((r) => ({
    epoch: r.leaf.epoch,
    amount: parseUnits(r.leaf.amount, 6),
    proof: r.leaf.proof as Hex[],
  }));
  return {
    lines: claims.map((c) => ({ epoch: c.epoch.toString(), amount: c.amount.toString() })),
    calls: claimCashbackCalls(svc.deployment.cashbackDistributor, account, claims),
  };
}

export type Kind =
  | 'reload'
  | 'refund'
  | 'claim'
  | 'revoke'
  | 'faucet'
  | 'autoreload'
  | 'pay'
  | 'passkeyAdd'
  | 'passkeyRemove';

export type OpCtx = {
  auth: { db: Db; now?: () => Date };
  svc: ApiServices;
  account: Address;
  passkey?: string | null;
};

/**
 * Builds an unsigned op for `calls` (+ the Zelto number registration while the account has none, + any claimable
 * cashback), for the session's passkey, stores it, returns it for the browser to check.
 */
const relayerChecked = new WeakMap<ApiServices, { at: number; ok: boolean }>();
/** The relayer pays gas for every operation: refuse new ones before it runs dry (balance cached 30 s). */
export async function relayerReady(svc: ApiServices): Promise<void> {
  const floor = svc.relayerFloor;
  if (!floor) return;
  const seen = relayerChecked.get(svc);
  let ok = seen?.ok ?? false;
  if (!seen || Date.now() - seen.at > 30_000) {
    ok = (await svc.publicClient.getBalance({ address: floor.address })) >= floor.minWei;
    relayerChecked.set(svc, { at: Date.now(), ok });
    if (!ok) console.error(`[api] relayer ${floor.address} below the gas floor: operations paused`);
  }
  if (!ok)
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Testnet is busy: try again later. Nothing was sent.',
    });
}

export async function buildOp(ctx: OpCtx, kind: Kind, calls: Call[], summary: Record<string, unknown>) {
  await relayerReady(ctx.svc);
  const db = ctx.auth.db;
  const acct = await accountOf(db, ctx.account);
  const key = await passkeyOf(db, acct.id, ctx.passkey);
  // The distributor accepts a claim once block.timestamp >= claimableAt: select by chain time, not this server's clock.
  const claims = await claimable(db, ctx.svc, ctx.account, acct.id, await chainTime(ctx.svc));
  const registry = ctx.svc.deployment.numberRegistry;
  const register = !!registry && calls.length > 0 && (await numberOf(ctx.svc, ctx.account)) === null;
  const registerCalls: Call[] = register
    ? [
        {
          to: registry,
          data: encodeFunctionData({
            abi: registryAbi,
            functionName: 'register',
            args: [BigInt(keccak256(toHex(crypto.getRandomValues(new Uint8Array(32)))))],
          }),
        },
      ]
    : [];
  const all = [...calls, ...registerCalls, ...claims.calls];
  if (!all.length) bad('nothing to do');
  const { op, userOpHash } = await buildUnsignedUserOp(ctx.svc.publicClient, key, ctx.account, all, {
    callGasLimit: 250_000n + 150_000n * BigInt(all.length),
    ...(key.slot === 'second' ? { validator: validatorFor(ctx.svc, 'second') } : {}),
  });
  const full = {
    kind,
    ...summary,
    ...(register ? { register: true } : {}),
    claims: claims.lines,
    passkey: key.credentialId,
  };
  const id = await savePending(db, {
    accountId: acct.id,
    kind,
    userOpHash,
    op: userOpToJson(op),
    summary: full,
    expiresAt: new Date(now(ctx).getTime() + OP_TTL_MS),
  });
  return { id, op: userOpToJson(op), summary: full, credentialId: key.credentialId };
}

/**
 * Stores a built (unsigned) op. The same op built again after the browser walked away from it (same nonce and
 * fees, so the same hash) refreshes that row; one that was already submitted is never touched.
 */
export async function savePending(
  db: Db,
  v: Pick<
    typeof pendingOps.$inferInsert,
    'accountId' | 'kind' | 'userOpHash' | 'op' | 'summary' | 'expiresAt'
  >,
) {
  const [row] = await db
    .insert(pendingOps)
    .values({ ...v, status: 'built' })
    .onConflictDoUpdate({
      target: pendingOps.userOpHash,
      set: { kind: v.kind, summary: v.summary, expiresAt: v.expiresAt },
      setWhere: and(eq(pendingOps.status, 'built'), eq(pendingOps.accountId, v.accountId)),
    })
    .returning({ id: pendingOps.id });
  if (!row)
    throw new TRPCError({
      code: 'CONFLICT',
      message: 'This operation was already sent. Refresh and try again.',
    });
  return row.id;
}

export async function usdcBalance(svc: ApiServices, account: Address) {
  return svc.publicClient.readContract({
    address: svc.deployment.usdc,
    abi: erc20Abi,
    functionName: 'balanceOf',
    args: [account],
  });
}

async function quoteOf(svc: ApiServices, amountUsd: string) {
  const amount = parseUnits(amountUsd, 6);
  const [cost, fee, total] = await svc.publicClient.readContract({
    address: svc.deployment.reloadEscrow,
    abi: escrowAbi,
    functionName: 'quote',
    args: [amount],
  });
  return { amount, cost, fee, total };
}

const str = (q: { amount: bigint; cost: bigint; fee: bigint; total: bigint }) => ({
  amount: q.amount.toString(),
  cost: q.cost.toString(),
  fee: q.fee.toString(),
  total: q.total.toString(),
});

// ------------------------------------------------------------------ routers

/**
 * Activity, newest first: reloads (open / filled / refunded), cashback claims, payments sent and received, card
 * transactions. `range` limits it to [from, to) (statements); otherwise the latest 100 of each kind.
 */
export async function activityOf(db: Db, account: Address, range?: { from: Date; to: Date }) {
  const limit = range ? 10_000 : 100;
  const acct = await accountOf(db, account);
  const card = await cardOf(db, acct.id);
  const orders = await db
    .select()
    .from(reloadOrders)
    .where(
      and(
        eq(reloadOrders.accountId, acct.id),
        ...(range ? [gte(reloadOrders.createdAt, range.from), lt(reloadOrders.createdAt, range.to)] : []),
      ),
    )
    .orderBy(desc(reloadOrders.createdAt))
    .limit(limit);
  // Reloads the keeper opened with the auto-reload permission: matched by the transaction it recorded.
  const openedTxs = orders.map((o) => o.openedTx).filter((t): t is string => !!t);
  const autoTxs = new Set(
    openedTxs.length
      ? (
          await db
            .select({ tx: autoreloadRuns.txHash })
            .from(autoreloadRuns)
            .where(
              and(
                eq(autoreloadRuns.accountId, acct.id),
                eq(autoreloadRuns.decision, 'opened'),
                inArray(autoreloadRuns.txHash, openedTxs),
              ),
            )
        ).map((r) => r.tx?.toLowerCase())
      : [],
  );
  const claims = await db
    .select()
    .from(cashbackClaims)
    .where(
      and(
        eq(cashbackClaims.account, account),
        ...(range ? [gte(cashbackClaims.at, range.from), lt(cashbackClaims.at, range.to)] : []),
      ),
    )
    .orderBy(desc(cashbackClaims.at))
    .limit(limit);
  const pays = await db
    .select()
    .from(payments)
    .where(
      and(
        or(eq(payments.fromAccountId, acct.id), eq(payments.toAccountId, acct.id)),
        ...(range ? [gte(payments.at, range.from), lt(payments.at, range.to)] : []),
      ),
    )
    .orderBy(desc(payments.at))
    .limit(limit);
  const txns = card
    ? await db
        .select()
        .from(cardTxns)
        .where(
          and(
            eq(cardTxns.cardId, card.id),
            ...(range ? [gte(cardTxns.at, range.from), lt(cardTxns.at, range.to)] : []),
          ),
        )
        .orderBy(desc(cardTxns.at))
        .limit(limit)
    : [];
  const items = [
    ...orders.map((o) => ({
      id: `reload-${o.id}`,
      type: 'reload' as const,
      at: o.createdAt.toISOString(),
      status: o.status,
      amount: o.amount,
      fee: (Number.parseFloat(o.fee) + Number.parseFloat(o.cost)).toFixed(6),
      orderId: o.id.toString(),
      deadline: o.deadline.toISOString(),
      tx: o.settledTx ?? o.openedTx,
      auto: o.auto || autoTxs.has(o.openedTx?.toLowerCase()),
    })),
    ...claims.map((c) => ({
      id: `cashback-${c.epoch}`,
      type: 'cashback' as const,
      at: c.at.toISOString(),
      status: 'claimed',
      amount: c.amount,
      fee: '0',
      orderId: null,
      deadline: null,
      tx: c.tx,
      auto: false,
    })),
    ...pays.map((x) => {
      const sent = x.fromAccountId === acct.id;
      return {
        id: `pay-${x.id}`,
        type: sent ? ('paid' as const) : ('received' as const),
        at: x.at.toISOString(),
        status: 'settled',
        amount: sent ? `-${x.amount}` : x.amount,
        fee: '0',
        orderId: null,
        deadline: null,
        tx: x.txHash,
        auto: false,
        counterparty: sent ? x.toNumber : x.fromNumber,
      };
    }),
    ...txns.map((x) => ({
      id: `card-${x.id}`,
      type: 'card' as const,
      at: x.at.toISOString(),
      status: x.status,
      amount: x.isCredit ? x.amount : `-${x.amount}`,
      fee: '0',
      orderId: null,
      deadline: null,
      tx: null,
      auto: false,
      merchant: x.merchant,
      kind: x.type,
    })),
  ];
  return items.sort((a, b) => (a.at < b.at ? 1 : -1));
}

export const passkeyAuthRouter = {
  /** A single-use sign-in challenge for a discoverable passkey prompt. */
  passkeyBegin: withSvc.mutation(async ({ ctx }) => {
    const nonce = b64url(crypto.getRandomValues(new Uint8Array(32)));
    await ctx.auth.db.insert(passkeyChallenges).values({
      nonce,
      purpose: 'login',
      expiresAt: new Date(now(ctx).getTime() + NONCE_TTL_MS),
    });
    return { challenge: nonce, rpId: ctx.svc.webauthn.rpId };
  }),

  /** Passkey assertion over a sign-in challenge -> session (one touch, no account address needed up front). */
  passkeyFinish: withSvc.input(z.object({ assertion })).mutation(async ({ ctx, input }) => {
    const db = ctx.auth.db;
    const [p] = await db
      .select()
      .from(passkeys)
      .where(eq(passkeys.credentialId, input.assertion.credentialId));
    if (!p)
      throw new TRPCError({
        code: 'UNAUTHORIZED',
        message: 'This passkey is not linked to a Zelto account. It may have been removed.',
      });
    if (p.pending)
      throw new TRPCError({ code: 'UNAUTHORIZED', message: 'this passkey is not added to the account yet' });
    const key: StoredPasskey = {
      credentialId: p.credentialId,
      pubX: p.pubX as Hex,
      pubY: p.pubY as Hex,
      rpId: p.rpId,
    };
    const nonce = challengeOf(input.assertion.clientDataJSON);
    checkAssertion(ctx.svc, input.assertion as RawAssertion, key, fromB64url(nonce));
    const [acct] = await db.select().from(accounts).where(eq(accounts.id, p.accountId));
    if (!acct) throw new TRPCError({ code: 'UNAUTHORIZED' });
    // Deployed account: the passkey must still be the one installed on chain (a replaced key no longer signs in).
    // A second passkey always signs in against the chain: it only exists once its install op landed.
    const code = await ctx.svc.publicClient.getCode({ address: acct.address as Address });
    if ((code && code !== '0x') || p.slot === 'second') {
      const [x, y] = await onchainKey(ctx.svc, validatorFor(ctx.svc, p.slot), acct.address as Address);
      if (x !== BigInt(key.pubX) || y !== BigInt(key.pubY))
        throw new TRPCError({
          code: 'UNAUTHORIZED',
          message: 'this passkey is no longer installed on the account',
        });
    }
    const at = now(ctx);
    await takeChallenge(db, nonce, 'login', at, null);
    await db.update(passkeys).set({ lastUsedAt: at }).where(eq(passkeys.credentialId, key.credentialId));
    const s = await issueSession(ctx.auth, acct.address as Address, undefined, key.credentialId);
    return { token: s.token, address: s.address, expiresAt: s.expiresAt.toISOString() };
  }),

  /** Sliding session: a valid token -> a new 15-minute one, at most 12 h after the passkey sign-in. */
  refresh: t.procedure.input(z.object({ token: z.string().max(2_048) })).mutation(({ ctx, input }) =>
    refreshSession(ctx.auth, input.token)
      .then((s) => ({ token: s.token, address: s.address, expiresAt: s.expiresAt.toISOString() }))
      .catch((e) => {
        if (e instanceof AuthError) throw new TRPCError({ code: 'UNAUTHORIZED', message: e.message });
        throw e;
      }),
  ),
};

export const webRouters = {
  /** Registers a new passkey's public key and returns its counterfactual account (no session: sign in next). */
  register: withSvc
    .input(z.object({ credentialId: b64, pubX: coord, pubY: coord }))
    .mutation(async ({ ctx, input }) => {
      const db = ctx.auth.db;
      const key: StoredPasskey = {
        credentialId: input.credentialId,
        pubX: input.pubX as Hex,
        pubY: input.pubY as Hex,
        rpId: ctx.svc.webauthn.rpId,
      };
      const address = await passkeyAccountAddress(ctx.svc.publicClient, key);
      await db.insert(accounts).values({ address }).onConflictDoNothing();
      const acct = await accountOf(db, address);
      const inserted = await db
        .insert(passkeys)
        .values({
          credentialId: key.credentialId,
          accountId: acct.id,
          pubX: key.pubX,
          pubY: key.pubY,
          rpId: key.rpId,
        })
        .onConflictDoNothing()
        .returning({ id: passkeys.credentialId });
      if (!inserted.length) {
        const [p] = await db.select().from(passkeys).where(eq(passkeys.credentialId, key.credentialId));
        if (p?.accountId !== acct.id)
          throw new TRPCError({ code: 'CONFLICT', message: 'passkey already registered' });
      }
      return { address };
    }),

  balance: authedSvc.query(async ({ ctx }) => {
    const acct = await accountOf(ctx.auth.db, ctx.account);
    const usdc = await usdcBalance(ctx.svc, ctx.account);
    const card = await cardOf(ctx.auth.db, acct.id);
    let cardCents: string | null = null;
    if (card?.status === 'issued' || card?.status === 'frozen') {
      cardCents = await ctx.svc.izipay
        .getCard(card.providerCardId)
        .then((c) => decimalToCents(c.balanceUsd).toString())
        .catch(() => null); // supplier down: shown as unavailable, never as zero
    }
    const open = await ctx.auth.db
      .select({ amount: reloadOrders.amount })
      .from(reloadOrders)
      .where(and(eq(reloadOrders.accountId, acct.id), eq(reloadOrders.status, 'open')));
    const at = await chainTime(ctx.svc);
    const held = await isHeld(ctx.auth.db, acct.id);
    return {
      usdc: usdc.toString(),
      cardCents,
      /** Latest block time: cashback windows and refund deadlines are judged by the chain, not the device clock. */
      chainTime: at.toISOString(),
      pendingReloads: open.reduce((s, o) => s + parseUnits(o.amount, 6), 0n).toString(),
      frozen: acct.frozen,
      /** M9a: reload hold, request country blocked, USDC base units still reloadable today (null: unavailable). */
      held,
      regionBlocked: regionBlocked(ctx.svc, ctx.ip),
      capLeft: held ? '0' : await reloadCapLeft(ctx, acct, at).then(String, () => null),
    };
  }),

  /** Newest first: reloads (open / filled / refunded), cashback claims, card transactions. */
  history: authedSvc.query(async ({ ctx }) => (await activityOf(ctx.auth.db, ctx.account)).slice(0, 150)),
};

export const cardRouter = t.router({
  get: authedSvc.query(async ({ ctx }) => {
    const acct = await accountOf(ctx.auth.db, ctx.account);
    const c = await cardOf(ctx.auth.db, acct.id);
    if (!c) return null;
    return {
      status: c.status,
      last4: c.last4,
      cardRef: c.cardRef as Hex,
      frozen: acct.frozen,
      // Sandbox supplier (testnet): a test card that cannot pay anywhere.
      test: ctx.svc.izipay.sandbox,
    };
  }),

  /** One card per account; retrying returns the same card. */
  create: authedSvc.mutation(async ({ ctx }) => {
    const db = ctx.auth.db;
    const acct = await accountOf(db, ctx.account);
    await assertAllowed(ctx, acct, 'card.create');
    const existing = await cardOf(db, acct.id);
    if (existing) return { status: existing.status, cardRef: existing.cardRef as Hex };
    const c = await issueCardFor(
      { db, izipay: ctx.svc.izipay, payer: ctx.svc.payer },
      { account: ctx.account, email: `${acct.id}@${ctx.svc.cardEmailDomain}` },
    );
    const row = await cardOf(db, acct.id);
    return { status: row?.status ?? 'pending_payment', cardRef: c.cardRef };
  }),

  /** Step 1 of showing card details: a challenge for a fresh passkey touch (60 s). */
  secretsBegin: authedSvc.mutation(async ({ ctx }) => {
    const acct = await accountOf(ctx.auth.db, ctx.account);
    const key = await passkeyOf(ctx.auth.db, acct.id);
    const nonce = b64url(crypto.getRandomValues(new Uint8Array(32)));
    await ctx.auth.db.insert(passkeyChallenges).values({
      nonce,
      purpose: 'secrets',
      accountId: acct.id,
      expiresAt: new Date(now(ctx).getTime() + STEP_UP_TTL_MS),
    });
    return { challenge: nonce, rpId: ctx.svc.webauthn.rpId, credentialId: key.credentialId };
  }),

  /** Step 2: PAN, expiry and CVV fetched live and encrypted to the device key. Nothing is stored or logged. */
  secrets: authedSvc.input(z.object({ assertion, devicePub: b64 })).mutation(async ({ ctx, input }) => {
    const db = ctx.auth.db;
    const acct = await accountOf(db, ctx.account);
    const [p] = await db
      .select()
      .from(passkeys)
      .where(and(eq(passkeys.credentialId, input.assertion.credentialId), eq(passkeys.accountId, acct.id)));
    if (!p) throw new TRPCError({ code: 'UNAUTHORIZED', message: 'not a passkey of this account' });
    const nonce = challengeOf(input.assertion.clientDataJSON);
    checkAssertion(
      ctx.svc,
      input.assertion as RawAssertion,
      { credentialId: p.credentialId, pubX: p.pubX as Hex, pubY: p.pubY as Hex, rpId: p.rpId },
      fromB64url(nonce),
    );
    await takeChallenge(db, nonce, 'secrets', now(ctx), acct.id);
    const card = await cardOf(db, acct.id);
    if (!card || card.status === 'pending_payment') bad('the card is not issued yet');
    const s = await ctx.svc.izipay.getCardSecrets((card as { providerCardId: string }).providerCardId);
    return sealForDevice(input.devicePub, JSON.stringify(s));
  }),

  /**
   * Zelto-side freeze (izipay has no freeze endpoint): no new reloads are accepted or filled, the keeper stops, and
   * if auto-reload is installed an op to remove its permission is returned for the passkey to sign. The card's
   * existing balance can still be spent.
   */
  freeze: authedSvc.mutation(async ({ ctx }) => {
    const db = ctx.auth.db;
    const acct = await accountOf(db, ctx.account);
    await db.update(accounts).set({ frozen: true }).where(eq(accounts.id, acct.id));
    const [policy] = await db
      .select()
      .from(autoreloadPolicies)
      .where(and(eq(autoreloadPolicies.accountId, acct.id), eq(autoreloadPolicies.active, true)));
    const op = policy
      ? await buildOp(ctx, 'revoke', revokeAutoReloadCalls(ctx.account, policy.permissionId as Hex), {
          permissionId: policy.permissionId,
        })
      : null;
    return { frozen: true, op };
  }),

  /** Clears the freeze. Auto-reload stays off until the user turns it on again. */
  unfreeze: authedSvc.mutation(async ({ ctx }) => {
    await ctx.auth.db.update(accounts).set({ frozen: false }).where(eq(accounts.address, ctx.account));
    return { frozen: false };
  }),
});

export const reloadRouter = t.router({
  quote: authedSvc.input(z.object({ amount: usd })).query(async ({ ctx, input }) => {
    const acct = await accountOf(ctx.auth.db, ctx.account);
    const [q, cfg, held, at] = await Promise.all([
      quoteOf(ctx.svc, input.amount),
      ctx.svc.publicClient.readContract({
        address: ctx.svc.deployment.reloadEscrow,
        abi: escrowAbi,
        functionName: 'config',
      }),
      isHeld(ctx.auth.db, acct.id),
      chainTime(ctx.svc),
    ]);
    return {
      ...str(q),
      min: cfg.minReload.toString(),
      max: cfg.perReload.toString(),
      timeoutS: Number(cfg.timeout),
      capLeft: (held ? 0n : await reloadCapLeft(ctx, acct, at)).toString(),
      held,
      blocked: regionBlocked(ctx.svc, ctx.ip),
    };
  }),

  build: authedSvc.input(z.object({ amount: usd })).mutation(async ({ ctx, input }) => {
    const db = ctx.auth.db;
    const acct = await accountOf(db, ctx.account);
    if (acct.frozen)
      throw new TRPCError({ code: 'FORBIDDEN', message: 'the card is frozen: unfreeze it to reload' });
    await assertAllowed(ctx, acct, 'reload.build');
    const card = await cardOf(db, acct.id);
    if (card?.status !== 'issued') bad('the card is not issued yet');
    const q = await quoteOf(ctx.svc, input.amount);
    const left = await reloadCapLeft(ctx, acct, await chainTime(ctx.svc));
    if (q.amount > left) {
      await logEvent(db, {
        accountId: acct.id,
        kind: 'velocity',
        action: 'refused',
        detail: { place: 'reload.build', amount: q.amount.toString(), capLeft: left.toString() },
      });
      bad(capMessage(left));
    }
    if ((await usdcBalance(ctx.svc, ctx.account)) < q.total)
      bad('not enough USDC for this reload and its fees');
    const orderRef = keccak256(toHex(crypto.getRandomValues(new Uint8Array(32))));
    const { reloadEscrow, usdc } = ctx.svc.deployment;
    const open: Call = {
      to: reloadEscrow,
      data: encodeFunctionData({
        abi: escrowAbi,
        functionName: 'open',
        // maxTotal = the total shown: the escrow reverts rather than take more (e.g. after a fee change)
        args: [(card as { cardRef: Hex }).cardRef, q.amount, q.total, orderRef],
      }),
    };
    // Approve only when the current allowance is short. An allowance that already covers the total (auto-reload
    // approves the maximum) is left alone: approving exactly the total would replace it, `open` would use it up, and
    // every later automatic reload would revert.
    const allowance = await ctx.svc.publicClient.readContract({
      address: usdc,
      abi: erc20Abi,
      functionName: 'allowance',
      args: [ctx.account, reloadEscrow],
    });
    const approve: Call = {
      to: usdc,
      data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [reloadEscrow, q.total] }),
    };
    return buildOp(ctx, 'reload', allowance >= q.total ? [open] : [approve, open], str(q));
  }),

  /** The order a submitted reload op opened, once indexed, and its card top-up progress. */
  status: authedSvc.input(z.object({ opId: z.string().uuid() })).query(async ({ ctx, input }) => {
    const db = ctx.auth.db;
    const acct = await accountOf(db, ctx.account);
    const [p] = await db
      .select()
      .from(pendingOps)
      .where(and(eq(pendingOps.id, input.opId), eq(pendingOps.accountId, acct.id)));
    if (!p) throw new TRPCError({ code: 'NOT_FOUND' });
    if (!p.txHash) return { op: p.status, order: null };
    const [o] = await db.select().from(reloadOrders).where(eq(reloadOrders.openedTx, p.txHash));
    if (!o) return { op: p.status, order: null };
    const [topup] = await db.select().from(cardTopups).where(eq(cardTopups.orderId, o.id));
    return {
      op: p.status,
      order: {
        id: o.id.toString(),
        status: o.status,
        deadline: o.deadline.toISOString(),
        topup: topup?.status ?? null,
      },
    };
  }),

  /** Refund of an unfilled order after its deadline (the contract enforces both). */
  refundBuild: authedSvc
    .input(z.object({ orderId: z.string().regex(/^\d{1,30}$/) }))
    .mutation(async ({ ctx, input }) => {
      const db = ctx.auth.db;
      const acct = await accountOf(db, ctx.account);
      const [o] = await db
        .select()
        .from(reloadOrders)
        .where(and(eq(reloadOrders.id, BigInt(input.orderId)), eq(reloadOrders.accountId, acct.id)));
      if (!o) throw new TRPCError({ code: 'NOT_FOUND' });
      if (o.status !== 'open') bad(`the order is ${o.status}`);
      const block = await ctx.svc.publicClient.getBlock();
      if (Number(block.timestamp) * 1000 < o.deadline.getTime())
        bad('the order can be refunded after its deadline');
      return buildOp(
        ctx,
        'refund',
        [
          {
            to: ctx.svc.deployment.reloadEscrow,
            data: encodeFunctionData({ abi: escrowAbi, functionName: 'refund', args: [o.id] }),
          },
        ],
        { orderId: o.id.toString() },
      );
    }),
});

/** What a landed op changes in Zelto's records (the chain already has it). */
async function afterLanded(
  ctx: OpCtx,
  accountId: string,
  kind: string,
  summary: Record<string, unknown>,
  txHash: Hex,
) {
  const db = ctx.auth.db;
  switch (kind) {
    case 'revoke':
      await db
        .update(autoreloadPolicies)
        .set({ active: false })
        .where(eq(autoreloadPolicies.accountId, accountId));
      break;
    case 'autoreload': {
      const r = summary.rules as {
        floor: string;
        target: string;
        maxPerReload: string;
        dailyCap: string;
        expiry: number;
      };
      const row = {
        cardId: summary.cardId as string,
        floor: formatUnits(BigInt(r.floor), 6),
        target: formatUnits(BigInt(r.target), 6),
        dailyCap: formatUnits(BigInt(r.dailyCap), 6),
        maxPerReload: formatUnits(BigInt(r.maxPerReload), 6),
        expiresAt: new Date(r.expiry * 1000),
        permissionId: summary.permissionId as string,
        keyNonce: summary.keyNonce as number,
        sessionKeyAddr: summary.sessionKey as string,
        active: true,
      };
      await db
        .insert(autoreloadPolicies)
        .values({ accountId, ...row })
        .onConflictDoUpdate({ target: autoreloadPolicies.accountId, set: row });
      break;
    }
    case 'pay': {
      const to = getAddress(summary.to as Address);
      const [recipient] = await db.select({ id: accounts.id }).from(accounts).where(eq(accounts.address, to));
      await db
        .insert(payments)
        .values({
          fromAccountId: accountId,
          toAccountId: recipient?.id ?? null,
          toAddress: to,
          // read after landing: the sender may have registered its number in this very op
          fromNumber: await numberOf(ctx.svc, ctx.account),
          toNumber: Number(summary.number),
          amount: formatUnits(BigInt(summary.amount as string), 6),
          txHash,
        })
        .onConflictDoNothing();
      break;
    }
    case 'passkeyAdd':
      await db
        .update(passkeys)
        .set({ pending: false })
        .where(
          and(eq(passkeys.credentialId, summary.credentialId as string), eq(passkeys.accountId, accountId)),
        );
      break;
    case 'passkeyRemove':
      await db.delete(passkeys).where(and(eq(passkeys.accountId, accountId), eq(passkeys.slot, 'second')));
      break;
  }
}

export const opsRouter = t.router({
  /** Claim every claimable cashback epoch (claims are also added to any other op built). */
  claimBuild: authedSvc.mutation(({ ctx }) => buildOp(ctx, 'claim', [], {})),

  /** Testnet only: 100 test USDC minted to the account. */
  faucetBuild: authedSvc.mutation(async ({ ctx }) => {
    if (!ctx.svc.testnet) throw new TRPCError({ code: 'FORBIDDEN', message: 'testnet only' });
    // Public testnet: test USDC once a day per account (the relayer pays the gas).
    const acct = await accountOf(ctx.auth.db, ctx.account);
    const since = new Date(now(ctx).getTime() - FAUCET_EVERY_MS);
    const [last] = await ctx.auth.db
      .select({ at: pendingOps.createdAt })
      .from(pendingOps)
      .where(
        and(
          eq(pendingOps.accountId, acct.id),
          eq(pendingOps.kind, 'faucet'),
          eq(pendingOps.status, 'done'),
          gt(pendingOps.createdAt, since),
        ),
      )
      .orderBy(desc(pendingOps.createdAt))
      .limit(1);
    if (last) {
      const mins = Math.ceil((last.at.getTime() + FAUCET_EVERY_MS - now(ctx).getTime()) / 60_000);
      const wait = mins >= 60 ? `${Math.floor(mins / 60)} h ${mins % 60} min` : `${mins} min`;
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: `Test USDC can be added once a day. Try again in ${wait}.`,
      });
    }
    return buildOp(
      ctx,
      'faucet',
      [
        {
          to: ctx.svc.deployment.usdc,
          data: encodeFunctionData({
            abi: mintAbi,
            functionName: 'mint',
            args: [ctx.account, FAUCET_AMOUNT],
          }),
        },
      ],
      { amount: FAUCET_AMOUNT.toString() },
    );
  }),

  /** Passkey assertion over the op's hash -> signed op -> bundler. Idempotent per op. */
  submit: authedSvc.input(z.object({ id: z.string().uuid(), assertion })).mutation(async ({ ctx, input }) => {
    const db = ctx.auth.db;
    const acct = await accountOf(db, ctx.account);
    const [p] = await db
      .select()
      .from(pendingOps)
      .where(and(eq(pendingOps.id, input.id), eq(pendingOps.accountId, acct.id)));
    if (!p) throw new TRPCError({ code: 'NOT_FOUND' });
    if (p.status === 'done' || p.status === 'failed')
      return { status: p.status, txHash: p.txHash, error: p.error };
    if (p.status === 'submitting')
      throw new TRPCError({ code: 'CONFLICT', message: 'already being submitted' });
    const at = now(ctx);
    if (p.expiresAt <= at) bad('this confirmation expired: start again');

    const [pk] = await db
      .select()
      .from(passkeys)
      .where(and(eq(passkeys.credentialId, input.assertion.credentialId), eq(passkeys.accountId, acct.id)));
    if (!pk) throw new TRPCError({ code: 'UNAUTHORIZED', message: 'not a passkey of this account' });
    const builtFor = (p.summary as { passkey?: string }).passkey;
    if (builtFor && builtFor !== pk.credentialId)
      throw new TRPCError({
        code: 'UNAUTHORIZED',
        message: 'sign with the passkey this confirmation was built for',
      });
    const key: StoredPasskey = {
      credentialId: pk.credentialId,
      pubX: pk.pubX as Hex,
      pubY: pk.pubY as Hex,
      rpId: pk.rpId,
    };
    // The passkey must have signed exactly this op's hash (checked here too, so a bad signature costs no gas).
    checkAssertion(
      ctx.svc,
      input.assertion as RawAssertion,
      key,
      new Uint8Array(Buffer.from(p.userOpHash.slice(2), 'hex')),
    );

    const claimed = await db
      .update(pendingOps)
      .set({ status: 'submitting' })
      .where(and(eq(pendingOps.id, p.id), eq(pendingOps.status, 'built')))
      .returning({ id: pendingOps.id });
    if (!claimed.length) throw new TRPCError({ code: 'CONFLICT', message: 'already being submitted' });

    const op = userOpFromJson(p.op as Record<string, string>);
    op.signature = encodeWebAuthnSignature(input.assertion as RawAssertion, ctx.svc.usePrecompiled);
    try {
      const r = await ctx.svc.bundler.send(op);
      const status = r.success ? ('done' as const) : ('failed' as const);
      const error = r.success
        ? null
        : `the operation reverted${r.revertReason ? ` (${r.revertReason.slice(0, 74)})` : ''}`;
      await db.update(pendingOps).set({ status, txHash: r.txHash, error }).where(eq(pendingOps.id, p.id));
      if (r.success) await afterLanded(ctx, acct.id, p.kind, p.summary as Record<string, unknown>, r.txHash);
      return { status, txHash: r.txHash, error };
    } catch (e) {
      const error = (e instanceof Error ? e.message : String(e)).split('\n')[0]?.slice(0, 300) ?? 'failed';
      await db.update(pendingOps).set({ status: 'failed', error }).where(eq(pendingOps.id, p.id));
      return { status: 'failed' as const, txHash: null, error };
    }
  }),

  /** Ops the account built that are not finished yet (lets the UI resume after a reload of the page). */
  pending: authedSvc.query(async ({ ctx }) => {
    const acct = await accountOf(ctx.auth.db, ctx.account);
    const rows = await ctx.auth.db
      .select({ id: pendingOps.id, kind: pendingOps.kind, status: pendingOps.status })
      .from(pendingOps)
      .where(and(eq(pendingOps.accountId, acct.id), inArray(pendingOps.status, ['submitting'])));
    return rows;
  }),
});
