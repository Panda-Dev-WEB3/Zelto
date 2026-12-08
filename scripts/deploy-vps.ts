/**
 * Deploys the hosted testnet (M8c) to the VPS over SSH.
 *
 *   bun run deploy:vps            ships HEAD's tree (must be committed and pushed), builds, restarts, waits for health
 *   bun run deploy:vps -- --dirty ships the working tree as it is (verification before a push; marked "-dirty")
 *   bun run deploy:vps -- --setup first time: /opt/zelto layout, server .env (secrets generated here, sent over SSH
 *                                 stdin, never printed), API gas key funded from the relayer, nginx site, certificate
 *
 * Needs in the git-ignored .env: DEPLOY_HOST (user@host), DEPLOY_SSH_KEY (path), ZELTO_TESTNET_RELAYER_KEY.
 * Ships only what the image needs (package files, packages, services, apps, contract deployment records), and only
 * files git tracks or would track (.gitignore'd files such as .env and private/ never leave this machine).
 */
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { ROBINHOOD_TESTNET_RPC, robinhoodTestnet } from '@zelto/chain';
import { createPublicClient, createWalletClient, formatEther, type Hex, http, parseEther } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { ROOT } from './lib/e2e-env';

const DOMAIN = 'zelto-bank.com';
const ORIGIN = `https://${DOMAIN}`;
const SHIP = [
  'package.json',
  'bun.lock',
  'bunfig.toml',
  'tsconfig.json',
  'packages',
  'services',
  'apps',
  'contracts/deployments',
  'deploy',
];
const COMPOSE = 'docker compose -p zelto -f /opt/zelto/src/deploy/compose.yml --env-file /opt/zelto/.env';
const API_GAS = parseEther(process.env.API_GAS_FUND_ETH ?? '0.004');

const args = new Set(process.argv.slice(2));
const host = process.env.DEPLOY_HOST;
const key = process.env.DEPLOY_SSH_KEY?.replace(/^~|^\$env:USERPROFILE|^%USERPROFILE%/, homedir());
if (!host || !key) throw new Error('Set DEPLOY_HOST and DEPLOY_SSH_KEY in .env');
const log = (m: string) => console.log(`[deploy] ${m}`);

async function run(
  cmd: string[],
  opts: { stdin?: Blob | ReadableStream; cwd?: string; quiet?: boolean } = {},
) {
  const p = Bun.spawn(cmd, {
    cwd: opts.cwd ?? ROOT,
    stdin: opts.stdin ?? 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [out, err, code] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
    p.exited,
  ]);
  if (code !== 0) throw new Error(`${cmd[0]} failed (${code}): ${err.trim() || out.trim()}`);
  if (!opts.quiet && out.trim()) console.log(out.trim());
  return out.trim();
}
const ssh = (script: string, opts: { stdin?: Blob | ReadableStream; quiet?: boolean } = {}) =>
  run(
    [
      'ssh',
      '-i',
      key,
      '-o',
      'BatchMode=yes',
      '-o',
      'ConnectTimeout=20',
      host,
      `set -euo pipefail; ${script}`,
    ],
    opts,
  );
const git = (...a: string[]) => run(['git', ...a], { quiet: true });

// ------------------------------------------------------------------ what to ship
const sha = await git('rev-parse', '--short=12', 'HEAD');
const dirty = (await git('status', '--porcelain')) !== '';
let version = sha;
if (args.has('--dirty')) {
  version = dirty ? `${sha}-dirty` : sha;
} else {
  if (dirty)
    throw new Error('uncommitted changes: commit and push first (or --dirty to verify before a push)');
  await git('fetch', '--quiet', 'origin');
  const pushed = await run(['git', 'branch', '-r', '--contains', 'HEAD'], { quiet: true });
  if (!pushed.includes('origin/'))
    throw new Error(`HEAD ${sha} is not pushed: the hosted site is always a pushed commit`);
}

// ------------------------------------------------------------------ first-time setup
async function setup() {
  log('layout /opt/zelto');
  await ssh(
    'sudo mkdir -p /opt/zelto/src /opt/zelto/data/pg /opt/zelto/data/izipay /opt/zelto/data/backups && sudo chown $(id -un):$(id -gn) /opt/zelto /opt/zelto/src && sudo chown 1000:1000 /opt/zelto/data/izipay',
  );
  const has = await ssh('sudo test -f /opt/zelto/.env && echo yes || echo no', { quiet: true });
  const rpc = process.env.ROBINHOOD_TESTNET_RPC_URL ?? ROBINHOOD_TESTNET_RPC;
  const publicClient = createPublicClient({ chain: robinhoodTestnet, transport: http(rpc) });
  if (has === 'no') {
    const relayerKey = process.env.ZELTO_TESTNET_RELAYER_KEY;
    if (!relayerKey?.startsWith('0x')) throw new Error('ZELTO_TESTNET_RELAYER_KEY missing in .env');
    const hex = (n: number) => Buffer.from(crypto.getRandomValues(new Uint8Array(n))).toString('hex');
    const apiKey = generatePrivateKey();
    const env = `${(await Bun.file(join(ROOT, 'deploy', 'env.example')).text())
      .split('\n')
      .filter((l) => !l.startsWith('#') && l.trim())
      .map((l) => {
        const name = l.split('=')[0] as string;
        const value: Record<string, string> = {
          POSTGRES_PASSWORD: hex(24),
          JWT_SECRET: hex(48),
          KEEPER_SESSION_SECRET: `0x${hex(32)}`,
          ZELTO_TESTNET_RELAYER_KEY: relayerKey,
          API_BUNDLER_KEY: apiKey,
          RELAYER_MIN_ETH: '0.0005',
          IZIPAY_API_KEY: `izpk_test_${hex(12)}`,
          IZIPAY_API_SECRET: `izps_test_${hex(24)}`,
          IZIPAY_WEBHOOK_SECRET: `whsec_${hex(24)}`,
        };
        return name in value ? `${name}=${value[name]}` : l;
      })
      .join('\n')}\n`;
    await ssh(
      'f=$(mktemp); cat > $f; sudo install -m 640 -o root -g $(id -gn) $f /opt/zelto/.env; rm -f $f',
      {
        stdin: new Blob([env]),
      },
    );
    log('server .env written (secrets not shown)');
    // Fund the API's gas key from the relayer (testnet ETH between our own keys).
    const relayer = createWalletClient({
      chain: robinhoodTestnet,
      transport: http(rpc),
      account: privateKeyToAccount(relayerKey as Hex),
    });
    const apiAddress = privateKeyToAccount(apiKey).address;
    const hash = await relayer.sendTransaction({ to: apiAddress, value: API_GAS });
    await publicClient.waitForTransactionReceipt({ hash });
    log(`API gas key ${apiAddress} funded with ${formatEther(API_GAS)} ETH (${hash})`);
  } else log('server .env exists: kept');

  log('nginx site and certificate');
  const conf = await Bun.file(join(ROOT, 'deploy', 'nginx', `${DOMAIN}.conf`)).text();
  const limits = await Bun.file(join(ROOT, 'deploy', 'nginx', 'zelto-ratelimit.conf')).text();
  await ssh(
    'f=$(mktemp); cat > $f; sudo install -m 644 $f /etc/nginx/conf.d/zelto-ratelimit.conf; rm -f $f',
    {
      stdin: new Blob([limits]),
    },
  );
  const hasCert = await ssh(
    `sudo test -f /etc/letsencrypt/live/${DOMAIN}/fullchain.pem && echo yes || echo no`,
    {
      quiet: true,
    },
  );
  if (hasCert === 'no') {
    // HTTP-only first, so certbot can answer the challenge; then the full site.
    const httpOnly = conf.slice(0, conf.indexOf('server {', conf.indexOf('server {') + 1));
    await ssh(
      `f=$(mktemp); cat > $f; sudo install -m 644 $f /etc/nginx/sites-available/${DOMAIN} && rm -f $f && sudo ln -sf /etc/nginx/sites-available/${DOMAIN} /etc/nginx/sites-enabled/${DOMAIN} && sudo nginx -t && sudo systemctl reload nginx`,
      { stdin: new Blob([httpOnly]) },
    );
    await ssh(`sudo certbot certonly --nginx --non-interactive -d ${DOMAIN} -d www.${DOMAIN}`);
  }
  await ssh(
    `f=$(mktemp); cat > $f; sudo install -m 644 $f /etc/nginx/sites-available/${DOMAIN} && rm -f $f && sudo ln -sf /etc/nginx/sites-available/${DOMAIN} /etc/nginx/sites-enabled/${DOMAIN} && sudo nginx -t && sudo systemctl reload nginx`,
    { stdin: new Blob([conf]) },
  );
}
if (args.has('--setup')) await setup();

// ------------------------------------------------------------------ ship, build, restart
const listed = (await run(['git', 'ls-files', '-co', '--exclude-standard', '--', ...SHIP], { quiet: true }))
  .split('\n')
  .filter(Boolean);
const files = args.has('--dirty')
  ? listed
  : (await git('ls-tree', '-r', '--name-only', 'HEAD', '--', ...SHIP)).split('\n');
const dir = mkdtempSync(join(tmpdir(), 'zelto-deploy-'));
try {
  const list = join(dir, 'files.txt');
  writeFileSync(list, `${files.filter((f) => f && existsSync(join(ROOT, f))).join('\n')}\n`);
  const archive = join(dir, 'src.tgz');
  if (args.has('--dirty')) {
    // To stdout: GNU tar would read "D:\..." as a remote host.
    const p = Bun.spawn(['tar', '-czf', '-', '-T', list], {
      cwd: ROOT,
      stdout: Bun.file(archive),
      stderr: 'pipe',
    });
    if ((await p.exited) !== 0) throw new Error(`tar failed: ${await new Response(p.stderr).text()}`);
  } else await run(['git', 'archive', '--format=tar.gz', '-o', archive, 'HEAD', '--', ...SHIP]);
  log(`shipping ${files.length} files (${(Bun.file(archive).size / 1e6).toFixed(1)} MB), version ${version}`);
  await ssh(
    'rm -rf /opt/zelto/src.next && mkdir -p /opt/zelto/src.next && tar -xzf - -C /opt/zelto/src.next && rm -rf /opt/zelto/src.prev && mv /opt/zelto/src /opt/zelto/src.prev && mv /opt/zelto/src.next /opt/zelto/src',
    { stdin: Bun.file(archive) },
  );
} finally {
  rmSync(dir, { recursive: true, force: true });
}
log('building the image');
await ssh(`cd /opt/zelto/src && ZELTO_VERSION=${version} ${COMPOSE} build app`, { quiet: true });
log('starting');
await ssh(`ZELTO_VERSION=${version} ${COMPOSE} up -d --remove-orphans`, { quiet: true });
await ssh(
  'for i in $(seq 60); do curl -fsS http://127.0.0.1:8790/healthz && exit 0; sleep 3; done; echo "not healthy"; exit 1',
);
const pub = await fetch(`${ORIGIN}/healthz`).then(
  (r) => `${r.status}`,
  (e) => String(e),
);
log(`${ORIGIN}/healthz: ${pub}`);
await ssh(`${COMPOSE} ps --format '{{.Service}}\t{{.Status}}'`);
log(`deployed ${version}`);
