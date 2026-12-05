/**
 * Web-app procedures (M8a): passkey registration and sign-in, card, reload, refund, cashback claim, freeze, and the
 * build -> (browser checks + passkey signs) -> submit path for UserOperations. Everything is bound to the session
 * account; the UI never names an account, a card or a destination.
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
  pendingOps,
  reloadOrders,
} from '@zelto/db';
import { issueCardFor } from '@zelto/filler';
import { and, desc, eq, gt, inArray, isNull, lte } from 'drizzle-orm';
import {
  type Address,
  encodeFunctionData,
  erc20Abi,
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
import { type ApiServices, authedSvc, t, withSvc } from './trpc';

export const NONCE_TTL_MS = 5 * 60_000;
export const STEP_UP_TTL_MS = 60_000;
export const OP_TTL_MS = 5 * 60_000;
const CLAIM_PERIOD_MS = 180 * 86_400_000;
export const FAUCET_AMOUNT = 100_000_000n; // 100 tUSDC

const escrowAbi = parseAbi([
  'struct Config { uint128 minReload; uint128 perReload; uint128 perAccountDay; uint128 globalDay; uint64 timeout; uint16 feeBps; uint16 costBps; uint128 costFlat; }',
  'function quote(uint256 amount) view returns (uint256 cost, uint256 fee, uint256 total)',
  'function config() view returns (Config)',
  'function open(bytes32 cardRef, uint256 amount, bytes32 orderRef) returns (uint256)',
  'function refund(uint256 id)',
]);
const mintAbi = parseAbi(['function mint(address to, uint256 amount)']);
/** ZeroDev WebAuthn validator storage: the passkey currently installed on an account. */
const webAuthnValidatorAbi = parseAbi([
  'function webAuthnValidatorStorage(address account) view returns (uint256 pubKeyX, uint256 pubKeyY)',
]);
const WEBAUTHN_VALIDATOR: Address = INFRA.WEBAUTHN_VALIDATOR_V003;

// ------------------------------------------------------------------ inputs

const hex = z.string().refine((v) => isHex(v), 'not hex');
const b64 = z.string().regex(/^[A-Za-z0-9_-]{16,512}$/, 'not base64url');
const assertion = z.object({
  credentialId: b64,
  authenticatorData: hex,
  clientDataJSON: z.string().max(4_096),
  signature: hex,
});
/** Dollars with at most 2 decimals (the card is in cents). */
const usd = z.string().regex(/^\d{1,7}(\.\d{1,2})?$/, 'enter an amount with up to two decimals');
const coord = z.string().regex(/^0x[0-9a-fA-F]{64}$/, 'not a 32-byte coordinate');

// ------------------------------------------------------------------ helpers

const bad = (message: string): never => {
  throw new TRPCError({ code: 'BAD_REQUEST', message });
};
const now = (ctx: { auth: { now?: () => Date } }) => ctx.auth.now?.() ?? new Date();
/** Latest block time: what the contracts judge windows and deadlines by. */
const chainTime = async (svc: ApiServices) =>
  new Date(Number((await svc.publicClient.getBlock()).timestamp) * 1000);

async function accountOf(db: Db, address: Address) {
  const [a] = await db
    .select()
    .from(accounts)
    .where(eq(accounts.address, getAddress(address)));
  if (!a) throw new TRPCError({ code: 'NOT_FOUND', message: 'account not found' });
  return a;
}

async function passkeyOf(db: Db, accountId: string): Promise<StoredPasskey> {
  const [p] = await db
    .select()
    .from(passkeys)
    .where(eq(passkeys.accountId, accountId))
    .orderBy(desc(passkeys.createdAt))
    .limit(1);
  if (!p)
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'this account has no passkey registered here',
    });
  return { credentialId: p.credentialId, pubX: p.pubX as Hex, pubY: p.pubY as Hex, rpId: p.rpId };
}

async function cardOf(db: Db, accountId: string) {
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

type Kind = 'reload' | 'refund' | 'claim' | 'revoke' | 'faucet';

/** Builds an unsigned op for `calls` (+ any claimable cashback), stores it, returns it for the browser to check. */
async function buildOp(
  ctx: { auth: { db: Db; now?: () => Date }; svc: ApiServices; account: Address },
  kind: Kind,
  calls: Call[],
  summary: Record<string, unknown>,
) {
  const db = ctx.auth.db;
  const acct = await accountOf(db, ctx.account);
  const key = await passkeyOf(db, acct.id);
  // The distributor accepts a claim once block.timestamp >= claimableAt: select by chain time, not this server's clock.
  const claims = await claimable(db, ctx.svc, ctx.account, acct.id, await chainTime(ctx.svc));
  const all = [...calls, ...claims.calls];
  if (!all.length) bad('nothing to do');
  const { op, userOpHash } = await buildUnsignedUserOp(ctx.svc.publicClient, key, ctx.account, all, {
    callGasLimit: 250_000n + 150_000n * BigInt(all.length),
  });
  const full = { kind, ...summary, claims: claims.lines };
  const [row] = await db
    .insert(pendingOps)
    .values({
      accountId: acct.id,
      kind,
      userOpHash,
      op: userOpToJson(op),
      summary: full,
      status: 'built',
      expiresAt: new Date(now(ctx).getTime() + OP_TTL_MS),
    })
    .returning({ id: pendingOps.id });
  return { id: row?.id as string, op: userOpToJson(op), summary: full, credentialId: key.credentialId };
}

async function usdcBalance(svc: ApiServices, account: Address) {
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
    if (!p) throw new TRPCError({ code: 'UNAUTHORIZED', message: 'unknown passkey' });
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
    const code = await ctx.svc.publicClient.getCode({ address: acct.address as Address });
    if (code && code !== '0x') {
      const [x, y] = await ctx.svc.publicClient
        .readContract({
          address: WEBAUTHN_VALIDATOR,
          abi: webAuthnValidatorAbi,
          functionName: 'webAuthnValidatorStorage',
          args: [acct.address as Address],
        })
        .catch(() => [0n, 0n] as const);
      if (x !== BigInt(key.pubX) || y !== BigInt(key.pubY))
        throw new TRPCError({
          code: 'UNAUTHORIZED',
          message: 'this passkey is no longer installed on the account',
        });
    }
    const at = now(ctx);
    await takeChallenge(db, nonce, 'login', at, null);
    await db.update(passkeys).set({ lastUsedAt: at }).where(eq(passkeys.credentialId, key.credentialId));
    const s = await issueSession(ctx.auth, acct.address as Address);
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
    return {
      usdc: usdc.toString(),
      cardCents,
      /** Latest block time: cashback windows and refund deadlines are judged by the chain, not the device clock. */
      chainTime: at.toISOString(),
      pendingReloads: open.reduce((s, o) => s + parseUnits(o.amount, 6), 0n).toString(),
      frozen: acct.frozen,
    };
  }),

  /** Newest first: reloads (open / filled / refunded), cashback claims, card transactions. */
  history: authedSvc.query(async ({ ctx }) => {
    const db = ctx.auth.db;
    const acct = await accountOf(db, ctx.account);
    const card = await cardOf(db, acct.id);
    const orders = await db
      .select()
      .from(reloadOrders)
      .where(eq(reloadOrders.accountId, acct.id))
      .orderBy(desc(reloadOrders.createdAt))
      .limit(100);
    const claims = await db
      .select()
      .from(cashbackClaims)
      .where(eq(cashbackClaims.account, ctx.account))
      .orderBy(desc(cashbackClaims.at))
      .limit(100);
    const txns = card
      ? await db
          .select()
          .from(cardTxns)
          .where(eq(cardTxns.cardId, card.id))
          .orderBy(desc(cardTxns.at))
          .limit(100)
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
        auto: o.auto,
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
    return items.sort((a, b) => (a.at < b.at ? 1 : -1)).slice(0, 150);
  }),
};

export const cardRouter = t.router({
  get: authedSvc.query(async ({ ctx }) => {
    const acct = await accountOf(ctx.auth.db, ctx.account);
    const c = await cardOf(ctx.auth.db, acct.id);
    if (!c) return null;
    return { status: c.status, last4: c.last4, cardRef: c.cardRef as Hex, frozen: acct.frozen };
  }),

  /** One card per account; retrying returns the same card. */
  create: authedSvc.mutation(async ({ ctx }) => {
    const db = ctx.auth.db;
    const acct = await accountOf(db, ctx.account);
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
    const q = await quoteOf(ctx.svc, input.amount);
    const cfg = await ctx.svc.publicClient.readContract({
      address: ctx.svc.deployment.reloadEscrow,
      abi: escrowAbi,
      functionName: 'config',
    });
    return {
      ...str(q),
      min: cfg.minReload.toString(),
      max: cfg.perReload.toString(),
      timeoutS: Number(cfg.timeout),
    };
  }),

  build: authedSvc.input(z.object({ amount: usd })).mutation(async ({ ctx, input }) => {
    const db = ctx.auth.db;
    const acct = await accountOf(db, ctx.account);
    if (acct.frozen)
      throw new TRPCError({ code: 'FORBIDDEN', message: 'the card is frozen: unfreeze it to reload' });
    const card = await cardOf(db, acct.id);
    if (card?.status !== 'issued') bad('the card is not issued yet');
    const q = await quoteOf(ctx.svc, input.amount);
    if ((await usdcBalance(ctx.svc, ctx.account)) < q.total)
      bad('not enough USDC for this reload and its fees');
    const orderRef = keccak256(toHex(crypto.getRandomValues(new Uint8Array(32))));
    const { reloadEscrow, usdc } = ctx.svc.deployment;
    return buildOp(
      ctx,
      'reload',
      [
        {
          to: usdc,
          data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [reloadEscrow, q.total] }),
        },
        {
          to: reloadEscrow,
          data: encodeFunctionData({
            abi: escrowAbi,
            functionName: 'open',
            args: [(card as { cardRef: Hex }).cardRef, q.amount, orderRef],
          }),
        },
      ],
      str(q),
    );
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

export const opsRouter = t.router({
  /** Claim every claimable cashback epoch (claims are also added to any other op built). */
  claimBuild: authedSvc.mutation(({ ctx }) => buildOp(ctx, 'claim', [], {})),

  /** Testnet only: 100 test USDC minted to the account. */
  faucetBuild: authedSvc.mutation(({ ctx }) => {
    if (!ctx.svc.testnet) throw new TRPCError({ code: 'FORBIDDEN', message: 'testnet only' });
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
      if (r.success && p.kind === 'revoke') {
        await db
          .update(autoreloadPolicies)
          .set({ active: false })
          .where(eq(autoreloadPolicies.accountId, acct.id));
      }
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
