/**
 * M9a done-when: the risk controls end to end in a real browser, on the local clone of 46630.
 *   bun run test:local:m9a   (CI). Needs Postgres (docker compose up -d db; uses zelto_test) and Playwright's Chromium.
 *
 * 1. A creates an account and issues a card.
 * 2. A listed address L sends A 5 tUSDC; the screening pass holds A; the dashboard says reloads are paused.
 *    While held, reload.build is refused with the paused message.
 * 3. `bun run risk -- clear <A> --note …` lifts the hold.
 * 4. A, a new account, is shown "You can reload $250.00 more today" and refused a $300 reload (browser and API);
 *    then a $20 reload goes through (the order exists).
 * 5. B's requests come from a blocked-country IP (X-Real-IP behind TRUST_PROXY): the dashboard says cards and
 *    reloads aren't available, and card.create is refused.
 */
import { createTRPCClient, httpLink, TRPCClientError } from '@trpc/client';
import type { AppRouter } from '@zelto/api';
import { accounts, cards, passkeys, reloadOrders, riskHolds, screenList } from '@zelto/db';
import { TEST_DATABASE_URL } from '@zelto/db/testing';
import { geoFromBuffer, listScreener, parseBlocked } from '@zelto/risk';
import { countryMmdb } from '@zelto/risk/testing';
import { screenNewDeposits } from '@zelto/risk-ops';
import { spawn } from 'bun';
import { and, eq, isNull } from 'drizzle-orm';
import { chromium } from 'playwright';
import { type Address, createWalletClient, erc20Abi, http, parseUnits } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { ROOT } from './lib/e2e-env';
import { type BrowserUser, browserUser, rpcCall, startWebStack, until } from './lib/web-stack';

const PAUSED = 'Reloads are paused on this account. Contact Zelto support.';
const REGION = "Card ordering and reloads aren't available in your region.";
const BLOCKED_IP = '203.0.113.7'; // TEST-NET-3, mapped to IR by the fixture database

async function main() {
  if (process.argv.includes('--testnet'))
    throw new Error('m9a runs on the local clone only (bun run test:local:m9a)');
  const geo = geoFromBuffer(countryMmdb([{ cidr: '203.0.113.0/24', country: 'IR' }]));
  const stack = await startWebStack('m9a', {
    keeperSecret: crypto.getRandomValues(new Uint8Array(32)),
    trustProxy: true,
    risk: { country: geo.country, blocked: parseBlocked('CU,IR,KP,SY,RU,BY') },
  });
  const { env, d, db, origin, local, log } = stack;
  const wait = 60_000;
  const step = (n: number, what: string) => log(`${n}. ${what}`);
  const users: BrowserUser[] = [];
  const api = (token: string, headers: Record<string, string> = {}) =>
    createTRPCClient<AppRouter>({
      links: [httpLink({ url: `${origin}/trpc`, headers: { authorization: `Bearer ${token}`, ...headers } })],
    });
  const tokenOf = (u: BrowserUser) =>
    u.page.evaluate(
      () => (JSON.parse(sessionStorage.getItem('zelto-session') ?? '{}') as { token?: string }).token ?? '',
    );
  const refusal = (p: Promise<unknown>) =>
    p.then(
      () => 'ok',
      (e) => (e instanceof TRPCClientError ? `${e.data?.code}: ${e.message}` : String(e)),
    );
  const accountOf = async (u: BrowserUser) => {
    const { credentials } = await u.cdp.send('WebAuthn.getCredentials', { authenticatorId: u.first });
    const c = credentials[0];
    if (!c) throw new Error('no passkey on the authenticator');
    const id = Buffer.from(c.credentialId, 'base64').toString('base64url');
    const [pk] = await db.db.select().from(passkeys).where(eq(passkeys.credentialId, id));
    const [a] = pk ? await db.db.select().from(accounts).where(eq(accounts.id, pk.accountId)) : [];
    if (!a) throw new Error('no account row');
    return a;
  };
  const openHold = async (accountId: string) =>
    (
      await db.db
        .select()
        .from(riskHolds)
        .where(and(eq(riskHolds.accountId, accountId), isNull(riskHolds.clearedAt)))
    ).length > 0;

  try {
    if (!local) throw new Error('local mode expected');
    const browser = await chromium.launch();
    stack.stops.push(() => browser.close());
    const A = await browserUser(browser, origin, 'm9a:A', local);
    users.push(A);

    step(1, 'A creates an account and issues a card');
    await A.page.goto(`${origin}/dashboard`);
    await A.page.getByRole('button', { name: 'Create your account' }).click();
    await A.signedIn();
    const a = await accountOf(A);
    await A.tab('Card');
    await A.page.getByRole('button', { name: /Issue my card/ }).click();
    await until(
      'card issued',
      async () => (await db.db.select().from(cards).where(eq(cards.accountId, a.id)))[0]?.status === 'issued',
      wait,
    );

    step(2, 'a listed address sends A 5 tUSDC; screening holds A; the dashboard says so');
    const L = privateKeyToAccount(generatePrivateKey());
    await rpcCall(env.rpc, 'anvil_setBalance', [L.address, '0x2386F26FC10000']); // 0.01 ETH for gas
    await env.mint(L.address, parseUnits('5', 6));
    const wallet = createWalletClient({
      chain: env.publicClient.chain,
      transport: http(env.rpc),
      account: L,
    });
    const hash = await wallet.writeContract({
      address: d.usdc,
      abi: erc20Abi,
      functionName: 'transfer',
      args: [a.address as Address, parseUnits('5', 6)],
    });
    await env.publicClient.waitForTransactionReceipt({ hash });
    await db.db
      .insert(screenList)
      .values({ address: L.address.toLowerCase(), source: 'exploits', label: 'm9a e2e listed sender' });
    const screener = listScreener(db.db);
    await until(
      'deposit hold',
      async () => {
        await screenNewDeposits({ db: db.db, screener });
        return openHold(a.id);
      },
      wait,
    );
    await A.page.reload();
    await A.signedIn();
    await A.tab('Dashboard');
    await A.page.getByText(PAUSED).first().waitFor({ timeout: wait });
    log(`   A ${a.address} on hold after 5 tUSDC from ${L.address}`);
    const heldBuild = await refusal(api(await tokenOf(A)).reload.build.mutate({ amount: '20' }));
    if (heldBuild !== `FORBIDDEN: ${PAUSED}`) throw new Error(`reload.build while held: ${heldBuild}`);

    step(3, '`bun run risk -- clear` lifts the hold');
    const cli = spawn(['bun', 'run', 'risk', '--', 'clear', a.address, '--note', 'm9a e2e: reviewed'], {
      cwd: ROOT,
      env: { ...process.env, DATABASE_URL: TEST_DATABASE_URL },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const cliTimer = setTimeout(() => cli.kill('SIGKILL'), 60_000); // a hung CLI must not hang CI
    const out = await new Response(cli.stdout).text();
    const code = await cli.exited;
    clearTimeout(cliTimer);
    if (code !== 0 || !out.includes(`cleared: ${a.address}`))
      throw new Error(`risk clear failed (exit ${code}): ${out} ${await new Response(cli.stderr).text()}`);
    if (await openHold(a.id)) throw new Error('hold still open after risk clear');
    await A.page.reload();
    await A.signedIn();
    await A.tab('Dashboard');
    if (await A.page.getByText(PAUSED).count()) throw new Error('paused message still shown after clear');

    step(4, 'A (a new account) sees its cap and is refused a $300 reload');
    await A.page.getByRole('button', { name: 'Reload card' }).first().click();
    await A.dialog
      .getByText(/You can reload \$250\.00 more today/)
      .first()
      .waitFor({ timeout: wait });
    await A.dialog.getByLabel(/Amount/).fill('300');
    await A.dialog.getByRole('button', { name: 'Review details' }).click();
    await A.dialog
      .locator('.form-error', { hasText: 'You can reload $250.00 more today' })
      .waitFor({ timeout: wait });
    const apiA = await refusal(api(await tokenOf(A)).reload.build.mutate({ amount: '300' }));
    if (apiA !== 'BAD_REQUEST: You can reload $250.00 more today.') throw new Error(`reload.build: ${apiA}`);
    if ((await db.db.select().from(reloadOrders).where(eq(reloadOrders.accountId, a.id))).length)
      throw new Error('an order was opened');
    await A.closeDialog();

    // With the hold cleared and the cap respected, a reload goes through: build, passkey signature, order on chain.
    await env.mint(a.address as Address, parseUnits('100', 6));
    await A.page.getByRole('button', { name: 'Reload card' }).first().click();
    await A.dialog.getByLabel(/Amount/).fill('20');
    await A.dialog.getByRole('button', { name: 'Review details' }).click();
    await A.dialog.getByRole('button', { name: 'Confirm reload' }).click();
    await until(
      'the $20 reload order exists',
      async () =>
        (await db.db.select().from(reloadOrders).where(eq(reloadOrders.accountId, a.id))).length === 1,
      wait,
    );
    await A.closeDialog();
    log('   A reloaded $20 after the hold was cleared');

    step(5, "B, from a blocked-country IP, is told cards aren't available and refused a card");
    const B = await browserUser(browser, origin, 'm9a:B', local, { 'x-real-ip': BLOCKED_IP });
    users.push(B);
    await B.page.goto(`${origin}/dashboard`);
    await B.page.getByRole('button', { name: 'Create your account' }).click();
    await B.signedIn();
    await B.page.getByText(REGION).first().waitFor({ timeout: wait });
    const b = await accountOf(B);
    const apiB = await refusal(api(await tokenOf(B), { 'x-real-ip': BLOCKED_IP }).card.create.mutate());
    if (apiB !== `FORBIDDEN: ${REGION}`) throw new Error(`card.create: ${apiB}`);
    const [bRow] = await db.db.select().from(accounts).where(eq(accounts.id, b.id));
    if (bRow?.lastCountry !== 'IR') throw new Error(`B last country ${bRow?.lastCountry}`);
    if ((await db.db.select().from(cards).where(eq(cards.accountId, b.id))).length)
      throw new Error('B got a card');

    log(
      `M9a ${env.mode} OK: hold from a listed sender (reload refused), cleared by the CLI, reload after, $250 new-account cap, region refusal`,
    );
  } catch (e) {
    for (const u of users) console.error(`[m9a] on screen: ${await u.onScreen()}`);
    throw e;
  } finally {
    await stack.stop();
  }
}

main().catch((e) => {
  console.error('[m9a] FAILED', e);
  process.exit(1);
});
