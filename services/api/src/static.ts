/**
 * Serves the built site (apps/web/site) from the API process in production: clean URLs (/about ->
 * /about/index.html), the site's 404 page, nothing outside the root. Each HTML page gets its own CSP (its inline
 * script hashes), computed once at start. Cache: content-hashed files for a year, other assets for a month, HTML
 * revalidated every time.
 */
import { join, normalize, relative, sep } from 'node:path';
import { csp } from './headers';

const YEAR = 'public, max-age=31536000, immutable';
/** Hashed names: Framer modules (name.HASH8.mjs), dashboard chunks (name-HASH8.js/css), and the self-hosted fonts. */
const HASHED = /(\.[A-Za-z0-9_-]{8}\.mjs|-[A-Za-z0-9]{8}\.(js|css))$|^\/fonts\//;

export type StaticSite = {
  /** The response for a GET/HEAD path, or the site's 404 page. */
  serve(pathname: string, head?: boolean): Promise<Response>;
  pageCsp(file: string): string | undefined;
};

export async function createStaticSite(root: string, connect: string[]): Promise<StaticSite> {
  const base = normalize(root);
  const csps = new Map<string, string>();
  for (const f of new Bun.Glob('**/*.html').scanSync({ cwd: base })) {
    const file = join(base, f);
    csps.set(file, csp(connect, await Bun.file(file).text()));
  }
  const notFound = join(base, '404.html');

  async function resolve(pathname: string): Promise<{ file: string; status: number }> {
    let decoded: string;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      return { file: notFound, status: 404 };
    }
    if (decoded.includes('\0')) return { file: notFound, status: 404 };
    const requested = normalize(join(base, decoded));
    if (requested !== base && !requested.startsWith(base + sep)) return { file: notFound, status: 404 };
    for (const candidate of [requested, join(requested, 'index.html'), `${requested}.html`]) {
      if (candidate.endsWith(sep)) continue;
      const f = Bun.file(candidate);
      if ((await f.exists()) && (await f.stat()).isFile()) return { file: candidate, status: 200 };
    }
    return { file: notFound, status: 404 };
  }

  function cacheFor(file: string, status: number): string {
    if (status !== 200 || file.endsWith('.html')) return 'no-cache';
    const rel = `/${relative(base, file).split(sep).join('/')}`;
    if (HASHED.test(rel)) return YEAR;
    if (rel.startsWith('/assets/')) return 'public, max-age=2592000';
    return 'public, max-age=3600';
  }

  return {
    pageCsp: (file) => csps.get(file),
    async serve(pathname, head = false) {
      const { file, status } = await resolve(pathname);
      const headers: Record<string, string> = { 'cache-control': cacheFor(file, status) };
      const page = csps.get(file);
      if (page) headers['content-security-policy'] = page;
      const body = Bun.file(file);
      if (head) {
        headers['content-type'] = body.type;
        return new Response(null, { status, headers });
      }
      return new Response(body, { status, headers });
    },
  };
}
