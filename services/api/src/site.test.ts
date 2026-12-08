import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { testDb } from '@zelto/db/testing';
import { createApp } from './app';
import { inlineScripts } from './headers';
import { createStaticSite } from './static';

const RPC = 'https://rpc.testnet.chain.robinhood.com';
let root: string;
let db: Awaited<ReturnType<typeof testDb>>;
let app: ReturnType<typeof createApp>;
const INLINE = 'console.log("hi")';
const get = (path: string, init?: RequestInit) => app.fetch(new Request(`https://zelto.test${path}`, init));

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'zelto-site-'));
  await mkdir(join(root, 'about'), { recursive: true });
  await mkdir(join(root, 'modules'), { recursive: true });
  await mkdir(join(root, 'assets'), { recursive: true });
  await mkdir(join(root, 'dashboard'), { recursive: true });
  await writeFile(
    join(root, 'index.html'),
    `<html><script>${INLINE}</script><script type="framer/appear">{"a":1}</script><script src="/x.js"></script></html>`,
  );
  await writeFile(join(root, 'about', 'index.html'), '<html>about</html>');
  await writeFile(join(root, '404.html'), '<html>not here</html>');
  await writeFile(join(root, 'modules', 'main.Cp4Km93z.mjs'), 'export{}');
  await writeFile(join(root, 'assets', 'logo.webp'), 'img');
  await writeFile(join(root, 'dashboard', 'app-abcd1234.js'), '1');
  await writeFile(join(tmpdir(), 'zelto-secret.txt'), 'secret');
  db = await testDb();
  app = createApp(
    {
      db: db.db,
      verify: async () => false,
      jwtSecret: new TextEncoder().encode('test-secret-test-secret-test-secret!'),
      domain: 'zelto.test',
      uri: 'https://zelto.test',
      chainId: 46630,
    },
    { site: await createStaticSite(root, [RPC]), connect: [RPC] },
  );
});
afterAll(async () => {
  await db.close();
  await rm(root, { recursive: true, force: true });
});

describe('the API serves the site (M8c)', () => {
  test('pages: clean URLs, the 404 page, HTML revalidated', async () => {
    const home = await get('/');
    expect(home.status).toBe(200);
    expect(await home.text()).toContain(INLINE);
    expect(home.headers.get('cache-control')).toBe('no-cache');
    const about = await get('/about');
    expect(await about.text()).toBe('<html>about</html>');
    const missing = await get('/nope');
    expect(missing.status).toBe(404);
    expect(await missing.text()).toBe('<html>not here</html>');
  });

  test('nothing outside the root, however the path is spelled', async () => {
    for (const p of [
      '/../zelto-secret.txt',
      '/%2e%2e/zelto-secret.txt',
      '/..%2fzelto-secret.txt',
      '/%00',
      '/%E0%A4%A',
    ]) {
      const r = await get(p);
      expect(r.status).toBe(404);
      expect(await r.text()).not.toContain('secret');
    }
  });

  test('CSP: only the exact inline scripts of that page, connections to self and the chain RPC', async () => {
    const home = (await get('/')).headers.get('content-security-policy') ?? '';
    const hash = createHash('sha256').update(INLINE).digest('base64');
    expect(home).toContain(`script-src 'self' 'sha256-${hash}'`);
    expect(home.match(/sha256-/g)?.length).toBe(1); // the data block and the external script are not hashed
    expect(home).toContain(`connect-src 'self' ${RPC}`);
    expect(home).toContain("frame-ancestors 'none'");
    const about = (await get('/about')).headers.get('content-security-policy') ?? '';
    expect(about).toContain("script-src 'self';");
    expect(
      inlineScripts('<script type="module">a</script><script type="application/json">b</script>'),
    ).toEqual(['a']);
    // Browsers hash the script after the parser turns CRLF and CR into LF: a file saved with CRLF must still match.
    expect(inlineScripts('<script>a\r\nb\rc</script>')).toEqual(['a\nb\nc']);
  });

  test('security headers on API responses too; the API is never cached', async () => {
    const r = await get('/trpc/account.get');
    expect(r.headers.get('cache-control')).toBe('no-store');
    expect(r.headers.get('strict-transport-security')).toContain('max-age=31536000');
    expect(r.headers.get('content-security-policy')).toContain("default-src 'self'");
    expect(r.headers.get('x-content-type-options')).toBe('nosniff');
  });

  test('cache lifetimes: hashed files a year, assets a month', async () => {
    expect((await get('/modules/main.Cp4Km93z.mjs')).headers.get('cache-control')).toContain('immutable');
    expect((await get('/dashboard/app-abcd1234.js')).headers.get('cache-control')).toContain('immutable');
    expect((await get('/assets/logo.webp')).headers.get('cache-control')).toBe('public, max-age=2592000');
    const head = await get('/about', { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');
  });

  test('/healthz answers the database', async () => {
    const r = await get('/healthz');
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ ok: true, db: true });
  });
});
