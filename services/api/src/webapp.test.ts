import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { createTRPCClient, httpLink, TRPCClientError } from '@trpc/client';
import {
  encodeWebAuthnSignature,
  newSoftPasskey,
  type RawAssertion,
  type SoftPasskeyData,
  softAssertion,
  toSoftWebAuthnKey,
  type UserOpResult,
} from '@zelto/account';
import { IzipayClient } from '@zelto/cards';
import { deploymentFor } from '@zelto/chain';
import { decodeKernelCalls, devicePublicKey, fromB64url, newDeviceKey, openFromServer } from '@zelto/client';
import {
  accounts,
  autoreloadRuns,
  cards,
  cardTxns,
  passkeys,
  payments,
  pendingOps,
  reloadOrders,
  riskEvents,
} from '@zelto/db';
import { testDb } from '@zelto/db/testing';
import { sandboxPayer } from '@zelto/filler';
import { createMock } from '@zelto/izipay-mock';
import { logEvent, setHold } from '@zelto/risk';
import { eq } from 'drizzle-orm';
import { PDFDocument } from 'pdf-lib';
import {
  type Address,
  decodeFunctionData,
  erc20Abi,
  getAddress,
  type Hex,
  isAddressEqual,
  keccak256,
  parseAbi,
  toHex,
} from 'viem';
import type { UserOperation } from 'viem/account-abstraction';
import { createApp } from './app';
import type { AuthConfig } from './auth';
import type { AppRouter } from './router';
import { type ActivityItem, buildStatement, statementCsv } from './statements';
import type { ApiServices } from './trpc';
import { DEFAULT_RULES } from './web-autoreload';
import { savePending } from './webapp';

const ORIGIN = 'http://localhost:4178';
const RP = 'localhost';
const secret = new TextEncoder().encode('test-secret-test-secret-test-secret!');

let db: Awaited<ReturnType<typeof testDb>>;
let mock: ReturnType<typeof createMock>;
let clock: Date;
let auth: AuthConfig;
let svc: ApiServices;
let chain: {
  code: Hex;
  onchainKey: readonly [bigint, bigint];
  /** Extra contract reads by function name (M8b). */
  reads?: Record<string, (args: readonly unknown[], address: Address) => unknown>;
  /** Relayer balance for the gas floor (M8c); default 1 ETH. */
  balance?: bigint;
};
let sent: UserOperation<'0.7'>[];

const KEY = 'izpk_test_webapp';
const SECRET_ = 'izps_test_webapp_secret';

beforeAll(async () => {
  db = await testDb();
  mock = createMock({
    port: 0,
    apiKey: KEY,
    apiSecret: SECRET_,
    webhookUrl: 'http://127.0.0.1:9/',
    webhookSecret: 'w',
    stepDelayMs: 1,
  });
});
afterAll(async () => {
  mock.stop();
  await db.close();
});

beforeEach(async () => {
  await db.reset();
  mock.state.reset();
  clock = new Date('2026-12-05T12:00:00Z');
  chain = { code: '0x', onchainKey: [0n, 0n] };
  sent = [];
  auth = {
    db: db.db,
    verify: async () => false,
    jwtSecret: secret,
    domain: 'localhost:4178',
    uri: ORIGIN,
    chainId: 46630,
    now: () => clock,
  };
  const izipay = new IzipayClient({
    baseUrl: `${mock.url}/api/v1`,
    apiKey: KEY,
    apiSecret: SECRET_,
    sandbox: true,
  });
  svc = {
    // Only what these tests reach; the anvil end-to-end (scripts/m8a-e2e.ts) covers building ops on a real chain.
    publicClient: {
      chain: { id: 46630 },
      getCode: async () => chain.code,
      getBalance: async () => chain.balance ?? 10n ** 18n,
      getBlock: async () => ({ timestamp: BigInt(Math.floor(clock.getTime() / 1000)) }),
      estimateFeesPerGas: async () => ({ maxFeePerGas: 2n, maxPriorityFeePerGas: 1n }),
      request: async ({ method }: { method: string }) => {
        if (method === 'eth_chainId') return '0xb626';
        throw new Error(`unexpected request ${method}`);
      },
      readContract: async ({
        functionName,
        args,
        address,
      }: {
        functionName: string;
        args?: readonly unknown[];
        address: Address;
      }) => {
        const extra = chain.reads?.[functionName];
        if (extra) return extra(args ?? [], address);
        if (functionName === 'webAuthnValidatorStorage') return chain.onchainKey;
        throw new Error(`unexpected read ${functionName}`);
      },
    } as never,
    bundler: {
      name: 'fake',
      send: async (op: UserOperation<'0.7'>): Promise<UserOpResult> => {
        sent.push(op);
        return {
          userOpHash: '0x01',
          txHash: keccak256(toHex(`tx${sent.length}`)),
          success: true,
          actualGasCost: 1n,
        };
      },
    },
    deployment: deploymentFor(46630),
    usePrecompiled: true,
    webauthn: { rpId: RP, origins: [ORIGIN] },
    izipay,
    payer: sandboxPayer(izipay),
    cardEmailDomain: 'relay.zelto.test',
    testnet: false,
  };
});

function client(token?: string, opts: { ip?: string; trustProxy?: boolean } = {}) {
  const app = createApp(auth, { services: svc, trustProxy: opts.trustProxy ?? true });
  const headers: Record<string, string> = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (opts.ip) headers['x-real-ip'] = opts.ip;
  return createTRPCClient<AppRouter>({
    links: [
      httpLink({
        url: 'http://api.test/trpc',
        fetch: async (input, init) => app.fetch(new Request(input as RequestInfo, init as RequestInit)),
        headers,
      }),
    ],
  });
}
/** The tRPC error code thrown by a server function called directly. */
const serverCode = (p: Promise<unknown>) =>
  p.then(
    () => 'ok',
    (e) => (e as { code?: string }).code,
  );
const code = (p: Promise<unknown>) =>
  p.then(
    () => 'ok',
    (e) => (e instanceof TRPCClientError ? e.data?.code : String(e)),
  );

/** A browser-like assertion from a software passkey (DER signature, as WebAuthn returns it). */
const assert = (pk: SoftPasskeyData, challenge: Uint8Array): RawAssertion => softAssertion(pk, challenge);

/** An account with a registered passkey (what account.register stores; its address derivation needs a chain). */
async function seeded(): Promise<{ pk: SoftPasskeyData; address: Address; accountId: string }> {
  const pk = newSoftPasskey(RP, ORIGIN);
  const key = toSoftWebAuthnKey(pk, () => true);
  const address = getAddress(keccak256(toHex(pk.credentialId)).slice(0, 42));
  const [a] = await db.db.insert(accounts).values({ address }).returning();
  await db.db.insert(passkeys).values({
    credentialId: pk.credentialId,
    accountId: a?.id as string,
    pubX: toHex(key.pubX, { size: 32 }),
    pubY: toHex(key.pubY, { size: 32 }),
    rpId: RP,
  });
  return { pk, address, accountId: a?.id as string };
}

async function signIn(pk: SoftPasskeyData) {
  const { challenge } = await client().auth.passkeyBegin.mutate();
  return client().auth.passkeyFinish.mutate({ assertion: assert(pk, fromB64url(challenge)) });
}

describe('passkey sign-in', () => {
  test('one touch: challenge -> assertion -> session; the challenge is single use', async () => {
    const { pk, address } = await seeded();
    const { challenge, rpId } = await client().auth.passkeyBegin.mutate();
    expect(rpId).toBe(RP);
    const assertion = assert(pk, fromB64url(challenge));
    const s = await client().auth.passkeyFinish.mutate({ assertion });
    expect(s.address).toBe(address);
    expect((await client(s.token).account.get.query()).address).toBe(address);
    expect(await code(client().auth.passkeyFinish.mutate({ assertion }))).toBe('UNAUTHORIZED');
  });

  test('refused: wrong origin, unknown passkey, expired challenge, replaced key on a deployed account', async () => {
    const { pk } = await seeded();
    const begin = async () => fromB64url((await client().auth.passkeyBegin.mutate()).challenge);
    const evil = { ...pk, origin: 'https://evil.test' };
    expect(await code(client().auth.passkeyFinish.mutate({ assertion: assert(evil, await begin()) }))).toBe(
      'UNAUTHORIZED',
    );
    const stranger = newSoftPasskey(RP, ORIGIN);
    expect(
      await code(client().auth.passkeyFinish.mutate({ assertion: assert(stranger, await begin()) })),
    ).toBe('UNAUTHORIZED');
    const old = await begin();
    clock = new Date(clock.getTime() + 6 * 60_000);
    expect(await code(client().auth.passkeyFinish.mutate({ assertion: assert(pk, old) }))).toBe(
      'UNAUTHORIZED',
    );

    chain = { code: '0x60', onchainKey: [1n, 2n] }; // deployed, another passkey installed on chain
    expect(await code(client().auth.passkeyFinish.mutate({ assertion: assert(pk, await begin()) }))).toBe(
      'UNAUTHORIZED',
    );
    const key = toSoftWebAuthnKey(pk, () => true);
    chain = { code: '0x60', onchainKey: [key.pubX, key.pubY] }; // still installed: fine
    expect(await code(client().auth.passkeyFinish.mutate({ assertion: assert(pk, await begin()) }))).toBe(
      'ok',
    );
  });

  test('refresh slides the 15-minute session up to 12 h after sign-in', async () => {
    const { pk } = await seeded();
    let s = await signIn(pk);
    for (let h = 0; h < 11; h++) {
      clock = new Date(clock.getTime() + 10 * 60_000); // refresh every 10 min… compressed: jump an hour each time
      s = await client().auth.refresh.mutate({ token: s.token });
      clock = new Date(clock.getTime() + 50 * 60_000);
      expect(await code(client().auth.refresh.mutate({ token: s.token }))).toBe('UNAUTHORIZED'); // expired by now
      clock = new Date(clock.getTime() - 50 * 60_000);
      clock = new Date(clock.getTime() + 10 * 60_000);
      s = await client().auth.refresh.mutate({ token: s.token });
    }
    clock = new Date(new Date('2026-12-05T12:00:00Z').getTime() + 12 * 3_600_000 - 60_000);
    expect(await code(client().auth.refresh.mutate({ token: s.token }))).toBe('UNAUTHORIZED');
  });
});

describe('card', () => {
  test('one card per account, details only with a fresh passkey touch, encrypted to the device', async () => {
    const { pk, accountId } = await seeded();
    const s = await signIn(pk);
    const me = client(s.token);
    const first = await me.card.create.mutate();
    const again = await me.card.create.mutate();
    expect(again.cardRef).toBe(first.cardRef);
    await db.db.update(cards).set({ status: 'issued' }).where(eq(cards.accountId, accountId)); // webhook stand-in

    const device = await newDeviceKey();
    const begin = await me.card.secretsBegin.mutate();
    const assertion = assert(pk, fromB64url(begin.challenge));
    const sealed = await me.card.secrets.mutate({ assertion, devicePub: await devicePublicKey(device) });
    const plain = JSON.parse(await openFromServer(device, sealed));
    expect(plain.number.replace(/\s/g, '')).toMatch(/^\d{16}$/);
    expect(plain.cvv).toMatch(/^\d{3}$/);

    // replay, a login challenge, and another account's passkey are all refused
    expect(await code(me.card.secrets.mutate({ assertion, devicePub: await devicePublicKey(device) }))).toBe(
      'UNAUTHORIZED',
    );
    const login = await client().auth.passkeyBegin.mutate();
    expect(
      await code(
        me.card.secrets.mutate({
          assertion: assert(pk, fromB64url(login.challenge)),
          devicePub: await devicePublicKey(device),
        }),
      ),
    ).toBe('UNAUTHORIZED');
    const other = await seeded();
    const b2 = await me.card.secretsBegin.mutate();
    expect(
      await code(
        me.card.secrets.mutate({
          assertion: assert(other.pk, fromB64url(b2.challenge)),
          devicePub: await devicePublicKey(device),
        }),
      ),
    ).toBe('UNAUTHORIZED');
    expect(await code(client().card.secretsBegin.mutate())).toBe('UNAUTHORIZED');
  });

  test('freeze blocks reloads (Zelto side), unfreeze clears it', async () => {
    const { pk } = await seeded();
    const me = client((await signIn(pk)).token);
    expect(await me.card.freeze.mutate()).toEqual({ frozen: true, op: null });
    expect(await code(me.reload.build.mutate({ amount: '20' }))).toBe('FORBIDDEN');
    expect((await me.account.get.query()).frozen).toBe(true);
    expect(await me.card.unfreeze.mutate()).toEqual({ frozen: false });
    expect((await me.account.get.query()).frozen).toBe(false);
  });
});

describe('ops.submit', () => {
  async function pending(accountId: string, hash: Hex, expiresAt = new Date(clock.getTime() + 60_000)) {
    const op = {
      sender: '0x1111111111111111111111111111111111111111',
      nonce: '1',
      callData: '0x',
      callGasLimit: '1',
      verificationGasLimit: '1',
      preVerificationGas: '1',
      maxFeePerGas: '1',
      maxPriorityFeePerGas: '1',
      signature: '0x',
    };
    const [r] = await db.db
      .insert(pendingOps)
      .values({
        accountId,
        kind: 'claim',
        userOpHash: hash,
        op,
        summary: { kind: 'claim', claims: [] },
        status: 'built',
        expiresAt,
      })
      .returning({ id: pendingOps.id });
    return r?.id as string;
  }
  const hashBytes = (h: Hex) => new Uint8Array(Buffer.from(h.slice(2), 'hex'));

  test('the passkey must sign exactly this op; the signature is attached as the validator expects; idempotent', async () => {
    const { pk, accountId } = await seeded();
    const me = client((await signIn(pk)).token);
    const hash = keccak256(toHex('op-1'));
    const id = await pending(accountId, hash);

    const wrong = assert(pk, hashBytes(keccak256(toHex('another op'))));
    expect(await code(me.ops.submit.mutate({ id, assertion: wrong }))).toBe('UNAUTHORIZED');
    expect(sent.length).toBe(0);

    const right = assert(pk, hashBytes(hash));
    const r = await me.ops.submit.mutate({ id, assertion: right });
    expect(r.status).toBe('done');
    expect(sent.length).toBe(1);
    expect(sent[0]?.signature).toBe(encodeWebAuthnSignature(right, true));
    expect(await me.ops.submit.mutate({ id, assertion: right })).toEqual(r); // stored result, not sent twice
    expect(sent.length).toBe(1);
  });

  test('the same op built again before signing reuses its row; never once submitted', async () => {
    const { accountId } = await seeded();
    const v = {
      accountId,
      kind: 'faucet' as const,
      userOpHash: keccak256(toHex('same-op')),
      op: { sender: '0x1111111111111111111111111111111111111111', nonce: '1', signature: '0x' },
      summary: { kind: 'faucet', claims: [] },
      expiresAt: new Date(clock.getTime() + 60_000),
    };
    const first = await savePending(db.db, v);
    const later = new Date(clock.getTime() + 120_000);
    expect(await savePending(db.db, { ...v, expiresAt: later })).toBe(first);
    const [row] = await db.db.select().from(pendingOps).where(eq(pendingOps.id, first));
    expect(row?.expiresAt.getTime()).toBe(later.getTime());
    await db.db.update(pendingOps).set({ status: 'submitting' }).where(eq(pendingOps.id, first));
    expect(await serverCode(savePending(db.db, v))).toBe('CONFLICT');
    const other = await seeded(); // another account can never take the row over
    await db.db.update(pendingOps).set({ status: 'built' }).where(eq(pendingOps.id, first));
    expect(await serverCode(savePending(db.db, { ...v, accountId: other.accountId }))).toBe('CONFLICT');
  });

  test("another account's op is not found; an expired op is refused", async () => {
    const a = await seeded();
    const b = await seeded();
    const id = await pending(a.accountId, keccak256(toHex('a-op')));
    const meB = client((await signIn(b.pk)).token);
    expect(
      await code(meB.ops.submit.mutate({ id, assertion: assert(b.pk, hashBytes(keccak256(toHex('a-op')))) })),
    ).toBe('NOT_FOUND');
    const meA = client((await signIn(a.pk)).token);
    const old = await pending(a.accountId, keccak256(toHex('old')), new Date(clock.getTime() - 1));
    expect(
      await code(
        meA.ops.submit.mutate({ id: old, assertion: assert(a.pk, hashBytes(keccak256(toHex('old')))) }),
      ),
    ).toBe('BAD_REQUEST');
  });

  test('the faucet exists on testnets only; responses are never cached', async () => {
    const { pk } = await seeded();
    const token = (await signIn(pk)).token;
    expect(await code(client(token).ops.faucetBuild.mutate())).toBe('FORBIDDEN');
    const res = await createApp(auth, { services: svc }).fetch(
      new Request('http://api.test/trpc/account.get', { headers: { authorization: `Bearer ${token}` } }),
    );
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  test('public testnet: test USDC once a day per account', async () => {
    svc.testnet = true;
    const { pk, accountId } = await seeded();
    const me = client((await signIn(pk)).token);
    const faucetAt = async (at: Date, status: 'done' | 'failed' = 'done') =>
      db.db.insert(pendingOps).values({
        accountId,
        kind: 'faucet',
        userOpHash: keccak256(toHex(`faucet-${at.toISOString()}-${status}`)),
        op: {},
        summary: { kind: 'faucet', claims: [] },
        status,
        expiresAt: at,
        createdAt: at,
      });
    await faucetAt(new Date(clock.getTime() - 25 * 3_600_000)); // yesterday's: no longer counts
    await faucetAt(new Date(clock.getTime() - 3_600_000), 'failed'); // a failed one never counts
    expect(await code(me.ops.faucetBuild.mutate())).not.toBe('FORBIDDEN');
    await faucetAt(new Date(clock.getTime() - 2 * 3_600_000 - 30 * 60_000));
    const e = await me.ops.faucetBuild.mutate().then(
      () => null,
      (x: TRPCClientError<AppRouter>) => x,
    );
    expect(e?.data?.code).toBe('FORBIDDEN');
    expect(e?.message).toBe('Test USDC can be added once a day. Try again in 21 h 30 min.');
  });

  test('public testnet: below the relayer gas floor no operation is built', async () => {
    svc.testnet = true;
    svc.relayerFloor = {
      address: '0x8f877A73EBC5786722fFE9488128B712F1AeF0E4',
      minWei: 2_000_000_000_000_000n,
    };
    chain.balance = 1_999_999_999_999_999n;
    const { pk } = await seeded();
    const me = client((await signIn(pk)).token);
    const e = await me.ops.faucetBuild.mutate().then(
      () => null,
      (x: TRPCClientError<AppRouter>) => x,
    );
    expect(e?.data?.code).toBe('PRECONDITION_FAILED');
    expect(e?.message).toBe('Testnet is busy: try again later. Nothing was sent.');
  });

  test('a sandbox card says it is a test card', async () => {
    const { pk, accountId } = await seeded();
    await issuedCard(accountId);
    const me = client((await signIn(pk)).token);
    expect((await me.card.get.query())?.test).toBe(true);
  });
});

// ------------------------------------------------------------------ M8b

const V2 = '0x66c6DDc8e1ad22c9Ad771BBB4AccE8c05e110873' as Address;
/** ReloadEscrow.quote on ESCROW_CONFIG's terms (cost = $1.77 + 3.10%, fee = 1.50%, both rounded up). */
const testnetQuote = ([a]: readonly unknown[]) => {
  const amount = a as bigint;
  const up = (x: bigint, bps: bigint) => (x * bps + 9_999n) / 10_000n;
  const cost = 1_770_000n + up(amount, 310n);
  const fee = up(amount, 150n);
  return [cost, fee, amount + cost + fee];
};

const ESCROW_CONFIG = {
  minReload: 5_000_000n,
  perReload: 500_000_000n,
  perAccountDay: 1_000_000_000n,
  globalDay: 0n,
  timeout: 900n,
  feeBps: 150,
  costBps: 310,
  costFlat: 1_770_000n,
};

async function issuedCard(accountId: string) {
  const [c] = await db.db
    .insert(cards)
    .values({
      accountId,
      provider: 'izipay',
      providerCardId: `card_${accountId.slice(0, 8)}`,
      cardRef: keccak256(toHex(accountId)),
      salt: '0x01',
      status: 'issued',
    })
    .returning();
  return c as typeof cards.$inferSelect;
}

/** A pending op as buildOp would store it, for the after-landing tests (building needs a real chain). */
async function storedOp(accountId: string, kind: string, summary: Record<string, unknown>, tag: string) {
  const hash = keccak256(toHex(tag));
  const [r] = await db.db
    .insert(pendingOps)
    .values({
      accountId,
      kind: kind as never,
      userOpHash: hash,
      op: {
        sender: '0x1111111111111111111111111111111111111111',
        nonce: '1',
        callData: '0x',
        callGasLimit: '1',
        verificationGasLimit: '1',
        preVerificationGas: '1',
        maxFeePerGas: '1',
        maxPriorityFeePerGas: '1',
        signature: '0x',
      },
      summary: { kind, claims: [], ...summary },
      status: 'built',
      expiresAt: new Date(clock.getTime() + 60_000),
    })
    .returning({ id: pendingOps.id });
  return { id: r?.id as string, hash: new Uint8Array(Buffer.from(hash.slice(2), 'hex')) };
}

describe('M8b: Zelto numbers and payments', () => {
  test('lookup: Luhn checked first, resolved on chain, never your own number', async () => {
    const a = await seeded();
    const b = await seeded();
    chain.reads = {
      resolve: ([n]) => {
        if (n === 12345674) return b.address;
        if (n === 76543214) return a.address;
        throw new Error('execution reverted: UnknownNumber');
      },
      numberOf: () => 0,
    };
    const me = client((await signIn(a.pk)).token);
    expect((await me.pay.lookup.query({ number: '1234 5674' })).account).toBe(b.address);
    expect(await code(me.pay.lookup.query({ number: '12345675' }))).toBe('BAD_REQUEST'); // bad check digit
    expect(await code(me.pay.lookup.query({ number: '23456783' }))).toBe('NOT_FOUND');
    expect(await code(me.pay.lookup.query({ number: '76543214' }))).toBe('BAD_REQUEST'); // own number
  });

  test('a landed payment is recorded once and shows on both sides; the sender number is read after landing', async () => {
    const a = await seeded();
    const b = await seeded();
    chain.reads = { numberOf: ([acct]) => (acct === a.address ? 76543214 : 12345674) };
    const meA = client((await signIn(a.pk)).token);
    const op = await storedOp(
      a.accountId,
      'pay',
      { number: '12345674', to: b.address, amount: '5000000', passkey: a.pk.credentialId },
      'pay-1',
    );
    expect((await meA.ops.submit.mutate({ id: op.id, assertion: assert(a.pk, op.hash) })).status).toBe(
      'done',
    );
    const sentSide = (await meA.account.history.query()).find((i) => i.type === 'paid');
    expect(sentSide).toMatchObject({ amount: '-5.000000', counterparty: 12345674 });
    const meB = client((await signIn(b.pk)).token);
    const got = (await meB.account.history.query()).find((i) => i.type === 'received');
    expect(got).toMatchObject({ amount: '5.000000', counterparty: 76543214 });
  });
});

describe('M8b: auto-reload settings', () => {
  beforeEach(() => {
    svc.keeperSecret = new Uint8Array(32).fill(7);
    chain.reads = { config: () => ESCROW_CONFIG, numberOf: () => 0, quote: testnetQuote };
  });

  test('get: off by default, with defaults and the escrow limits; unavailable without the keeper secret', async () => {
    const { pk } = await seeded();
    const me = client((await signIn(pk)).token);
    const r = await me.autoreload.get.query();
    expect(r).toMatchObject({ available: true, on: false, rules: null });
    expect(r.limits).toMatchObject({
      minPerReload: '7.00', // quote($5).total on the testnet terms: the caps include costs and fees
      perReload: '500',
      perAccountDay: '1000',
      maxTarget: '10000',
      maxDays: 90,
    });
    svc.keeperSecret = undefined;
    expect((await me.autoreload.get.query()).available).toBe(false);
    expect(await code(me.autoreload.build.mutate({ ...DEFAULT_RULES }))).toBe('PRECONDITION_FAILED');
  });

  test('build is refused when frozen, without a card, or with rules outside the limits', async () => {
    const { pk, accountId } = await seeded();
    const me = client((await signIn(pk)).token);
    expect(await code(me.autoreload.build.mutate({ ...DEFAULT_RULES }))).toBe('BAD_REQUEST'); // no card
    await issuedCard(accountId);
    const bad = async (o: Partial<typeof DEFAULT_RULES>) =>
      code(me.autoreload.build.mutate({ ...DEFAULT_RULES, ...o }));
    expect(await bad({ target: '50' })).toBe('BAD_REQUEST'); // target must be above the floor
    expect(await bad({ floor: '0' })).toBe('BAD_REQUEST');
    expect(await bad({ target: '10000.01' })).toBe('BAD_REQUEST');
    expect(await bad({ maxPerReload: '4' })).toBe('BAD_REQUEST'); // under the escrow minimum
    expect(await bad({ maxPerReload: '6.99' })).toBe('BAD_REQUEST'); // a $5 reload costs $7.00 with fees
    const why = await me.autoreload.build.mutate({ ...DEFAULT_RULES, maxPerReload: '6.99' }).then(
      () => 'ok',
      (e) => (e as Error).message,
    );
    expect(why).toBe('each reload must allow at least $7.00, fees included');
    expect(await bad({ maxPerReload: '501', dailyCap: '600' })).toBe('BAD_REQUEST');
    expect(await bad({ dailyCap: '100' })).toBe('BAD_REQUEST'); // under the per-reload maximum
    expect(await bad({ dailyCap: '1001' })).toBe('BAD_REQUEST');
    expect(await code(me.autoreload.build.mutate({ ...DEFAULT_RULES, days: 91 }))).toBe('BAD_REQUEST');
    await db.db.update(accounts).set({ frozen: true }).where(eq(accounts.id, accountId));
    expect(await code(me.autoreload.build.mutate({ ...DEFAULT_RULES }))).toBe('FORBIDDEN');
  });

  test('a landed install stores the rules; a landed revoke turns them off', async () => {
    const { pk, accountId } = await seeded();
    const card = await issuedCard(accountId);
    const me = client((await signIn(pk)).token);
    const expiry = Math.floor(clock.getTime() / 1000) + 90 * 86_400;
    const install = await storedOp(
      accountId,
      'autoreload',
      {
        permissionId: '0xa1b2c3d4',
        replaces: null,
        rules: {
          floor: '50000000',
          target: '150000000',
          maxPerReload: '150000000',
          dailyCap: '300000000',
          expiry,
        },
        keyNonce: 1,
        sessionKey: '0x3333333333333333333333333333333333333333',
        cardId: card.id,
        passkey: pk.credentialId,
      },
      'ar-1',
    );
    await me.ops.submit.mutate({ id: install.id, assertion: assert(pk, install.hash) });
    const on = await me.autoreload.get.query();
    expect(on.on).toBe(true);
    expect(on.rules).toMatchObject({ floor: '50.000000', target: '150.000000', dailyCap: '300.000000' });
    const revoke = await storedOp(accountId, 'revoke', { permissionId: '0xa1b2c3d4' }, 'ar-2');
    await me.ops.submit.mutate({ id: revoke.id, assertion: assert(pk, revoke.hash) });
    expect((await me.autoreload.get.query()).on).toBe(false);
  });
});

describe('M8b: second passkey', () => {
  beforeEach(() => {
    svc.deployment = { ...svc.deployment, webAuthnValidator2: V2 };
  });

  async function second(accountId: string, pending: boolean) {
    const pk = newSoftPasskey(RP, ORIGIN);
    const key = toSoftWebAuthnKey(pk, () => true);
    await db.db.insert(passkeys).values({
      credentialId: pk.credentialId,
      accountId,
      pubX: toHex(key.pubX, { size: 32 }),
      pubY: toHex(key.pubY, { size: 32 }),
      rpId: RP,
      slot: 'second',
      pending,
    });
    return { pk, key };
  }

  test('signs in only once installed on the validator copy; sessions remember which passkey', async () => {
    const a = await seeded();
    const { pk, key } = await second(a.accountId, true);
    chain.reads = {
      webAuthnValidatorStorage: (_args, address) =>
        address === V2 ? ([key.pubX, key.pubY] as const) : ([0n, 0n] as const),
    };
    expect(await code(signIn(pk))).toBe('UNAUTHORIZED'); // still pending
    await db.db.update(passkeys).set({ pending: false }).where(eq(passkeys.credentialId, pk.credentialId));
    const s = await signIn(pk);
    const list = await client(s.token).passkeys.list.query();
    expect(list.passkeys.map((p) => [p.slot, p.current])).toEqual([
      ['primary', false],
      ['second', true],
    ]);
    expect(list.canAdd).toBe(false);
    chain.reads = { webAuthnValidatorStorage: () => [0n, 0n] as const }; // removed on chain
    expect(await code(signIn(pk))).toBe('UNAUTHORIZED');
  });

  test('an op built for one passkey cannot be submitted with the other', async () => {
    const a = await seeded();
    const { pk } = await second(a.accountId, false);
    const me = client((await signIn(a.pk)).token);
    const op = await storedOp(a.accountId, 'claim', { passkey: a.pk.credentialId }, 'other-key');
    expect(await code(me.ops.submit.mutate({ id: op.id, assertion: assert(pk, op.hash) }))).toBe(
      'UNAUTHORIZED',
    );
    expect(sent.length).toBe(0);
  });

  test('add: only one second passkey; landing activates it; remove: landing deletes it', async () => {
    const a = await seeded();
    chain.reads = { webAuthnValidatorStorage: () => [0n, 0n] as const };
    const me = client((await signIn(a.pk)).token);
    expect((await me.passkeys.list.query()).canAdd).toBe(true);
    const { pk } = await second(a.accountId, true);
    const add = await storedOp(
      a.accountId,
      'passkeyAdd',
      { credentialId: pk.credentialId, passkey: a.pk.credentialId },
      'add',
    );
    await me.ops.submit.mutate({ id: add.id, assertion: assert(a.pk, add.hash) });
    expect((await me.passkeys.list.query()).passkeys.map((p) => p.slot)).toEqual(['primary', 'second']);
    expect(
      await code(
        me.passkeys.addBuild.mutate({
          credentialId: 'A'.repeat(22),
          pubX: `0x${'1'.repeat(64)}`,
          pubY: `0x${'2'.repeat(64)}`,
        }),
      ),
    ).toBe('BAD_REQUEST');
    const rm = await storedOp(a.accountId, 'passkeyRemove', { passkey: a.pk.credentialId }, 'rm');
    await me.ops.submit.mutate({ id: rm.id, assertion: assert(a.pk, rm.hash) });
    expect((await me.passkeys.list.query()).passkeys.map((p) => p.slot)).toEqual(['primary']);
  });
});

describe('M8b: statements', () => {
  test('months with activity; CSV totals; a real PDF', async () => {
    const { pk, address, accountId } = await seeded();
    const card = await issuedCard(accountId);
    chain.reads = { numberOf: () => 12345674 };
    const at = (d: string) => new Date(`${d}T10:00:00Z`);
    const order = (id: bigint, status: 'open' | 'filled' | 'refunded', d: string) => ({
      id,
      accountId,
      cardRef: card.cardRef,
      amount: '20',
      cost: '2.39',
      fee: '0.3',
      status,
      openedTx: keccak256(toHex(`o${id}`)),
      openedBlock: 1n,
      deadline: at(d),
      createdAt: at(d),
    });
    await db.db
      .insert(reloadOrders)
      .values([
        order(1n, 'filled', '2026-11-03'),
        order(2n, 'refunded', '2026-11-04'),
        order(3n, 'filled', '2026-10-30'),
      ]);
    const txn = (id: string, type: string, isCredit: boolean, amount: string, merchant: string) => ({
      id,
      cardId: card.id,
      at: at('2026-11-05'),
      type,
      isCredit,
      amount,
      currency: 'USD',
      merchant,
      status: 'settled',
    });
    await db.db
      .insert(cardTxns)
      .values([
        txn('t1', 'purchase', false, '12.5', '=HYPERLINK("x")'),
        txn('t2', 'refund', true, '2.5', 'Shop'),
        txn('t3', 'topup', true, '20', 'Top-up'),
      ]);
    await db.db.insert(payments).values({
      fromAccountId: accountId,
      toAddress: '0x4444444444444444444444444444444444444444',
      toNumber: 23456781,
      amount: '7',
      txHash: keccak256(toHex('p1')),
      at: at('2026-11-06'),
    });
    // order 1 was opened by the keeper (its run recorded the transaction): an automatic reload
    await db.db
      .insert(autoreloadRuns)
      .values({ accountId, decision: 'opened', amountUsd: '20', txHash: keccak256(toHex('o1')) });
    const me = client((await signIn(pk)).token);
    expect(await me.statements.list.query()).toEqual(['2026-11', '2026-10']);
    const hist = await me.account.history.query();
    expect(hist.filter((i) => i.type === 'reload').map((i) => [i.orderId, i.auto])).toEqual([
      ['2', false],
      ['1', true],
      ['3', false],
    ]);

    const csv = await me.statements.get.mutate({ month: '2026-11', format: 'csv' });
    expect(csv.filename).toBe('Zelto-Statement-2026-11.csv');
    const text = Buffer.from(csv.base64, 'base64').toString('utf8');
    expect(text).toContain(address);
    expect(text).toContain('"1234 5674"');
    expect(text).toContain('"Card reloads (filled)","20.00"');
    expect(text).toContain('"Reload fees","2.69"');
    expect(text).toContain('"Reloads refunded to you","20.00"');
    expect(text).toContain('"Card purchases","12.50"');
    expect(text).toContain('"Card refunds","2.50"');
    expect(text).toContain('"Payments sent","7.00"');
    expect(text).toContain(`"'=HYPERLINK(""x"")"`); // formula neutralised
    expect(text).not.toContain('Top-up'); // card top-ups are the reload lines

    const pdf = await me.statements.get.mutate({ month: '2026-11', format: 'pdf' });
    const bytes = Buffer.from(pdf.base64, 'base64');
    expect(bytes.subarray(0, 5).toString()).toBe('%PDF-');
    const doc = await PDFDocument.load(bytes);
    expect(doc.getTitle()).toBe('Zelto statement 2026-11');
    expect(doc.getPageCount()).toBe(1);
    expect(await code(me.statements.get.mutate({ month: '2027-13', format: 'csv' }))).toBe('BAD_REQUEST');
  });

  test('builder: month bounds in UTC, lines oldest first, never-say words absent', () => {
    const items = [
      { id: 'a', type: 'cashback', at: '2026-11-30T23:59:59Z', status: 'claimed', amount: '1.5', fee: '0' },
      { id: 'b', type: 'cashback', at: '2026-12-01T00:00:00Z', status: 'claimed', amount: '9', fee: '0' },
      {
        id: 'c',
        type: 'received',
        at: '2026-11-01T00:00:00Z',
        status: 'settled',
        amount: '3',
        fee: '0',
        counterparty: 12345674,
      },
    ] as ActivityItem[];
    const s = buildStatement(items, '2026-11');
    expect(s.lines.map((l) => l.type)).toEqual(['Payment received', 'Cashback']);
    expect(s.totals).toMatchObject({ cashback: 1.5, received: 3 });
    const csv = statementCsv(s, {
      month: '2026-11',
      address: '0x1',
      number: null,
      testnet: true,
      generatedAt: clock,
    });
    expect(csv).toContain('TESTNET');
    for (const word of ['earn', 'bank', 'deposit', 'yield', 'guaranteed', 'prepaid', 'anonymous'])
      expect(csv.toLowerCase()).not.toContain(word);
  });
});

describe('M9a: risk controls', () => {
  const IR = '203.0.113.7';
  const US = '198.51.100.7';
  const PAUSED = 'FORBIDDEN: Reloads are paused on this account. Contact Zelto support.';
  const REGION = "FORBIDDEN: Card ordering and reloads aren't available in your region.";
  const msg = (p: Promise<unknown>) =>
    p.then(
      () => 'ok',
      (e) => (e instanceof TRPCClientError ? `${e.data?.code}: ${e.message}` : String(e)),
    );
  const hold = async (accountId: string) =>
    setHold(db.db, {
      accountId,
      reason: 'test',
      eventId: await logEvent(db.db, { accountId, kind: 'hold_set', action: 'hold', detail: {} }),
    });

  beforeEach(() => {
    svc.keeperSecret = new Uint8Array(32).fill(7);
    svc.risk = { country: (ip) => (ip === IR ? 'IR' : ip === US ? 'US' : null), blocked: new Set(['IR']) };
    chain.reads = {
      config: () => ESCROW_CONFIG,
      accountDayTotal: () => 0n,
      quote: ([a]) => [1_000_000n, 1_000_000n, (a as bigint) + 2_000_000n],
      balanceOf: () => 0n,
      numberOf: () => 0,
    };
  });

  test('a held account is refused a card, reloads and auto-reload; quote and balance say so', async () => {
    const { pk, accountId } = await seeded();
    await issuedCard(accountId);
    await hold(accountId);
    const me = client((await signIn(pk)).token);
    const eventsBefore = await db.db.select().from(riskEvents);
    expect(await msg(me.card.create.mutate())).toBe(PAUSED);
    expect(await msg(me.reload.build.mutate({ amount: '20' }))).toBe(PAUSED);
    expect(await msg(me.autoreload.build.mutate({ ...DEFAULT_RULES }))).toBe(PAUSED);
    // a held refusal is not a new event: the hold itself is already on record
    expect(await db.db.select().from(riskEvents)).toHaveLength(eventsBefore.length);
    expect(await me.reload.quote.query({ amount: '20' })).toMatchObject({
      held: true,
      capLeft: '0',
      blocked: false,
    });
    expect(await me.account.balance.query()).toMatchObject({
      held: true,
      regionBlocked: false,
      capLeft: '0',
    });
  });

  test('new account: refused above capLeft (logged); quote and balance report the cap; then the escrow cap', async () => {
    const { pk, accountId } = await seeded();
    await issuedCard(accountId);
    const me = client((await signIn(pk)).token);
    expect(await msg(me.reload.build.mutate({ amount: '300' }))).toBe(
      'BAD_REQUEST: You can reload $250.00 more today.',
    );
    const [ev] = await db.db.select().from(riskEvents).where(eq(riskEvents.kind, 'velocity'));
    expect(ev).toMatchObject({ accountId, action: 'refused' });
    expect(await me.reload.quote.query({ amount: '300' })).toMatchObject({
      capLeft: '250000000',
      held: false,
      blocked: false,
    });
    await db.db.insert(reloadOrders).values({
      id: 77n,
      accountId,
      cardRef: '0x01',
      amount: '100.000000',
      cost: '0',
      fee: '0',
      status: 'open',
      openedTx: '0x77',
      openedBlock: 1n,
      deadline: new Date(clock.getTime() + 900_000),
      createdAt: clock,
    });
    expect((await me.account.balance.query()).capLeft).toBe('150000000');
    // past the first 7 days only the escrow's per-account day cap applies
    await db.db
      .update(accounts)
      .set({ createdAt: new Date(clock.getTime() - 8 * 86_400_000) })
      .where(eq(accounts.id, accountId));
    chain.reads = { ...chain.reads, accountDayTotal: () => 900_000_000n };
    expect((await me.reload.quote.query({ amount: '20' })).capLeft).toBe('100000000');
    expect(await msg(me.reload.build.mutate({ amount: '150' }))).toBe(
      'BAD_REQUEST: You can reload $100.00 more today.',
    );
  });

  test('a blocked-country request is refused and logged; other and unknown IPs pass; the header needs TRUST_PROXY', async () => {
    const { pk, accountId } = await seeded();
    await issuedCard(accountId);
    const token = (await signIn(pk)).token;
    const fromIR = client(token, { ip: IR });
    expect(await msg(fromIR.card.create.mutate())).toBe(REGION);
    expect(await msg(fromIR.reload.build.mutate({ amount: '20' }))).toBe(REGION);
    expect(await msg(fromIR.autoreload.build.mutate({ ...DEFAULT_RULES }))).toBe(REGION);
    expect((await fromIR.reload.quote.query({ amount: '20' })).blocked).toBe(true);
    expect((await fromIR.account.balance.query()).regionBlocked).toBe(true);
    const geo = await db.db.select().from(riskEvents).where(eq(riskEvents.kind, 'geo'));
    expect(geo.map((e) => (e.detail as { place: string }).place).sort()).toEqual([
      'autoreload.build',
      'card.create',
      'reload.build',
    ]);
    expect((await client(token, { ip: US }).reload.quote.query({ amount: '20' })).blocked).toBe(false);
    expect((await client(token).reload.quote.query({ amount: '20' })).blocked).toBe(false);
    const untrusted = client(token, { ip: IR, trustProxy: false });
    expect((await untrusted.reload.quote.query({ amount: '20' })).blocked).toBe(false);
  });

  test('a region-blocked card.create leaves no card row', async () => {
    const { pk, accountId } = await seeded();
    const fromIR = client((await signIn(pk)).token, { ip: IR });
    expect(await msg(fromIR.card.create.mutate())).toBe(REGION);
    expect(await db.db.select().from(cards).where(eq(cards.accountId, accountId))).toEqual([]);
    const geo = await db.db.select().from(riskEvents).where(eq(riskEvents.kind, 'geo'));
    expect(geo).toEqual([expect.objectContaining({ accountId, action: 'refused' })]);
  });

  test('web-app calls record the last country at most once a minute', async () => {
    const { pk, accountId } = await seeded();
    const token = (await signIn(pk)).token;
    const last = async () => (await db.db.select().from(accounts).where(eq(accounts.id, accountId)))[0];
    await client(token, { ip: IR }).card.get.query();
    expect(await last()).toMatchObject({ lastCountry: 'IR', lastSeenAt: clock });
    await client(token, { ip: US }).card.get.query();
    expect((await last())?.lastCountry).toBe('IR'); // within the minute: unchanged
    clock = new Date(clock.getTime() + 61_000);
    await client(token, { ip: US }).card.get.query();
    expect((await last())?.lastCountry).toBe('US');
    clock = new Date(clock.getTime() + 61_000);
    await client(token).card.get.query(); // unknown IP: time only, the country stays
    expect(await last()).toMatchObject({ lastCountry: 'US', lastSeenAt: clock });
  });
});

describe('Task 12b: the manual reload op', () => {
  const openAbi = parseAbi([
    'function open(bytes32 cardRef, uint256 amount, uint256 maxTotal, bytes32 orderRef) returns (uint256)',
  ]);
  const TOTAL = 22_000_000n; // $20 + $1 cost + $1 fee (quote stub)

  /** Builds a $20 reload with the account's current USDC allowance to the escrow stubbed at `allowance`. */
  async function built(allowance: bigint) {
    const { pk, accountId, address } = await seeded();
    const card = await issuedCard(accountId);
    const asked: unknown[][] = [];
    chain.reads = {
      config: () => ESCROW_CONFIG,
      accountDayTotal: () => 0n,
      quote: ([a]) => [1_000_000n, 1_000_000n, (a as bigint) + 2_000_000n],
      balanceOf: () => 1_000_000_000n,
      allowance: (args, token) => {
        asked.push([...args, token]);
        return allowance;
      },
      numberOf: () => 7,
      getNonce: () => 0n,
    };
    const me = client((await signIn(pk)).token);
    const r = await me.reload.build.mutate({ amount: '20' });
    const calls = decodeKernelCalls(r.op.callData as Hex);
    const { reloadEscrow, usdc } = svc.deployment;
    expect(asked).toEqual([[address, reloadEscrow, usdc]]); // the account's allowance to the escrow, on USDC
    const opens = calls.filter((c) => isAddressEqual(c.to, reloadEscrow));
    expect(opens.length).toBe(1);
    const o = decodeFunctionData({ abi: openAbi, data: opens[0]?.data as Hex });
    expect(o.args.slice(0, 3)).toEqual([card.cardRef as Hex, 20_000_000n, TOTAL]); // maxTotal = q.total
    expect(r.summary).toMatchObject({ kind: 'reload', amount: '20000000', total: TOTAL.toString() });
    return { calls, usdc, reloadEscrow };
  }

  test('without enough allowance: approve exactly the total, then open with maxTotal = the total', async () => {
    const { calls, usdc, reloadEscrow } = await built(TOTAL - 1n);
    expect(calls.length).toBe(2);
    expect(isAddressEqual(calls[0]?.to as Address, usdc)).toBe(true);
    const a = decodeFunctionData({ abi: erc20Abi, data: calls[0]?.data as Hex });
    expect(a.functionName).toBe('approve');
    expect(a.args).toEqual([reloadEscrow, TOTAL]);
    expect(isAddressEqual(calls[1]?.to as Address, reloadEscrow)).toBe(true);
  });

  test('with the allowance already there (e.g. auto-reload): no approve, so it is not overwritten', async () => {
    for (const allowance of [TOTAL, 2n ** 256n - 1n]) {
      await db.reset();
      const { calls, reloadEscrow } = await built(allowance);
      expect(calls.length).toBe(1);
      expect(isAddressEqual(calls[0]?.to as Address, reloadEscrow)).toBe(true);
    }
  });
});
