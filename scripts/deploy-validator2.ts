/**
 * Deploys the second-passkey validator (an exact copy of the WebAuthn validator v0.0.3 runtime, CREATE2 with a
 * fixed salt) on Robinhood testnet 46630 and records it as `webAuthnValidator2` in contracts/deployments/46630.json.
 * Idempotent: an existing copy is checked byte for byte and only recorded.
 *
 *   bun run deploy:validator2
 *
 * Needs ZELTO_TESTNET_RELAYER_KEY in .env (never printed).
 */
import { join } from 'node:path';
import {
  deployValidatorCopy,
  ROBINHOOD_TESTNET_RPC,
  robinhoodTestnet,
  type ZeltoDeployment,
} from '@zelto/chain';
import { createPublicClient, createWalletClient, type Hex, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { ROOT } from './lib/e2e-env';

const key = process.env.ZELTO_TESTNET_RELAYER_KEY;
if (!key?.startsWith('0x')) throw new Error('Set ZELTO_TESTNET_RELAYER_KEY in .env');
const rpc = process.env.ROBINHOOD_TESTNET_RPC_URL ?? ROBINHOOD_TESTNET_RPC;
const publicClient = createPublicClient({ chain: robinhoodTestnet, transport: http(rpc) });
const wallet = createWalletClient({
  chain: robinhoodTestnet,
  transport: http(rpc),
  account: privateKeyToAccount(key as Hex),
});
if ((await publicClient.getChainId()) !== 46630) throw new Error('not Robinhood testnet 46630');

const r = await deployValidatorCopy(publicClient, wallet);
console.log(
  `second-passkey validator ${r.address} ${r.deployed ? `deployed in ${r.txHash}` : '(already deployed)'}`,
);

const file = join(ROOT, 'contracts', 'deployments', '46630.json');
const d = (await Bun.file(file).json()) as ZeltoDeployment;
if (d.webAuthnValidator2?.toLowerCase() !== r.address.toLowerCase()) {
  await Bun.write(file, `${JSON.stringify({ ...d, webAuthnValidator2: r.address }, null, 2)}\n`);
  console.log(`recorded in ${file}`);
}
