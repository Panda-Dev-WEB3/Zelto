import { fetchRequestHandler } from '@trpc/server/adapters/fetch';
import { ingestIzipayWebhook } from '@zelto/filler';
import { Hono } from 'hono';
import { type AuthConfig, sessionAccount } from './auth';
import { appRouter } from './router';

export type AppOptions = {
  /** izipay webhook secret; enables POST /webhooks/izipay when set. */
  izipayWebhookSecret?: string;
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
      createContext: async ({ req }) => ({
        auth,
        account: await sessionAccount(auth, req.headers.get('authorization')),
      }),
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
