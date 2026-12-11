/**
 * The whole web-app stack for browser end-to-end runs (M8b): chain (local clone or testnet), contracts (+ the
 * second-passkey validator copy), Postgres, izipay mock, API with the web-app services, indexer, filler, the built
 * dashboard behind the web server's /trpc proxy, and helpers to drive headless Chromium users that each carry
 * CDP virtual authenticators (internal, resident, user-verifying passkeys).
 */
import { join } from 'node:path';
import { createApp, type RiskServices } from '@zelto/api';
import { IzipayClient } from '@zelto/cards';
import { deploymentFor, deployValidatorCopy, type ZeltoDeployment } from '@zelto/chain';
import { testDb } from '@zelto/db/testing';
import { Filler, sandboxPayer, viemEscrow } from '@zelto/filler';
import { Indexer, viemSource } from '@zelto/indexer';
import { createMock } from '@zelto/izipay-mock';
import { spawn } from 'bun';
import type { Browser, CDPSession, Page } from 'playwright';
import { createPublicClient, http } from 'viem';
import { startWebServer } from '../../apps/web/scripts/serve';
import { ROOT, setupE2e } from './e2e-env';

export async function freePort(): Promise<number> {
  const s = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response() });
  const p = s.port as number;
  s.stop(true);
  return p;
}

export const rpcCall = (url: string, method: string, params: unknown[] = []) =>
  fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  }).then((r) => r.json());

export async function startWebStack(
  name: string,
  opts: { keeperSecret: Uint8Array; manual?: boolean; trustProxy?: boolean; risk?: RiskServices },
) {
  const env = await setupE2e(name, [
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
  const stop = async () => {
    for (const s of stops.reverse()) {
      try {
        await s();
      } catch (e) {
        console.error(`[${name}] cleanup`, e);
      }
    }
  };

  try {
    // contracts
    let d: ZeltoDeployment;
    let deploymentFile: string;
    if (!local) {
      d = deploymentFor(46630);
      deploymentFile = join(ROOT, 'contracts', 'deployments', '46630.json');
      if (!d.webAuthnValidator2)
        throw new Error('no webAuthnValidator2 in the 46630 deployment: run bun run deploy:validator2 first');
      if (!d.autoReloadPolicy || !d.sessionKeySigner)
        throw new Error('no auto-reload modules in the 46630 deployment');
    } else {
      const file = 'deployments/local-46630.json';
      for (const script of ['script/DeployTestnet.s.sol', 'script/DeployAutoReload.s.sol']) {
        const forge = spawn(['forge', 'script', script, '--rpc-url', env.rpc, '--broadcast'], {
          cwd: join(ROOT, 'contracts'),
          env: { ...process.env, ZELTO_TESTNET_RELAYER_KEY: env.relayerKey, DEPLOYMENTS_FILE: file },
          stdout: 'ignore',
          stderr: 'pipe',
        });
        if ((await forge.exited) !== 0)
          throw new Error(`local deploy (${script}) failed: ${await new Response(forge.stderr).text()}`);
      }
      deploymentFile = join(ROOT, 'contracts', file);
      d = (await Bun.file(deploymentFile).json()) as ZeltoDeployment;
      const copy = await deployValidatorCopy(publicClient, relayer);
      d = { ...d, webAuthnValidator2: copy.address };
      await Bun.write(deploymentFile, `${JSON.stringify(d, null, 2)}\n`);
    }
    if (d.usdc.toLowerCase() !== env.usdc.toLowerCase()) throw new Error('deployment USDC is not MockUSDC');
    log(`second-passkey validator ${d.webAuthnValidator2}`);

    // database, izipay mock, API, indexer, filler
    const db = await testDb();
    await db.reset();
    stops.push(() => db.close());
    const HOOK = `whsec_${name}_${crypto.randomUUID()}`;
    const KEY = `izpk_test_${name}`;
    const SECRET = `izps_test_${name}_${crypto.randomUUID()}`;
    const webPort = opts.manual ? Number(process.env.PORT ?? 4178) : await freePort();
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
    const app = createApp(
      {
        db: db.db,
        verify: async () => false,
        jwtSecret: new TextEncoder().encode(`${name}-${crypto.randomUUID()}-jwt-secret`),
        domain: `localhost:${webPort}`,
        uri: origin,
        chainId: d.chainId,
      },
      {
        izipayWebhookSecret: HOOK,
        trustProxy: opts.trustProxy,
        services: {
          publicClient,
          bundler: env.bundler,
          deployment: d,
          usePrecompiled: env.rip7212 && !env.forceFallback,
          webauthn: { rpId: 'localhost', origins: [origin] },
          izipay,
          payer,
          cardEmailDomain: 'cards.zelto.test',
          testnet: true,
          keeperSecret: opts.keeperSecret,
          risk: opts.risk,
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
    stops.push(indexer.run(250, undefined, (e) => console.error(`[${name}] indexer`, e)));
    const filler = new Filler(
      { db: db.db, izipay, payer, escrow: viemEscrow(publicClient, relayer, d.reloadEscrow) },
      { marginMs: 2 * 60_000, log: (m) => log(`filler: ${m}`) },
    );
    stops.push(filler.run(500, (e) => console.error(`[${name}] filler`, e)));

    // the dashboard, built against this deployment and chain RPC, behind the /trpc proxy
    const build = spawn(['bun', 'run', 'apps/web/scripts/build-dashboard.ts'], {
      cwd: ROOT,
      env: { ...process.env, ZELTO_DEPLOYMENT: deploymentFile, ZELTO_RPC_URL: env.rpc },
      stdout: 'ignore',
      stderr: 'pipe',
    });
    if ((await build.exited) !== 0)
      throw new Error(`dashboard build failed: ${await new Response(build.stderr).text()}`);
    const web = startWebServer({ port: webPort, apiUrl: `http://127.0.0.1:${apiPort}` });
    stops.push(() => web.stop(true));

    return { env, d, deploymentFile, db, mock, izipay, payer, origin, local, stops, stop, log };
  } catch (e) {
    await stop();
    throw e;
  }
}

export type WebStack = Awaited<ReturnType<typeof startWebStack>>;

/** A browser user: its own context (session storage) and virtual authenticators; `headers` go on every request. */
export async function browserUser(
  browser: Browser,
  origin: string,
  label: string,
  local: boolean,
  headers?: Record<string, string>,
) {
  const context = await browser.newContext({
    acceptDownloads: true,
    baseURL: origin,
    extraHTTPHeaders: headers,
  });
  const page = await context.newPage();
  page.on('console', (m) => m.type() === 'error' && console.error(`[${label}] console`, m.text()));
  page.on('pageerror', (e) => console.error(`[${label}] page error`, e.message));
  const cdp: CDPSession = await context.newCDPSession(page);
  await cdp.send('WebAuthn.enable', { enableUI: false });
  /** Chrome allows one internal (platform) authenticator; another device is a security key or a phone. */
  const addAuthenticator = async (transport: 'internal' | 'usb' = 'internal') =>
    (
      await cdp.send('WebAuthn.addVirtualAuthenticator', {
        options: {
          protocol: 'ctap2',
          transport,
          hasResidentKey: true,
          hasUserVerification: true,
          isUserVerified: true,
          automaticPresenceSimulation: true,
        },
      })
    ).authenticatorId;
  const first = await addAuthenticator();
  /** Only authenticators with presence on answer a prompt: this picks which passkey (device) is used. */
  const presence = (authenticatorId: string, enabled: boolean) =>
    cdp.send('WebAuthn.setAutomaticPresenceSimulation', { authenticatorId, enabled });
  const signCount = async (authenticatorId = first) => {
    const { credentials } = await cdp.send('WebAuthn.getCredentials', { authenticatorId });
    return credentials.reduce((n, c) => n + (c.signCount ?? 0), 0);
  };

  const wait = local ? 60_000 : 240_000;
  const dialog = page.locator('dialog.account-dialog');
  const ui = {
    dialog,
    toast: (text: string | RegExp) =>
      page.locator('.toast[data-show="true"]', { hasText: text }).waitFor({ timeout: wait }),
    tab: (name: string) => page.locator('nav.w2__nav').getByRole('button', { name }).click(),
    closeDialog: async () => {
      if (await dialog.evaluate((el: HTMLDialogElement) => el.open))
        await page.getByLabel('Close dialog').click();
    },
    /** Signed in = the dashboard nav is up; an error on the onboarding screen fails with its text. */
    signedIn: async () => {
      const nav = page.locator('nav.w2__nav');
      const err = page.locator('.onboarding .form-error');
      await nav.or(err).first().waitFor({ timeout: 30_000 });
      if (await err.isVisible()) throw new Error(`sign-in refused: ${await err.textContent()}`);
    },
    signOut: async () => {
      await page.getByRole('button', { name: 'Your account' }).click();
      await dialog.getByRole('button', { name: /Sign out/ }).click();
      await page.getByRole('button', { name: 'Sign in with a passkey' }).waitFor();
    },
    onScreen: async () => {
      const text = async (sel: string) =>
        (
          (await page
            .locator(sel)
            .first()
            .textContent({ timeout: 1000 })
            .catch(() => '')) ?? ''
        ).replace(/\s+/g, ' ');
      return `dialog "${await text('dialog[open]')}" toast "${await text('.toast')}"`;
    },
  };
  return { context, page, cdp, first, addAuthenticator, presence, signCount, ...ui };
}

export type BrowserUser = Awaited<ReturnType<typeof browserUser>>;

export const until = async (what: string, cond: () => Promise<boolean>, ms: number) => {
  const t0 = Date.now();
  while (!(await cond())) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(250);
  }
};

export type { Page };
