/**
 * Bundles the dashboard (src/dashboard/app.jsx + its CSS) into site/dashboard/app.js and app.css.
 * Both outputs are build artefacts (git-ignored); site/dashboard/index.html loads them.
 */
import { join } from 'node:path';

const root = join(import.meta.dir, '..');
const result = await Bun.build({
  entrypoints: [join(root, 'src/dashboard/app.jsx')],
  outdir: join(root, 'site/dashboard'),
  naming: '[name].[ext]',
  target: 'browser',
  format: 'esm',
  minify: true,
  // The CSS points at site files by absolute URL (/assets/...); they are served, not bundled.
  external: ['/assets/*'],
  define: { 'process.env.NODE_ENV': '"production"' },
});
if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}
for (const out of result.outputs)
  console.log(`[web] built ${out.path.replace(root, 'apps/web')} (${out.size} bytes)`);
