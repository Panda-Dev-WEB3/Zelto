/**
 * M8b done-when: auto-reload settings, pay a Zelto number, statements and a second passkey work end to end in a
 * real browser.
 *
 *   bun run test:local:m8b   anvil clone of 46630 + contracts (and the validator copy) deployed there (CI)
 *   bun run m8b:testnet      Robinhood testnet 46630 with the recorded deployment (needs webAuthnValidator2 there)
 * Needs Postgres (docker compose up -d db; uses the zelto_test database) and Playwright's Chromium.
 *
 * Two browser users, A and B, each with virtual passkeys:
 *   both create accounts and get test USDC (the same op registers their Zelto numbers) -> A pays B $5 by number,
 *   both see it -> a tampered payee and a lying number lookup are refused before any signature -> A turns on
 *   auto-reload, the keeper tops the card up, A changes the rules, then turns it off -> A adds a second passkey,
 *   signs in with it, signs an operation with it, signs back in with the primary and removes it; the removed
 *   passkey can no longer sign in -> A downloads this month's statement as CSV and PDF.
 */
import { readFile } from 'node:fs/promises';
import { kernelAdminAbi, permissionVId } from '@zelto/account';
import { decimalToCents } from '@zelto/cards';
import { robinhoodTestnet } from '@zelto/chain';
import { accounts, autoreloadPolicies, cards, passkeys, payments, reloadOrders } from '@zelto/db';
import { Keeper } from '@zelto/keeper';
import { eq } from 'drizzle-orm';
import { chromium } from 'playwright';
import { type Address, erc20Abi, type Hex, parseAbi, parseUnits, zeroAddress } from 'viem';
import { type BrowserUser, browserUser, startWebStack, until } from './lib/web-stack';

const registryAbi = parseAbi(['function numberOf(address) view returns (uint32)']);
const validatorAbi = parseAbi([
  'function webAuthnValidatorStorage(address) view returns (uint256 pubKeyX, uint256 pubKeyY)',
]);

async function main() {
  const keeperSecret = crypto.getRandomValues(new Uint8Array(32));
  const stack = await startWebStack('m8b', { keeperSecret });
  const { env, d, db, izipay, origin, local, log } = stack;
  const { publicClient } = env;
  const wait = local ? 60_000 : 240_000;
  const step = (n: number, what: string) => log(`${n}. ${what}`);
  const users: BrowserUser[] = [];

  try {
    const browser = await chromium.launch();
    stack.stops.push(() => browser.close());
    const A = await browserUser(browser, origin, 'm8b:A', local);
    const B = await browserUser(browser, origin, 'm8b:B', local);
    users.push(A, B);
    const usdc = (a: Address) =>
      publicClient.readContract({ address: d.usdc, abi: erc20Abi, functionName: 'balanceOf', args: [a] });
    const numberOf = (a: Address) =>
      publicClient.readContract({
        address: d.numberRegistry,
        abi: registryAbi,
        functionName: 'numberOf',
        args: [a],
      });
    const accountOfPasskey = async (credentialId: string) => {
      const [pk] = await db.db.select().from(passkeys).where(eq(passkeys.credentialId, credentialId));
      const [a] = pk ? await db.db.select().from(accounts).where(eq(accounts.id, pk.accountId)) : [];
      if (!a) throw new Error('no account row');
      return a;
    };
    const credentialOf = async (u: BrowserUser, authenticatorId: string) => {
      const { credentials } = await u.cdp.send('WebAuthn.getCredentials', { authenticatorId });
      const c = credentials[0];
      if (!c) throw new Error('no passkey on the authenticator');
      return Buffer.from(c.credentialId, 'base64').toString('base64url');
    };
    const createWithFaucet = async (u: BrowserUser) => {
      await u.page.goto(`${origin}/dashboard`);
      await u.page.getByRole('button', { name: 'Create your account' }).click();
      await u.signedIn();
      const acct = await accountOfPasskey(await credentialOf(u, u.first));
      await u.tab('Payments');
      await u.page
        .getByRole('button', { name: /Add USDC/ })
        .first()
        .click();
      await u.dialog.getByRole('button', { name: 'Get 100 test USDC' }).click();
      await u.toast(/100 test USDC added.*Zelto number was created/);
      const n = await numberOf(acct.address as Address);
      if (n === 0) throw new Error('no Zelto number after the first operation');
      return { acct, address: acct.address as Address, number: String(n) };
    };

    step(1, 'A and B create accounts; their first operation also registers their Zelto numbers');
    const a = await createWithFaucet(A);
    const b = await createWithFaucet(B);
    await B.page.reload();
    await B.signedIn();
    await B.tab('Payments');
    await B.page
      .getByText(`${b.number.slice(0, 4)} ${b.number.slice(4)}`)
      .first()
      .waitFor({ timeout: wait });
    log(`   A ${a.address} = Zelto ${a.number}; B ${b.address} = Zelto ${b.number}`);

    step(2, 'a tampered payee and a lying number lookup are refused before any signature');
    await A.tab('Payments');
    const attacker = `0x${'ab'.repeat(20)}`;
    await A.page.route('**/trpc/pay.build', async (route) => {
      const res = await route.fetch();
      const body = await res.json();
      const op = body.result.data.op;
      const original = op.callData as string;
      op.callData = original.replace(new RegExp(b.address.slice(2), 'gi'), attacker.slice(2));
      if (op.callData === original) throw new Error('payee not found in callData');
      await route.fulfill({
        status: res.status(),
        contentType: 'application/json',
        body: JSON.stringify(body),
      });
    });
    const before = await A.signCount();
    const pay = async (number: string, amount: string) => {
      await A.page.getByRole('button', { name: /New payment/ }).click();
      await A.dialog.getByLabel('Zelto number').fill(number);
      await A.dialog.getByLabel(/Amount/).fill(amount);
      await A.dialog.getByRole('button', { name: 'Review payment' }).click();
    };
    await pay(b.number, '5');
    await A.dialog.getByText(`Zelto ${b.number.slice(0, 4)} ${b.number.slice(4)}`).waitFor();
    await A.dialog.getByRole('button', { name: 'Confirm payment' }).click();
    await A.dialog.getByText('Stopped before signing').waitFor();
    await A.page.unroute('**/trpc/pay.build');
    await A.closeDialog();
    await A.page.route('**/trpc/pay.lookup*', async (route) => {
      const res = await route.fetch();
      const body = await res.json();
      body.result.data.account = attacker;
      await route.fulfill({
        status: res.status(),
        contentType: 'application/json',
        body: JSON.stringify(body),
      });
    });
    await pay(b.number, '5');
    await A.dialog.getByText('the Zelto service and the chain disagree').waitFor();
    await A.page.unroute('**/trpc/pay.lookup*');
    await A.closeDialog();
    if ((await A.signCount()) !== before) throw new Error('the passkey signed a tampered payment');
    if ((await usdc(b.address)) !== 100_000_000n) throw new Error('a tampered payment moved funds');
    log('   both refused, nothing signed');

    step(3, 'A pays B $5 by Zelto number; both see it');
    await pay(`${b.number.slice(0, 4)} ${b.number.slice(4)}`, '5');
    await A.dialog.getByRole('button', { name: 'Confirm payment' }).click();
    await A.toast('Sent 5.00 USDC');
    if ((await usdc(b.address)) !== 105_000_000n) throw new Error(`B has ${await usdc(b.address)}`);
    const [row] = await db.db.select().from(payments);
    if (row?.toNumber !== Number(b.number) || row.fromNumber !== Number(a.number))
      throw new Error(`payment row ${JSON.stringify(row)}`);
    await A.tab('Activity');
    await A.page
      .locator('.activity-row', { hasText: `Paid ${b.number.slice(0, 4)}` })
      .first()
      .waitFor();
    await B.page.reload();
    await B.signedIn();
    await B.tab('Activity');
    await B.page
      .locator('.activity-row', { hasText: `Received from ${a.number.slice(0, 4)}` })
      .first()
      .waitFor();
    log('   B +5.00 USDC; "Paid" on A, "Received from" on B');

    step(4, 'A issues a card and turns on auto-reload; the keeper tops the card up');
    await A.tab('Card');
    await A.page.getByRole('button', { name: /Issue my card/ }).click();
    await until(
      'card issued',
      async () =>
        (await db.db.select().from(cards).where(eq(cards.accountId, a.acct.id)))[0]?.status === 'issued',
      wait,
    );
    const [card] = await db.db.select().from(cards).where(eq(cards.accountId, a.acct.id));
    await A.page.reload();
    await A.signedIn();
    const setRules = async (r: Record<string, string>, button: string) => {
      await A.tab('Controls');
      await A.page
        .getByRole('button', { name: /Turn on auto-reload|Change rules/ })
        .first()
        .click();
      for (const [label, v] of Object.entries(r)) await A.dialog.getByLabel(label).fill(v);
      await A.dialog.getByRole('button', { name: button }).click();
    };
    await setRules(
      {
        'Floor · USD': '10',
        'Target · USD': '30',
        'Most per reload, fees included · USD': '40',
        'Daily cap, fees included · USD': '100',
      },
      'Turn on auto-reload',
    );
    await A.toast('Auto-reload is on');
    const policy = async () =>
      (await db.db.select().from(autoreloadPolicies).where(eq(autoreloadPolicies.accountId, a.acct.id)))[0];
    const p1 = await policy();
    const installed = async (pid: string) => {
      const cfg = await publicClient.readContract({
        address: a.address,
        abi: kernelAdminAbi,
        functionName: 'validationConfig',
        args: [permissionVId(pid as Hex) as Hex],
      });
      return cfg.hook !== zeroAddress;
    };
    if (!p1?.active || p1.target !== '30.000000' || !(await installed(p1.permissionId)))
      throw new Error(`policy after install: ${JSON.stringify(p1)}`);
    const keeper = new Keeper(
      {
        db: db.db,
        izipay,
        publicClient,
        bundler: env.bundler,
        secret: keeperSecret,
        contracts: {
          reloadEscrow: d.reloadEscrow,
          usdc: d.usdc,
          autoReloadPolicy: d.autoReloadPolicy as Address,
        },
      },
      { log: (m) => log(`keeper: ${m}`) },
    );
    const [first] = await keeper.tick();
    if (first?.decision !== 'opened' || first.amount !== parseUnits('30', 6))
      throw new Error(`keeper: ${JSON.stringify(first, (_, v) => (typeof v === 'bigint' ? String(v) : v))}`);
    await until(
      'auto-reload filled',
      async () =>
        (await db.db.select().from(reloadOrders).where(eq(reloadOrders.accountId, a.acct.id)))[0]?.status ===
        'filled',
      wait,
    );
    const cents = decimalToCents((await izipay.getCard(card?.providerCardId as string)).balanceUsd);
    if (cents < 3000n) throw new Error(`card at ${cents} cents after auto-reload`);
    await A.page.reload();
    await A.signedIn();
    await A.tab('Activity');
    await A.page
      .locator('.activity-row', { hasText: 'Automatic card reload' })
      .first()
      .waitFor({ timeout: wait });
    log(`   permission ${p1.permissionId} installed; keeper reloaded $30, card at $${Number(cents) / 100}`);

    step(5, 'A changes the rules (old permission replaced in one op), then turns auto-reload off');
    await setRules(
      {
        'Floor · USD': '5',
        'Target · USD': '40',
        'Most per reload, fees included · USD': '50',
        'Daily cap, fees included · USD': '120',
      },
      'Save new rules',
    );
    await A.toast('New auto-reload rules saved');
    const p2 = await policy();
    if (!p2?.active || p2.permissionId === p1.permissionId || p2.target !== '40.000000')
      throw new Error(`policy after change: ${JSON.stringify(p2)}`);
    if ((await installed(p1.permissionId)) || !(await installed(p2.permissionId)))
      throw new Error('old permission still installed, or new one missing');
    const [second] = await keeper.tick();
    if (second?.decision !== 'ok: above floor') throw new Error(`keeper after change: ${second?.decision}`);
    await A.tab('Controls');
    await A.page.getByRole('button', { name: 'Change rules' }).first().click();
    await A.dialog.getByRole('button', { name: 'Turn off auto-reload' }).click();
    await A.toast('Auto-reload is off');
    if ((await policy())?.active || (await installed(p2.permissionId)))
      throw new Error('auto-reload still on');
    log(`   ${p1.permissionId} -> ${p2.permissionId}, then removed`);

    step(6, 'A adds a second passkey (another device), signs in and signs with it, then removes it');
    const second2 = await A.addAuthenticator('usb');
    // The new device answers the create prompt; the current passkey answers the confirmation that installs it.
    await A.presence(A.first, false);
    await A.page.route('**/trpc/passkeys.addBuild', async (route) => {
      await A.presence(A.first, true);
      await A.presence(second2, false);
      await route.continue();
    });
    await A.tab('Controls');
    await A.page
      .getByRole('button', { name: /Add a passkey/ })
      .first()
      .click();
    await A.dialog.getByRole('button', { name: 'Add a passkey' }).click();
    await A.toast('Passkey added');
    await A.page.unroute('**/trpc/passkeys.addBuild');
    const k2 = await credentialOf(A, second2);
    const [row2] = await db.db.select().from(passkeys).where(eq(passkeys.credentialId, k2));
    const onV2 = await publicClient.readContract({
      address: d.webAuthnValidator2 as Address,
      abi: validatorAbi,
      functionName: 'webAuthnValidatorStorage',
      args: [a.address],
    });
    if (row2?.slot !== 'second' || row2.pending || onV2[0] !== BigInt(row2.pubX))
      throw new Error('second passkey not installed');
    // sign in with the second passkey only, and sign an operation with it (a non-root validator)
    await A.signOut();
    await A.presence(A.first, false);
    await A.presence(second2, true);
    await A.page.getByRole('button', { name: 'Sign in with a passkey' }).click();
    await A.signedIn();
    const balance = await usdc(a.address);
    await A.tab('Payments');
    // a payment, not the faucet: the faucet works once a day per account (M8c)
    await pay(`${b.number.slice(0, 4)} ${b.number.slice(4)}`, '1');
    await A.dialog.getByRole('button', { name: 'Confirm payment' }).click();
    await A.toast('Sent 1.00 USDC');
    if (balance - (await usdc(a.address)) !== 1_000_000n) throw new Error('second passkey op did not land');
    await A.tab('Controls');
    await A.page.getByText('This device').waitFor();
    // back to the primary; remove the second
    await A.signOut();
    await A.presence(second2, false);
    await A.presence(A.first, true);
    await A.page.getByRole('button', { name: 'Sign in with a passkey' }).click();
    await A.signedIn();
    await A.tab('Controls');
    await A.page.getByRole('button', { name: 'Remove' }).click();
    await A.dialog.getByRole('button', { name: 'Remove passkey' }).click();
    await A.toast('Second passkey removed');
    const gone = await publicClient.readContract({
      address: d.webAuthnValidator2 as Address,
      abi: validatorAbi,
      functionName: 'webAuthnValidatorStorage',
      args: [a.address],
    });
    if (gone[0] !== 0n || (await db.db.select().from(passkeys).where(eq(passkeys.credentialId, k2))).length)
      throw new Error('second passkey not removed');
    await A.signOut();
    await A.presence(A.first, false);
    await A.presence(second2, true);
    await A.page.getByRole('button', { name: 'Sign in with a passkey' }).click();
    await A.page.locator('.onboarding .form-error').waitFor();
    log(
      `   added, used to sign in and to sign an op, removed; then refused: "${await A.page.locator('.onboarding .form-error').textContent()}"`,
    );
    await A.presence(second2, false);
    await A.presence(A.first, true);
    await A.page.getByRole('button', { name: 'Sign in with a passkey' }).click();
    await A.signedIn();

    step(7, "A downloads this month's statement as CSV and PDF");
    await A.tab('Activity');
    const month = new Date().toISOString().slice(0, 7);
    const download = async (format: 'CSV' | 'PDF') => {
      const row = A.page.locator('.order', {
        hasText: new Intl.DateTimeFormat('en', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(
          new Date(`${month}-01T00:00:00Z`),
        ),
      });
      const [dl] = await Promise.all([
        A.page.waitForEvent('download'),
        row.getByRole('button', { name: format }).click(),
      ]);
      const path = await dl.path();
      return { name: dl.suggestedFilename(), bytes: await readFile(path) };
    };
    const csv = await download('CSV');
    const text = csv.bytes.toString('utf8');
    for (const want of ['"Payments sent","6.00"', '"Card reloads (filled)","30.00"', a.address])
      if (!text.includes(want)) throw new Error(`statement CSV lacks ${want}`);
    const pdf = await download('PDF');
    if (pdf.bytes.subarray(0, 5).toString() !== '%PDF-' || pdf.name !== `Zelto-Statement-${month}.pdf`)
      throw new Error(`statement PDF ${pdf.name}`);
    log(`   ${csv.name} (${csv.bytes.length} bytes), ${pdf.name} (${pdf.bytes.length} bytes)`);

    log(`M8b ${env.mode} OK on chain ${robinhoodTestnet.id}: A ${a.address}, B ${b.address}`);
  } catch (e) {
    for (const u of users) console.error(`[m8b] on screen: ${await u.onScreen()}`);
    throw e;
  } finally {
    await stack.stop();
  }
}

main().catch((e) => {
  console.error('[m8b] FAILED', e);
  process.exit(1);
});
