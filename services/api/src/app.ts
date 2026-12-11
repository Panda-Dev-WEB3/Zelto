import { fetchRequestHandler } from '@trpc/server/adapters/fetch';
import { ingestIzipayWebhook } from '@zelto/filler';
import { sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { type AuthConfig, sessionOf } from './auth';
import { securityHeaders } from './headers';
import { clientIp } from './risk';
import { appRouter } from './router';
import type { StaticSite } from './static';
import type { ApiServices } from './trpc';

export type AppOptions = {
  /** izipay webhook secret; enables POST /webhooks/izipay when set. */
  izipayWebhookSecret?: string;
  /** Chain, bundler and card supplier for the web-app procedures (M8a); without them those answer PRECONDITION_FAILED. */
  services?: ApiServices;
  /** The built site served from this process (production, WEB_ROOT); see static.ts. */
  site?: StaticSite;
  /** Extra origins the browser may connect to (the chain RPC), for the CSP. */
  connect?: string[];
  /** Read the client IP from X-Real-IP (set by nginx). Only behind the proxy: TRUST_PROXY=1. */
  trustProxy?: boolean;
};

/** The HTTP app: tRPC under /trpc, the supplier webhook, /health, /healthz and (with `site`) the website. */
export function createApp(auth: AuthConfig, opts: AppOptions = {}) {
  const app = new Hono();
  const connect = opts.connect ?? [];
  app.use('*', async (c, next) => {
    await next();
    for (const [k, v] of Object.entries(securityHeaders(connect)))
      if (!c.res.headers.has(k)) c.res.headers.set(k, v);
  });
  app.get('/health', (c) => c.json({ ok: true }));
  /** Readiness for the deploy script and monitoring: the database answers and, if wired, the chain. */
  app.get('/healthz', async (c) => {
    c.header('cache-control', 'no-store');
    try {
      await auth.db.execute(sql`select 1`);
    } catch {
      return c.json({ ok: false, db: false }, 503);
    }
    const svc = opts.services;
    if (!svc) return c.json({ ok: true, db: true });
    const head = await Promise.race([
      svc.publicClient.getBlockNumber().then(String, () => null),
      Bun.sleep(3000).then(() => null),
    ]);
    return c.json({ ok: head !== null, db: true, chainHead: head }, head === null ? 503 : 200);
  });
  app.all('/trpc/*', (c) =>
    fetchRequestHandler({
      endpoint: '/trpc',
      req: c.req.raw,
      router: appRouter,
      createContext: async ({ req }) => {
        const session = await sessionOf(auth, req.headers.get('authorization'));
        return {
          auth,
          account: session?.account ?? null,
          passkey: session?.passkey ?? null,
          svc: opts.services,
          ip: clientIp(req.headers, opts.trustProxy ?? false),
        };
      },
      // Account data and card details must never sit in a cache.
      responseMeta: () => ({ headers: new Headers({ 'cache-control': 'no-store' }) }),
      // Unexpected failures reach the operator's log; the client only sees a generic message.
      onError: ({ error, path }) => {
        if (error.code === 'INTERNAL_SERVER_ERROR')
          console.error(`[api] ${path ?? '?'}:`, error.cause ?? error);
      },
    }),
  );
  const secret = opts.izipayWebhookSecret;
  if (secret) {
    app.post('/webhooks/izipay', async (c) => {
      const raw = await c.req.text();
      if (raw.length > 64_000) return c.json({ ok: false }, 413);
      const r = await ingestIzipayWebhook(auth.db, secret, raw, c.req.header('x-izipay-signature') ?? null);
      // Never echo why a webhook was refused beyond the status.
      return r.ok
        ? c.json({ ok: true })
        : c.json({ ok: false }, r.reason === 'invalid signature' ? 401 : 400);
    });
  }
  const site = opts.site;
  if (site) {
    app.on(['GET', 'HEAD'], '*', (c) => site.serve(c.req.path, c.req.method === 'HEAD'));
  }
  return app;
}
