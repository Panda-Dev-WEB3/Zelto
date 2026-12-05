import { fetchRequestHandler } from '@trpc/server/adapters/fetch';
import { ingestIzipayWebhook } from '@zelto/filler';
import { Hono } from 'hono';
import { type AuthConfig, sessionOf } from './auth';
import { appRouter } from './router';
import type { ApiServices } from './trpc';

export type AppOptions = {
  /** izipay webhook secret; enables POST /webhooks/izipay when set. */
  izipayWebhookSecret?: string;
  /** Chain, bundler and card supplier for the web-app procedures (M8a); without them those answer PRECONDITION_FAILED. */
  services?: ApiServices;
};

/** The HTTP app: tRPC under /trpc, the supplier webhook, and /health. */
export function createApp(auth: AuthConfig, opts: AppOptions = {}) {
  const app = new Hono();
  app.get('/health', (c) => c.json({ ok: true }));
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
  return app;
}
