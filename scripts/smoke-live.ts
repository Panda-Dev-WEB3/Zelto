/**
 * M8c done-when: the hosted testnet works end to end from the public origin, in a real browser.
 *
 *   bun run smoke:live                 against https://zelto-bank.com
 *   SMOKE_ORIGIN=https://… bun run smoke:live
 *
 * Needs Playwright's Chromium only: no database, no keys. Uses the site as anyone would, with CDP virtual passkeys
 * (rpId = the origin's host). Each run creates two new testnet accounts, so it spends a little of the hosted API's
 * test gas: run it after a deploy, not in a loop.
 *
 *   origin checks (healthz, HTTP and www redirects, security headers, testnet notice) -> A and B create accounts and
 *   get test USDC (which also registers their Zelto numbers) -> A issues a test card, labelled as one -> A pays B
 *   $1 by Zelto number; B's balance and activity show it.
 */
import { deploymentFor, ROBINHOOD_TESTNET_RPC, robinhoodTestnet, withRpc } from '@zelto/chain';
import { chromium } from 'playwright';
import { type Address, createPublicClient, erc20Abi, http } from 'viem';
import { type BrowserUser, browserUser, until } from './lib/web-stack';

const ORIGIN = (process.env.SMOKE_ORIGIN ?? 'https://zelto-bank.com').replace(/\/$/, '');
const host = new URL(ORIGIN).host;
const log = (m: string) => console.log(`[smoke] ${m}`);
const fail = (m: string): never => {
  throw new Error(m);
};
const WAIT = 240_000;

async function originChecks() {
  const health = await fetch(`${ORIGIN}/healthz`);
  const h = (await health.json()) as { ok: boolean; db: boolean; chainHead?: string };
  if (!health.ok || !h.ok || !h.db || !h.chainHead) fail(`healthz ${health.status} ${JSON.stringify(h)}`);
  for (const from of [`http://${host}/about`, `https://www.${host}/about`]) {
    const r = await fetch(from, { redirect: 'manual' });
    const to = r.headers.get('location');
    if (r.status !== 301 || to !== `${ORIGIN}/about`) fail(`${from}: ${r.status} -> ${to}`);
  }
  for (const path of ['/', '/dashboard', '/health']) {
    const r = await fetch(`${ORIGIN}${path}`);
    const hd = r.headers;
    if (!hd.get('strict-transport-security')?.includes('max-age=')) fail(`${path}: no HSTS`);
    if (!hd.get('content-security-policy')?.includes("frame-ancestors 'none'")) fail(`${path}: CSP`);
    if (hd.get('x-content-type-options') !== 'nosniff') fail(`${path}: nosniff`);
  }
  const webhook = await fetch(`${ORIGIN}/webhooks/izipay`, { method: 'POST' });
  if (webhook.status !== 404) fail(`webhooks reachable from the internet: ${webhook.status}`);
  log(`1. ${ORIGIN}: healthy at block ${h.chainHead}; redirects, headers, webhooks closed`);
}

async function main() {
  await originChecks();
  const d = deploymentFor(robinhoodTestnet.id);
  const rpc = process.env.ROBINHOOD_TESTNET_RPC_URL ?? ROBINHOOD_TESTNET_RPC;
  const chain = createPublicClient({ chain: withRpc(robinhoodTestnet, rpc), transport: http(rpc) });
  const usdc = (a: Address) =>
    chain.readContract({ address: d.usdc, abi: erc20Abi, functionName: 'balanceOf', args: [a] });

  const browser = await chromium.launch();
  const users: BrowserUser[] = [];
  try {
    const A = await browserUser(browser, ORIGIN, 'smoke:A', false);
    const B = await browserUser(browser, ORIGIN, 'smoke:B', false);
    users.push(A, B);

    const create = async (u: BrowserUser) => {
      await u.page.goto(`${ORIGIN}/dashboard`);
      await u.page.locator('.testnet-banner').waitFor();
      await u.page.getByRole('button', { name: 'Create your account' }).click();
      await u.signedIn();
      await u.tab('Payments');
      await u.page
        .getByRole('button', { name: /Add USDC/ })
        .first()
        .click();
      await u.dialog.getByRole('button', { name: 'Get 100 test USDC' }).click();
      await u.toast(/100 test USDC added.*Zelto number was created/);
      await u.closeDialog();
      await u.page.reload();
      await u.signedIn();
      await u.tab('Payments');
      const number = (
        await u.page.locator('p.account-number:not(.address)').first().textContent({ timeout: WAIT })
      )
        ?.replace(/\s/g, '')
        .trim();
      const address = (await u.page.locator('p.account-number.address').first().textContent())?.trim();
      if (!number || !/^\d{8}$/.test(number)) fail(`no Zelto number on screen (${number})`);
      if (!address?.startsWith('0x')) fail('no account address on screen');
      return { number: number as string, address: address as Address };
    };

    const a = await create(A);
    const b = await create(B);
    if ((await usdc(a.address)) !== 100_000_000n || (await usdc(b.address)) !== 100_000_000n)
      fail('faucet balances are not 100 USDC');
    log(`2. A ${a.address} = Zelto ${a.number}; B ${b.address} = Zelto ${b.number}; 100 test USDC each`);

    await A.tab('Card');
    await A.page.getByRole('button', { name: /Issue my card/ }).click();
    await A.page.locator('.bank-card-top', { hasText: 'TEST CARD' }).waitFor({ timeout: WAIT });
    await A.page.getByText('Test card: it cannot be used for payments.').waitFor();
    await until(
      'card issued',
      async () => {
        await A.page.reload();
        await A.signedIn();
        await A.tab('Card');
        return A.page
          .getByRole('button', { name: 'Show details' })
          .isVisible({ timeout: 5000 })
          .catch(() => false);
      },
      WAIT,
    );
    log('3. A issued a test card, labelled "TEST CARD"');

    await A.tab('Payments');
    await A.page.getByRole('button', { name: /New payment/ }).click();
    await A.dialog.getByLabel('Zelto number').fill(`${b.number.slice(0, 4)} ${b.number.slice(4)}`);
    await A.dialog.getByLabel(/Amount/).fill('1');
    await A.dialog.getByRole('button', { name: 'Review payment' }).click();
    await A.dialog.getByText(`Zelto ${b.number.slice(0, 4)} ${b.number.slice(4)}`).waitFor();
    await A.dialog.getByRole('button', { name: 'Confirm payment' }).click();
    await A.toast('Sent 1.00 USDC');
    await until('B credited', async () => (await usdc(b.address)) === 101_000_000n, WAIT);
    await B.page.reload();
    await B.signedIn();
    await B.tab('Activity');
    await B.page
      .locator('.activity-row', { hasText: `Received from ${a.number.slice(0, 4)}` })
      .first()
      .waitFor({ timeout: WAIT });
    log('4. A paid B 1.00 USDC by Zelto number; B sees "Received from"');

    log(`OK: ${ORIGIN} on chain ${robinhoodTestnet.id}`);
  } catch (e) {
    for (const u of users) console.error(`[smoke] on screen: ${await u.onScreen()}`);
    throw e;
  } finally {
    await browser.close();
  }
}

main().catch((e) => {
  console.error('[smoke] FAILED', e);
  process.exit(1);
});
