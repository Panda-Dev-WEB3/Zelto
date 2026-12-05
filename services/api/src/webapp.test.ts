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
import { devicePublicKey, fromB64url, newDeviceKey, openFromServer } from '@zelto/client';
import { accounts, cards, passkeys, pendingOps } from '@zelto/db';
import { testDb } from '@zelto/db/testing';
import { sandboxPayer } from '@zelto/filler';
import { createMock } from '@zelto/izipay-mock';
import { eq } from 'drizzle-orm';
import { type Address, getAddress, type Hex, keccak256, toHex } from 'viem';
import type { UserOperation } from 'viem/account-abstraction';
import { createApp } from './app';
import type { AuthConfig } from './auth';
import type { AppRouter } from './router';
import type { ApiServices } from './trpc';

const ORIGIN = 'http://localhost:4178';
const RP = 'localhost';
const secret = new TextEncoder().encode('test-secret-test-secret-test-secret!');

let db: Awaited<ReturnType<typeof testDb>>;
let mock: ReturnType<typeof createMock>;
let clock: Date;
let auth: AuthConfig;
let svc: ApiServices;
let chain: { code: Hex; onchainKey: readonly [bigint, bigint] };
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
      getBlock: async () => ({ timestamp: BigInt(Math.floor(clock.getTime() / 1000)) }),
      readContract: async ({ functionName }: { functionName: string }) => {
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

function client(token?: string) {
  const app = createApp(auth, { services: svc });
  return createTRPCClient<AppRouter>({
    links: [
      httpLink({
        url: 'http://api.test/trpc',
        fetch: async (input, init) => app.fetch(new Request(input as RequestInfo, init as RequestInit)),
        headers: token ? { authorization: `Bearer ${token}` } : {},
      }),
    ],
  });
}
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
});
