/**
 * The operator's background jobs in one process (hosted testnet, M8c): the filler (reload -> izipay top-up ->
 * escrow.fill, refunds), the auto-reload keeper and the weekly cashback (post the week that ended, expire old
 * epochs). They share one relayer wallet with a nonce manager, so their transactions never collide. The relayer is
 * the escrow operator and the cashback poster; the API pays gas for user operations with its own key.
 *
 * Env:
 *   DATABASE_URL, ROBINHOOD_TESTNET_RPC_URL (optional), ZELTO_DEPLOYMENT (optional, default the 46630 record)
 *   ZELTO_TESTNET_RELAYER_KEY     escrow operator + cashback poster (never printed)
 *   IZIPAY_BASE_URL, IZIPAY_API_KEY, IZIPAY_API_SECRET, IZIPAY_SANDBOX=1
 *   KEEPER_SESSION_SECRET         0x-hex >= 32 bytes, the same as the API's
 *   FILLER_MARGIN_MS              time left before the escrow deadline to start a top-up (default 120000: the
 *                                 testnet escrow gives 5 minutes)
 *   KEEPER_INTERVAL_MS (default 60000), CASHBACK_INTERVAL_MS (default 3600000)
 *   RISK_BLOCKED_COUNTRIES (default CU,IR,KP,SY,RU,BY), RISK_SCREEN_INTERVAL_MS (default 30000)
 * Risk (M9a): deposit screening every 30 s, OFAC + exploits.json daily, filler risk hook, keeper risk controls.
 */
import { SelfBundler } from '@zelto/account';
import { IzipayClient } from '@zelto/cards';
import { epochOf, expireDue, runWeek, stakingTiers, viemDistributor, weekStartOf } from '@zelto/cashback';
import {
  deploymentFor,
  ROBINHOOD_TESTNET_RPC,
  robinhoodTestnet,
  withRpc,
  type ZeltoDeployment,
} from '@zelto/chain';
import { cashbackEpochs, connect } from '@zelto/db';
import { runMigrations } from '@zelto/db/migrate';
import { Filler, sandboxPayer, viemEscrow } from '@zelto/filler';
import { Keeper } from '@zelto/keeper';
import { listScreener, parseBlocked, viemEscrowReads } from '@zelto/risk';
import { fillerRiskCheck, keeperRisk, startScreening } from '@zelto/risk-ops';
import { eq } from 'drizzle-orm';
import {
  type Address,
  createPublicClient,
  createWalletClient,
  type Hex,
  hexToBytes,
  http,
  nonceManager,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

const env = process.env;
const log = (job: string) => (m: string) => console.log(`[${job}] ${m}`);
const need = (k: string) => {
  const v = env[k];
  if (!v) throw new Error(`${k} is required`);
  return v;
};

const blocked = parseBlocked(env.RISK_BLOCKED_COUNTRIES); // throws at startup on an empty or malformed list
const rpc = env.ROBINHOOD_TESTNET_RPC_URL ?? ROBINHOOD_TESTNET_RPC;
const chain = withRpc(robinhoodTestnet, rpc);
const publicClient = createPublicClient({ chain, transport: http(rpc) });
const key = need('ZELTO_TESTNET_RELAYER_KEY');
if (!key.startsWith('0x')) throw new Error('ZELTO_TESTNET_RELAYER_KEY must be 0x-hex');
const relayer = createWalletClient({
  chain,
  transport: http(rpc),
  account: privateKeyToAccount(key as Hex, { nonceManager }),
});
const secret = need('KEEPER_SESSION_SECRET');
if (!/^0x([0-9a-fA-F]{2}){32,}$/.test(secret))
  throw new Error('KEEPER_SESSION_SECRET must be 0x-hex of at least 32 bytes');
if (env.IZIPAY_SANDBOX !== '1')
  throw new Error('IZIPAY_SANDBOX=1 is required until the live invoice payer is wired');

const d: ZeltoDeployment = env.ZELTO_DEPLOYMENT
  ? ((await Bun.file(env.ZELTO_DEPLOYMENT).json()) as ZeltoDeployment)
  : deploymentFor(robinhoodTestnet.id);
if (d.chainId !== (await publicClient.getChainId()))
  throw new Error('deployment chain does not match the RPC');
if (!d.autoReloadPolicy) throw new Error('deployment has no autoReloadPolicy');

await runMigrations();
const { db } = connect();
const screener = listScreener(db);
const riskEvery = Number(env.RISK_SCREEN_INTERVAL_MS ?? 30_000);
if (!(Number.isFinite(riskEvery) && riskEvery > 0))
  console.log(`[risk] RISK_SCREEN_INTERVAL_MS is not a positive number; using 30000`);
startScreening({
  db,
  screener,
  log: log('risk'),
  onError: (e) => console.error('[risk]', e),
  everyMs: Number.isFinite(riskEvery) && riskEvery > 0 ? riskEvery : 30_000,
});
const izipay = new IzipayClient({
  baseUrl: need('IZIPAY_BASE_URL'),
  apiKey: need('IZIPAY_API_KEY'),
  apiSecret: need('IZIPAY_API_SECRET'),
  sandbox: true,
});
const onError = (job: string) => (e: unknown) => console.error(`[${job}]`, e);

const filler = new Filler(
  { db, izipay, payer: sandboxPayer(izipay), escrow: viemEscrow(publicClient, relayer, d.reloadEscrow) },
  {
    marginMs: Number(env.FILLER_MARGIN_MS ?? 120_000),
    log: log('filler'),
    risk: fillerRiskCheck({ db, screener, log: log('risk') }),
  },
);
filler.run(500, onError('filler'));

const keeper = new Keeper(
  {
    db,
    izipay,
    publicClient,
    bundler: new SelfBundler(publicClient, relayer),
    secret: hexToBytes(secret as Hex),
    contracts: {
      reloadEscrow: d.reloadEscrow,
      usdc: d.usdc,
      autoReloadPolicy: d.autoReloadPolicy as Address,
    },
  },
  {
    log: log('keeper'),
    risk: keeperRisk({
      db,
      escrow: viemEscrowReads(publicClient, d.reloadEscrow),
      blocked,
    }),
  },
);
keeper.run(Number(env.KEEPER_INTERVAL_MS ?? 60_000), onError('keeper'));

// Cashback: once the week has ended (Monday 00:00 UTC), post it once; then expire epochs past the claim period.
const distributor = viemDistributor(publicClient, relayer, d.cashbackDistributor);
const tierOf = d.zeltStaking ? stakingTiers(publicClient, d.zeltStaking) : async () => 0;
let lastWeekDone = -1n;
async function cashbackTick() {
  const now = new Date();
  const epoch = epochOf(new Date(weekStartOf(now).getTime() - 7 * 86_400_000));
  if (epoch !== lastWeekDone) {
    const [posted] = await db.select().from(cashbackEpochs).where(eq(cashbackEpochs.epoch, epoch));
    if (!posted) {
      const r = await runWeek({ db, izipay, distributor, tierOf }, { now });
      log('cashback')(`epoch ${epoch}: ${r.root ? `posted ${r.postTx}` : 'no qualifying spend'}`);
    }
    lastWeekDone = epoch;
  }
  const expired = await expireDue(db, distributor, now);
  if (expired.length) log('cashback')(`expired epochs ${expired.join(', ')}`);
}
const tick = () => cashbackTick().catch(onError('cashback'));
await tick();
setInterval(tick, Number(env.CASHBACK_INTERVAL_MS ?? 3_600_000));

console.log(
  `[worker] filler, keeper, cashback and risk screening running for ${relayer.account.address} on chain ${d.chainId}`,
);
