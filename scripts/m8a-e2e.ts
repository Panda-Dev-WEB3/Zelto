/**
 * M8a done-when: the dashboard works end to end in a real browser with a passkey.
 *
 *   bun run test:local:m8a   anvil clone of 46630 + contracts deployed there (CI)
 *   bun run m8a:manual       same local stack on http://localhost:4178, left running for a real passkey in your browser
 *   bun run m8a:testnet      Robinhood testnet 46630 with the recorded deployment (cashback claim skipped: a fresh
 *                            epoch is only claimable 24 h after it is posted; m7:testnet -- --claim covers that path)
 * Needs Postgres (docker compose up -d db; uses the zelto_test database) and Playwright's Chromium
 * (bunx playwright install chromium-headless-shell).
 *
 * Runs everything for real: chain, Postgres, izipay mock, API (with the web-app services), indexer, filler, the
 * built dashboard behind the web server's /trpc proxy, and headless Chromium with a CDP virtual authenticator
 * (an internal, user-verifying platform passkey). The flow:
 *   create account (passkey) -> issue card -> get test USDC (deploys the account) -> sign out -> sign in again
 *   (one touch; the API checks the key on chain) -> tampered op refused before any signature -> reload $20 ->
 *   filled -> card details revealed (step-up passkey + sealed for this device) -> freeze -> reload refused ->
 *   unfreeze -> a posted cashback epoch claimed -> balance up
 */
import { join } from 'node:path';
import { createApp } from '@zelto/api';
import { IzipayClient } from '@zelto/cards';
import { runWeek, stakingTiers, viemDistributor, weekStartOf } from '@zelto/cashback';
import { deploymentFor, INFRA, robinhoodTestnet, type ZeltoDeployment } from '@zelto/chain';
import { accounts, cards, cashbackEpochs, passkeys, reloadOrders } from '@zelto/db';
import { testDb } from '@zelto/db/testing';
import { Filler, sandboxPayer, viemEscrow } from '@zelto/filler';
import { Indexer, viemSource } from '@zelto/indexer';
import { createMock } from '@zelto/izipay-mock';
import { spawn } from 'bun';
import { eq } from 'drizzle-orm';
import { chromium, type Page } from 'playwright';
import { type Address, createPublicClient, erc20Abi, formatUnits, http, parseAbi, parseUnits } from 'viem';
import { startWebServer } from '../apps/web/scripts/serve';
import { ROOT, setupE2e } from './lib/e2e-env';

const DAY_MS = 86_400_000;
const validatorAbi = parseAbi([
  'function webAuthnValidatorStorage(address) view returns (uint256 pubKeyX, uint256 pubKeyY)',
]);
const rpcCall = (url: string, method: string, params: unknown[] = []) =>
  fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  }).then((r) => r.json());

async function freePort(): Promise<number> {
  const s = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response() });
  const p = s.port as number;
  s.stop(true);
  return p;
}

async function main() {
  const env = await setupE2e('m8a', [
    'ENTRYPOINT_V07',
    'KERNEL_V3_3_IMPL',
    'KERNEL_V3_3_FACTORY',
    'KERNEL_META_FACTORY',
    'WEBAUTHN_VALIDATOR_V003',
    'P256_VERIFIER_FALLBACK',
    'CREATE2_DEPLOYER',
  ]);
  const { publicClient, relayer, log } = env;
  const local = env.mode !== 'testnet';
  const stops: (() => unknown)[] = [() => env.close()];
  const step = (n: number, what: string) => log(`${n}. ${what}`);
  let shown: Page | undefined;

  try {
    // 1. contracts
    let d: ZeltoDeployment;
    let deploymentFile: string;
    if (!local) {
      d = deploymentFor(46630);
      deploymentFile = join(ROOT, 'contracts', 'deployments', '46630.json');
    } else {
      const file = 'deployments/local-46630.json';
      const forge = spawn(
        ['forge', 'script', 'script/DeployTestnet.s.sol', '--rpc-url', env.rpc, '--broadcast'],
        {
          cwd: join(ROOT, 'contracts'),
          env: { ...process.env, ZELTO_TESTNET_RELAYER_KEY: env.relayerKey, DEPLOYMENTS_FILE: file },
          stdout: 'ignore',
          stderr: 'pipe',
        },
      );
      if ((await forge.exited) !== 0)
        throw new Error(`local deploy failed: ${await new Response(forge.stderr).text()}`);
      deploymentFile = join(ROOT, 'contracts', file);
      d = (await Bun.file(deploymentFile).json()) as ZeltoDeployment;
    }
    if (d.usdc.toLowerCase() !== env.usdc.toLowerCase()) throw new Error('deployment USDC is not MockUSDC');

    // 2. database, izipay mock, API with the web-app services, indexer, filler
    const db = await testDb();
    await db.reset();
    stops.push(() => db.close());
    const HOOK = `whsec_m8a_${crypto.randomUUID()}`;
    const KEY = 'izpk_test_m8a';
    const SECRET = `izps_test_m8a_${crypto.randomUUID()}`;
    const manual = process.argv.includes('--manual');
    const webPort = manual ? Number(process.env.PORT ?? 4178) : await freePort();
    const origin = `http://localhost:${webPort}`;
    const apiPort = await freePort();
    const mock = createMock({
      port: 0,
      apiKey: KEY,
      apiSecret: SECRET,
      webhookUrl: `http://127.0.0.1:${apiPort}/webhooks/izipay`,
      webhookSecret: HOOK,
      stepDelayMs: 200,
    });
    stops.push(() => mock.stop?.());
    const izipay = new IzipayClient({
      baseUrl: `${mock.url}/api/v1`,
      apiKey: KEY,
      apiSecret: SECRET,
      sandbox: true,
    });
    const payer = sandboxPayer(izipay);
    const p256 = env.rip7212 && !env.forceFallback;
    const app = createApp(
      {
        db: db.db,
        verify: async () => false,
        jwtSecret: new TextEncoder().encode(`m8a-${crypto.randomUUID()}-jwt-secret`),
        domain: `localhost:${webPort}`,
        uri: origin,
        chainId: d.chainId,
      },
      {
        izipayWebhookSecret: HOOK,
        services: {
          publicClient,
          bundler: env.bundler,
          deployment: d,
          usePrecompiled: p256,
          webauthn: { rpId: 'localhost', origins: [origin] },
          izipay,
          payer,
          cardEmailDomain: 'cards.zelto.test',
          testnet: true,
        },
      },
    );
    const apiServer = Bun.serve({ port: apiPort, hostname: '127.0.0.1', fetch: app.fetch });
    stops.push(() => apiServer.stop(true));

    const indexer = new Indexer(
      db.db,
      viemSource(
        createPublicClient({ chain: publicClient.chain, transport: http(env.rpc, { batch: true }) }),
      ),
      d,
    );
    while ((await indexer.poll())?.to !== indexer.position.lastHead) {}
    stops.push(indexer.run(250, undefined, (e) => console.error('[m8a] indexer', e)));
    const filler = new Filler(
      { db: db.db, izipay, payer, escrow: viemEscrow(publicClient, relayer, d.reloadEscrow) },
      { marginMs: 2 * 60_000, log: (m) => log(`filler: ${m}`) },
    );
    stops.push(filler.run(500, (e) => console.error('[m8a] filler', e)));

    // 3. the dashboard, built against this deployment, served with the /trpc proxy
    const build = spawn(['bun', 'run', 'apps/web/scripts/build-dashboard.ts'], {
      cwd: ROOT,
      env: { ...process.env, ZELTO_DEPLOYMENT: deploymentFile },
      stdout: 'ignore',
      stderr: 'pipe',
    });
    if ((await build.exited) !== 0)
      throw new Error(`dashboard build failed: ${await new Response(build.stderr).text()}`);
    const web = startWebServer({ port: webPort, apiUrl: `http://127.0.0.1:${apiPort}` });
    stops.push(() => web.stop(true));

    if (manual) {
      // Same stack, no robot: try it with a real passkey (Windows Hello, Touch ID, a phone) in your own browser.
      log(`ready: open ${origin}/dashboard in Chrome (localhost, not 127.0.0.1). Ctrl+C stops everything.`);
      await new Promise<void>((resolve) => process.once('SIGINT', () => resolve()));
      return;
    }

    // 4. a browser with a virtual platform passkey (internal, resident, user-verifying)
    const browser = await chromium.launch();
    stops.push(() => browser.close());
    const context = await browser.newContext();
    const page = await context.newPage();
    shown = page;
    page.on('console', (m) => m.type() === 'error' && console.error('[m8a] console', m.text()));
    page.on('pageerror', (e) => console.error('[m8a] page error', e.message));
    const cdp = await context.newCDPSession(page);
    await cdp.send('WebAuthn.enable', { enableUI: false });
    const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
      options: {
        protocol: 'ctap2',
        transport: 'internal',
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
        automaticPresenceSimulation: true,
      },
    });
    const signCount = async () => {
      const { credentials } = await cdp.send('WebAuthn.getCredentials', { authenticatorId });
      if (credentials.length !== 1) throw new Error(`${credentials.length} passkeys on the authenticator`);
      return credentials[0]?.signCount ?? 0;
    };

    const until = async (what: string, cond: () => Promise<boolean>, ms = local ? 60_000 : 240_000) => {
      const t0 = Date.now();
      while (!(await cond())) {
        if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
        await Bun.sleep(250);
      }
    };
    const toast = (p: Page, text: string | RegExp) =>
      p.locator('.toast[data-show="true"]', { hasText: text }).waitFor({ timeout: local ? 60_000 : 240_000 });
    const dialog = page.locator('dialog.account-dialog');
    const closeDialog = async () => {
      if (await dialog.evaluate((el: HTMLDialogElement) => el.open))
        await page.getByLabel('Close dialog').click();
    };
    const tab = (name: string) => page.locator('nav.w2__nav').getByRole('button', { name }).click();
    const kpi = async (label: string) =>
      ((await page.locator('.w2__kpi', { hasText: label }).textContent()) ?? '').replace(/\s+/g, ' ');

    /** Signed in = the dashboard nav is up; an error on the onboarding screen fails with its text. */
    const signedIn = async () => {
      const nav = page.locator('nav.w2__nav');
      const err = page.locator('.onboarding .form-error');
      await nav.or(err).first().waitFor({ timeout: 30_000 });
      if (await err.isVisible()) throw new Error(`sign-in refused: ${await err.textContent()}`);
    };

    // create the account
    step(1, 'create an account with a passkey');
    await page.goto(`${origin}/dashboard`);
    await page.getByRole('button', { name: 'Create your account' }).click();
    await signedIn();
    // The indexer also records other accounts (on testnet: earlier runs); ours is the one holding the new passkey.
    const [pk] = await db.db.select().from(passkeys);
    const [acct] = pk ? await db.db.select().from(accounts).where(eq(accounts.id, pk.accountId)) : [];
    if (!acct) throw new Error('no account row');
    const address = acct.address as Address;
    log(`   account ${address} (counterfactual), passkey signCount ${await signCount()}`);

    step(2, 'issue the card');
    await tab('Card');
    await page.getByRole('button', { name: /Issue my card/ }).click();
    await until(
      'card issued',
      async () =>
        (await db.db.select().from(cards).where(eq(cards.accountId, acct.id)))[0]?.status === 'issued',
    );
    const [card] = await db.db.select().from(cards).where(eq(cards.accountId, acct.id));
    log(`   card ${card?.providerCardId} issued (cardholder ${acct.id}@cards.zelto.test)`);

    step(3, 'get 100 test USDC (the first operation deploys the account)');
    await tab('Payments');
    await page
      .getByRole('button', { name: /Add USDC/ })
      .first()
      .click();
    await dialog.getByRole('button', { name: 'Get 100 test USDC' }).click();
    await toast(page, '100 test USDC added');
    const usdc = (a: Address) =>
      publicClient.readContract({ address: d.usdc, abi: erc20Abi, functionName: 'balanceOf', args: [a] });
    if ((await usdc(address)) !== 100_000_000n)
      throw new Error(`balance ${await usdc(address)} after the faucet`);
    if (!(await publicClient.getCode({ address }))) throw new Error('account not deployed');
    const onchainKey = await publicClient.readContract({
      address: INFRA.WEBAUTHN_VALIDATOR_V003,
      abi: validatorAbi,
      functionName: 'webAuthnValidatorStorage',
      args: [address],
    });
    log(`   deployed; validator key x=${onchainKey[0].toString(16).slice(0, 12)}…`);

    step(4, 'sign out, sign in again with one passkey touch (key checked on chain)');
    await page.getByRole('button', { name: 'Your account' }).click();
    await dialog.getByRole('button', { name: /Sign out/ }).click();
    await page.getByRole('button', { name: 'Sign in with a passkey' }).click();
    await signedIn();

    step(5, 'a tampered operation is refused before any signature');
    // On a reload, not the faucet: the faucet works once a day per account (M8c).
    await tab('Card');
    const before = await signCount();
    await page.route('**/trpc/reload.build', async (route) => {
      const res = await route.fetch();
      const body = await res.json();
      const op = body.result.data.op;
      // Point the approval at a different token: the browser must notice and never ask the passkey.
      const original = op.callData as string;
      op.callData = original.replace(new RegExp(d.usdc.slice(2), 'gi'), 'dead'.repeat(10));
      if (op.callData === original)
        throw new Error(`token address not found in callData ${original.slice(0, 80)}…`);
      log(`   callData tampered (${original.length / 2 - 1} bytes)`);
      await route.fulfill({
        status: res.status(),
        contentType: 'application/json',
        body: JSON.stringify(body),
      });
    });
    await page
      .getByRole('button', { name: /Reload card/ })
      .first()
      .click();
    await dialog.getByLabel(/Amount/).fill('20');
    await dialog.getByRole('button', { name: 'Review details' }).click();
    await dialog.getByRole('button', { name: 'Confirm reload' }).click();
    await dialog.getByText('Stopped before signing').waitFor();
    await page.unroute('**/trpc/reload.build');
    if ((await signCount()) !== before) throw new Error('the passkey signed a tampered operation');
    if ((await usdc(address)) !== 100_000_000n) throw new Error('tampered operation moved funds');
    log(`   refused: "${((await dialog.locator('.form-error').textContent()) ?? '').slice(0, 90)}"`);
    await closeDialog();

    step(6, 'reload $20, filled');
    await tab('Card');
    await page
      .getByRole('button', { name: /Reload card/ })
      .first()
      .click();
    await dialog.getByLabel(/Amount/).fill('20');
    await dialog.getByRole('button', { name: 'Review details' }).click();
    await dialog.getByText('Total from your account').waitFor();
    const quoted = ((await dialog.locator('.facts').textContent()) ?? '').replace(/\s+/g, ' ');
    await dialog.getByRole('button', { name: 'Confirm reload' }).click();
    await toast(page, 'Reload submitted');
    await until(
      'reload filled',
      async () =>
        (await db.db.select().from(reloadOrders).where(eq(reloadOrders.accountId, acct.id)))[0]?.status ===
        'filled',
    );
    await tab('Activity');
    await until('dashboard shows the reload filled', async () =>
      page
        .locator('.activity-row', { hasText: 'Card reload' })
        .filter({ hasText: 'Filled' })
        .count()
        .then((n) => n > 0),
    );
    log(`   ${quoted}`);
    log(`   card balance KPI: ${await kpi('Card balance')}`);

    step(7, 'reveal the card details (step-up passkey, sealed for this device)');
    await tab('Card');
    await page.getByRole('button', { name: 'Show details' }).click();
    await page
      .locator('.bank-card-number')
      .filter({ hasText: /^\d{4} \d{4} \d{4} \d{4}$/ })
      .waitFor();
    await page.getByRole('button', { name: 'Hide details' }).click();
    log('   16-digit number shown, then hidden');

    step(8, 'freeze reloads; a reload is refused; unfreeze');
    await tab('Controls');
    await page
      .getByRole('button', { name: /^Freeze/ })
      .first()
      .click();
    await dialog.getByRole('button', { name: 'Freeze reloads' }).click();
    await toast(page, 'Reloads frozen');
    if (!(await db.db.select().from(accounts).where(eq(accounts.id, acct.id)))[0]?.frozen)
      throw new Error('account not frozen');
    await tab('Card');
    await page
      .getByRole('button', { name: /Reload card/ })
      .first()
      .click();
    await dialog.getByLabel(/Amount/).fill('5');
    await dialog.getByRole('button', { name: 'Review details' }).click();
    await dialog.getByRole('button', { name: 'Confirm reload' }).click();
    await dialog.getByText('the card is frozen').waitFor();
    if ((await db.db.select().from(reloadOrders).where(eq(reloadOrders.accountId, acct.id))).length !== 1)
      throw new Error('a reload went through while frozen');
    await closeDialog();
    await tab('Controls');
    await page
      .getByRole('button', { name: /^Unfreeze/ })
      .first()
      .click();
    await dialog.getByRole('button', { name: 'Unfreeze reloads' }).click();
    await toast(page, 'Reloads allowed again');

    if (!local) {
      log('9. cashback claim skipped on testnet (24 h challenge window; covered by m7:testnet -- --claim)');
    } else {
      step(9, 'a posted cashback epoch is claimed; the balance goes up');
      // Last week's card spend, published as an epoch, then past its 24 h challenge window.
      const thisWeek = weekStartOf(new Date());
      const lastWeek = new Date(thisWeek.getTime() - 7 * DAY_MS);
      const r = await fetch(`${mock.url}/__mock/spend`, {
        method: 'POST',
        body: JSON.stringify({
          card_id: card?.providerCardId,
          amount: 100,
          type: 'purchase',
          status: 'success',
          merchant: 'M8a Shop',
          date: new Date(lastWeek.getTime() + 2 * DAY_MS),
        }),
      });
      if (!r.ok) throw new Error(await r.text());
      await env.mint(d.cashbackDistributor as Address, parseUnits('10', 6));
      const lastEpoch = await publicClient.readContract({
        address: d.cashbackDistributor as Address,
        abi: parseAbi(['function lastEpoch() view returns (uint256)']),
        functionName: 'lastEpoch',
      });
      const week = await runWeek(
        {
          db: db.db,
          izipay,
          distributor: viemDistributor(publicClient, relayer, d.cashbackDistributor as Address),
          tierOf: stakingTiers(publicClient, d.zeltStaking as Address),
        },
        { window: { start: lastWeek, end: thisWeek, epoch: lastEpoch + 1n } },
      );
      const mine = week.leaves.find((l) => l.address.toLowerCase() === address.toLowerCase())?.amount ?? 0n;
      if (mine !== parseUnits('1', 6))
        throw new Error(`leaf ${formatUnits(mine, 6)}, expected 1.00 (1% of 100)`);
      await until(
        'indexer saw the epoch',
        async () =>
          (await db.db.select().from(cashbackEpochs).where(eq(cashbackEpochs.epoch, week.epoch))).length > 0,
      );
      await rpcCall(env.rpc, 'evm_increaseTime', [25 * 3600]);
      await rpcCall(env.rpc, 'evm_mine');
      // The dashboard judges the window by chain time (account.balance.chainTime): reload to pick it up.
      await page.reload();
      await signedIn();
      const balanceBefore = await usdc(address);
      await tab('Rewards');
      await page.getByRole('button', { name: /Claim your cashback/ }).click();
      await dialog.getByRole('button', { name: 'Confirm claim' }).click();
      await toast(page, 'Cashback added');
      const balanceAfter = await usdc(address);
      if (balanceAfter - balanceBefore !== mine)
        throw new Error(`balance +${formatUnits(balanceAfter - balanceBefore, 6)}, expected +1.00`);
      await until('account balance KPI shows the cashback', async () =>
        (await kpi('Account balance')).includes(formatUnits(balanceAfter, 6).slice(0, -4)),
      );
      log(
        `   epoch ${week.epoch} claimed: +1.00 USDC (${formatUnits(balanceBefore, 6)} -> ${formatUnits(balanceAfter, 6)})`,
      );
    }

    log(`M8a ${env.mode} OK on chain ${robinhoodTestnet.id}: passkey account ${address}`);
  } catch (e) {
    if (shown) {
      const text = async (sel: string) =>
        (
          (await shown
            ?.locator(sel)
            .first()
            .textContent({ timeout: 1000 })
            .catch(() => '')) ?? ''
        ).replace(/\s+/g, ' ');
      console.error(
        `[m8a] on screen: dialog "${await text('dialog[open]')}" toast "${await text('.toast')}"`,
      );
    }
    throw e;
  } finally {
    for (const stop of stops.reverse()) {
      try {
        await stop();
      } catch (e) {
        console.error('[m8a] cleanup', e);
      }
    }
  }
}

main().catch((e) => {
  console.error('[m8a] FAILED', e);
  process.exit(1);
});
