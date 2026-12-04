/**
 * Local preview of apps/web/site with clean URLs (/about -> /about/index.html) and the site's 404 page.
 * Listens on 127.0.0.1 only. PORT selects the port (default 4178).
 */
import { join, normalize, sep } from 'node:path';

const root = join(import.meta.dir, '..', 'site');
const port = Number(process.env.PORT ?? 4178);

async function resolve(pathname: string): Promise<{ file: ReturnType<typeof Bun.file>; status: number }> {
  const requested = normalize(join(root, decodeURIComponent(pathname)));
  if (requested !== root && !requested.startsWith(root + sep))
    return { file: Bun.file(join(root, '404.html')), status: 404 };
  for (const candidate of [requested, join(requested, 'index.html'), `${requested}.html`]) {
    const f = Bun.file(candidate);
    if ((await f.exists()) && !candidate.endsWith(sep)) return { file: f, status: 200 };
  }
  return { file: Bun.file(join(root, '404.html')), status: 404 };
}

Bun.serve({
  hostname: '127.0.0.1',
  port,
  async fetch(req) {
    const { file, status } = await resolve(new URL(req.url).pathname);
    return new Response(file, { status, headers: { 'cache-control': 'no-cache' } });
  },
});
console.log(`[web] Zelto preview: http://127.0.0.1:${port}`);
