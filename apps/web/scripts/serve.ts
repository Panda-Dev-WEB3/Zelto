/**
 * Local preview of apps/web/site with clean URLs (/about -> /about/index.html) and the site's 404 page.
 * Listens on 127.0.0.1 only. PORT selects the port (default 4178). /trpc/* is proxied to API_URL (default
 * http://127.0.0.1:8787) so the dashboard talks to the API on its own origin.
 * Open it as http://localhost:PORT: passkeys need a domain (localhost counts), not an IP address.
 */
import { join, normalize, sep } from 'node:path';

const root = join(import.meta.dir, '..', 'site');
async function proxy(api: URL, req: Request, url: URL): Promise<Response> {
  const target = new URL(url.pathname + url.search, api);
  const headers = new Headers();
  // x-real-ip: what nginx sets in production; forwarded here so local runs can test the region check (the API reads
  // it only with TRUST_PROXY / trustProxy). This preview server is local-only (127.0.0.1).
  for (const h of ['authorization', 'content-type', 'accept', 'x-real-ip']) {
    const v = req.headers.get(h);
    if (v) headers.set(h, v);
  }
  try {
    const r = await fetch(target, {
      method: req.method,
      headers,
      body: req.method === 'GET' || req.method === 'HEAD' ? undefined : await req.arrayBuffer(),
      redirect: 'manual',
    });
    const out = new Headers(r.headers);
    // fetch already decoded the body: its original encoding and length no longer apply.
    out.delete('content-encoding');
    out.delete('content-length');
    return new Response(r.body, { status: r.status, headers: out });
  } catch {
    return Response.json({ error: { message: 'API unavailable' } }, { status: 502 });
  }
}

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

/** Serves the site with the /trpc proxy; also used in-process by scripts/m8a-e2e.ts. */
export function startWebServer(opts: { port: number; apiUrl: string }) {
  const api = new URL(opts.apiUrl);
  return Bun.serve({
    hostname: '127.0.0.1',
    port: opts.port,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname.startsWith('/trpc/')) return proxy(api, req, url);
      const { file, status } = await resolve(url.pathname);
      return new Response(file, { status, headers: { 'cache-control': 'no-cache' } });
    },
  });
}

if (import.meta.main) {
  const port = Number(process.env.PORT ?? 4178);
  const apiUrl = process.env.API_URL ?? 'http://127.0.0.1:8787';
  startWebServer({ port, apiUrl });
  console.log(`[web] Zelto preview: http://localhost:${port} (API ${apiUrl})`);
}
