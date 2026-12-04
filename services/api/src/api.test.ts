import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { createTRPCClient, httpLink, TRPCClientError } from '@trpc/client';
import { accounts, authChallenges } from '@zelto/db';
import { testDb } from '@zelto/db/testing';
import { eq } from 'drizzle-orm';
import { SignJWT } from 'jose';
import { verifyMessage } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { createApp } from './app';
import type { AuthConfig } from './auth';
import type { AppRouter } from './router';

let db: Awaited<ReturnType<typeof testDb>>;
let clock: Date;
let auth: AuthConfig;

const secret = new TextEncoder().encode('test-secret-test-secret-test-secret!');

function client(token?: string) {
  const app = createApp(auth);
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

const code = (e: unknown) => (e instanceof TRPCClientError ? e.data?.code : String(e));

beforeAll(async () => {
  db = await testDb();
});
afterAll(async () => {
  await db.close();
});
beforeEach(async () => {
  await db.reset();
  clock = new Date('2026-12-04T12:00:00Z');
  auth = {
    db: db.db,
    // Plain-key verification for unit tests; scripts/m4-auth-e2e.ts covers smart accounts (ERC-1271/6492).
    verify: ({ address, message, signature }) => verifyMessage({ address, message, signature }),
    jwtSecret: secret,
    domain: 'app.zelto.test',
    uri: 'https://app.zelto.test',
    chainId: 46630,
    now: () => clock,
  };
});

describe('sign-in', () => {
  test('challenge -> signature -> JWT -> account.get', async () => {
    const user = privateKeyToAccount(generatePrivateKey());
    const { message } = await client().auth.challenge.mutate({ address: user.address });
    expect(message).toContain('app.zelto.test wants you to sign in with your Ethereum account:');
    expect(message).toContain(user.address);
    expect(message).toContain('Chain ID: 46630');

    const signature = await user.signMessage({ message });
    const session = await client().auth.verify.mutate({ message, signature });
    expect(session.address).toBe(user.address);
    expect(new Date(session.expiresAt).getTime() - clock.getTime()).toBe(15 * 60_000);

    const me = await client(session.token).account.get.query();
    expect(me).toEqual({ address: user.address, number: null, tier: 0, frozen: false });
    const [row] = await db.db.select().from(accounts).where(eq(accounts.address, user.address));
    expect(row).toBeDefined();
  });

  test('a challenge can be used once', async () => {
    const user = privateKeyToAccount(generatePrivateKey());
    const { message } = await client().auth.challenge.mutate({ address: user.address });
    const signature = await user.signMessage({ message });
    await client().auth.verify.mutate({ message, signature });
    expect(
      code(
        await client()
          .auth.verify.mutate({ message, signature })
          .catch((e) => e),
      ),
    ).toBe('UNAUTHORIZED');
  });

  test('an expired challenge is rejected', async () => {
    const user = privateKeyToAccount(generatePrivateKey());
    const { message } = await client().auth.challenge.mutate({ address: user.address });
    const signature = await user.signMessage({ message });
    clock = new Date(clock.getTime() + 5 * 60_000);
    const err = await client()
      .auth.verify.mutate({ message, signature })
      .catch((e) => e);
    expect(code(err)).toBe('UNAUTHORIZED');
    expect(err.message).toBe('challenge expired');
  });

  test('a signature from another key is rejected and does not burn the challenge', async () => {
    const user = privateKeyToAccount(generatePrivateKey());
    const attacker = privateKeyToAccount(generatePrivateKey());
    const { message } = await client().auth.challenge.mutate({ address: user.address });
    const bad = await attacker.signMessage({ message });
    const err = await client()
      .auth.verify.mutate({ message, signature: bad })
      .catch((e) => e);
    expect(err.message).toBe('invalid signature');
    const good = await user.signMessage({ message });
    await client().auth.verify.mutate({ message, signature: good }); // still usable by the owner
  });

  test('messages that were not issued, or were altered, are rejected', async () => {
    const user = privateKeyToAccount(generatePrivateKey());
    const { message } = await client().auth.challenge.mutate({ address: user.address });
    const altered = message.replace('Sign in to Zelto.', 'Sign in to Zelto!');
    const e1 = await client()
      .auth.verify.mutate({ message: altered, signature: await user.signMessage({ message: altered }) })
      .catch((e) => e);
    expect(e1.message).toBe('unknown challenge');

    const otherDomain = message.replace('app.zelto.test wants', 'evil.test wants');
    const e2 = await client()
      .auth.verify.mutate({
        message: otherDomain,
        signature: await user.signMessage({ message: otherDomain }),
      })
      .catch((e) => e);
    expect(e2.message).toBe('message is not for this app');

    const e3 = await client()
      .auth.verify.mutate({ message: 'hello', signature: await user.signMessage({ message: 'hello' }) })
      .catch((e) => e);
    expect(e3.message).toBe('malformed message');
  });

  test('a challenge issued to one address cannot be signed in as another', async () => {
    const user = privateKeyToAccount(generatePrivateKey());
    const other = privateKeyToAccount(generatePrivateKey());
    const { message } = await client().auth.challenge.mutate({ address: user.address });
    const swapped = message.replace(user.address, other.address);
    const err = await client()
      .auth.verify.mutate({ message: swapped, signature: await other.signMessage({ message: swapped }) })
      .catch((e) => e);
    expect(err.message).toBe('unknown challenge');
    const [c] = await db.db.select().from(authChallenges);
    expect(c?.usedAt).toBeNull();
  });

  test('input validation', async () => {
    expect(
      code(
        await client()
          .auth.challenge.mutate({ address: 'nope' })
          .catch((e) => e),
      ),
    ).toBe('BAD_REQUEST');
    expect(
      code(
        await client()
          .auth.verify.mutate({ message: 'x', signature: 'zz' })
          .catch((e) => e),
      ),
    ).toBe('BAD_REQUEST');
  });
});

describe('sessions', () => {
  async function signedIn() {
    const user = privateKeyToAccount(generatePrivateKey());
    const { message } = await client().auth.challenge.mutate({ address: user.address });
    return client().auth.verify.mutate({ message, signature: await user.signMessage({ message }) });
  }

  test('no token, a garbage token or a token signed with another secret is unauthorized', async () => {
    expect(
      code(
        await client()
          .account.get.query()
          .catch((e) => e),
      ),
    ).toBe('UNAUTHORIZED');
    expect(
      code(
        await client('garbage')
          .account.get.query()
          .catch((e) => e),
      ),
    ).toBe('UNAUTHORIZED');
    const forged = await new SignJWT({})
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject('0x0000000000000000000000000000000000000001')
      .setIssuer('zelto')
      .setAudience('zelto-app')
      .setExpirationTime('15m')
      .sign(new TextEncoder().encode('another-secret-another-secret-12345'));
    expect(
      code(
        await client(forged)
          .account.get.query()
          .catch((e) => e),
      ),
    ).toBe('UNAUTHORIZED');
  });

  test('a session expires after 15 minutes', async () => {
    const s = await signedIn();
    clock = new Date(clock.getTime() + 15 * 60_000 - 1_000);
    await client(s.token).account.get.query();
    clock = new Date(clock.getTime() + 2_000);
    expect(
      code(
        await client(s.token)
          .account.get.query()
          .catch((e) => e),
      ),
    ).toBe('UNAUTHORIZED');
  });

  test('a valid token for an account that no longer exists is NOT_FOUND', async () => {
    const s = await signedIn();
    await db.db.delete(accounts).where(eq(accounts.address, s.address));
    expect(
      code(
        await client(s.token)
          .account.get.query()
          .catch((e) => e),
      ),
    ).toBe('NOT_FOUND');
  });

  test('health', async () => {
    const res = await createApp(auth).fetch(new Request('http://api.test/health'));
    expect(await res.json()).toEqual({ ok: true });
  });
});

describe('izipay webhook endpoint', () => {
  const HOOK = 'whsec_api_test';
  const sign = (body: string) => new Bun.CryptoHasher('sha256', HOOK).update(body).digest('hex');
  const post = (app: ReturnType<typeof createApp>, body: string, sig: string | null) =>
    app.fetch(
      new Request('http://api.test/webhooks/izipay', {
        method: 'POST',
        body,
        headers: sig ? { 'x-izipay-signature': sig } : {},
      }),
    );

  test('accepts signed events, refuses unsigned or malformed ones, and is absent without a secret', async () => {
    const app = createApp(auth, { izipayWebhookSecret: HOOK });
    const body = JSON.stringify({ id: 'evt_9', type: 'card.issued', created: 1, data: { card_id: 'c9' } });
    expect((await post(app, body, sign(body))).status).toBe(200);
    expect((await post(app, body, null)).status).toBe(401);
    expect((await post(app, body, sign(`${body} `))).status).toBe(401);
    expect((await post(app, '{"id":"bad id","type":"x"}', sign('{"id":"bad id","type":"x"}'))).status).toBe(
      400,
    );
    expect((await post(createApp(auth), body, sign(body))).status).toBe(404);
  });
});
