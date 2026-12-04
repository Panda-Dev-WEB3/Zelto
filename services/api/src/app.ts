import { fetchRequestHandler } from '@trpc/server/adapters/fetch';
import { Hono } from 'hono';
import { type AuthConfig, sessionAccount } from './auth';
import { appRouter } from './router';

/** The HTTP app: tRPC under /trpc, plus /health. */
export function createApp(auth: AuthConfig) {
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
  return app;
}
