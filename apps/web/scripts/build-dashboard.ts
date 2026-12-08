/**
 * Bundles the dashboard (src/dashboard/app.jsx + its CSS) into site/dashboard/app-<hash>.js and app-<hash>.css and
 * writes site/dashboard/index.html from src/dashboard/index.html pointing at them. All three are build artefacts
 * (git-ignored). Content-hashed names let the server cache them for a year.
 */
import { mkdirSync, readdirSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';

const root = join(import.meta.dir, '..');
// Chain and contracts the operation check compares against (src/dashboard/config.js). ZELTO_DEPLOYMENT picks the
// deployment JSON (default: the recorded Robinhood testnet deployment); ZELTO_CHAIN_NAME and ZELTO_TESTNET label it;
// ZELTO_RPC_URL is the chain RPC the browser reads Zelto numbers from.
const deploymentFile = process.env.ZELTO_DEPLOYMENT ?? join(root, '../../contracts/deployments/46630.json');
const d = (await Bun.file(deploymentFile).json()) as Record<string, string | number>;
for (const k of ['chainId', 'usdc', 'reloadEscrow', 'cashbackDistributor'])
  if (!d[k]) throw new Error(`${deploymentFile}: missing ${k}`);
const config = {
  chainId: Number(d.chainId),
  chainName: process.env.ZELTO_CHAIN_NAME ?? (d.chainId === 46630 ? 'Robinhood testnet' : 'Elysium'),
  testnet: (process.env.ZELTO_TESTNET ?? (d.chainId === 46630 ? '1' : '0')) === '1',
  contracts: Object.fromEntries(
    [
      'usdc',
      'reloadEscrow',
      'cashbackDistributor',
      'numberRegistry',
      'autoReloadPolicy',
      'sessionKeySigner',
      'webAuthnValidator2',
    ].flatMap((k) => (d[k] ? [[k, d[k]]] : [])),
  ),
  // Payments resolve the Zelto number on chain through this RPC, not through the Zelto API.
  rpcUrl: process.env.ZELTO_RPC_URL ?? (d.chainId === 46630 ? 'https://rpc.testnet.chain.robinhood.com' : ''),
};
const outdir = join(root, 'site/dashboard');
mkdirSync(outdir, { recursive: true });
for (const f of readdirSync(outdir)) if (/\.(js|css|html)$/.test(f)) rmSync(join(outdir, f));
const result = await Bun.build({
  entrypoints: [join(root, 'src/dashboard/app.jsx')],
  outdir,
  naming: '[name]-[hash].[ext]',
  target: 'browser',
  format: 'esm',
  minify: true,
  // The CSS points at site files by absolute URL (/assets/...); they are served, not bundled.
  external: ['/assets/*'],
  define: { 'process.env.NODE_ENV': '"production"', ZELTO_CONFIG: JSON.stringify(config) },
});
if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}
const named = (ext: string) => {
  const out = result.outputs.find((o) => o.path.endsWith(ext));
  if (!out) throw new Error(`no ${ext} output`);
  return basename(out.path);
};
const html = (await Bun.file(join(root, 'src/dashboard/index.html')).text())
  .replace('{{js}}', named('.js'))
  .replace('{{css}}', named('.css'));
await Bun.write(join(outdir, 'index.html'), html);
console.log(`[web] chain ${config.chainId} (${config.chainName}${config.testnet ? ', testnet' : ''})`);
for (const out of result.outputs)
  console.log(`[web] built ${out.path.replace(root, 'apps/web')} (${out.size} bytes)`);
