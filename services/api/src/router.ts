import { initTRPC, TRPCError } from '@trpc/server';
import { accounts } from '@zelto/db';
import { eq } from 'drizzle-orm';
import { type Address, isAddress, isHex } from 'viem';
import { z } from 'zod';
import { type AuthConfig, AuthError, createChallenge, verifySignIn } from './auth';

export type Context = { auth: AuthConfig; account: Address | null };

const t = initTRPC.context<Context>().create();

const authed = t.procedure.use(({ ctx, next }) => {
  if (!ctx.account) throw new TRPCError({ code: 'UNAUTHORIZED' });
  return next({ ctx: { ...ctx, account: ctx.account } });
});

const address = z.string().refine((v) => isAddress(v), 'not an address');
const hex = z.string().refine((v) => isHex(v), 'not hex');

const unauthorized = (e: unknown): never => {
  if (e instanceof AuthError) throw new TRPCError({ code: 'UNAUTHORIZED', message: e.message });
  throw e;
};

export const appRouter = t.router({
  auth: t.router({
    challenge: t.procedure
      .input(z.object({ address }))
      .mutation(({ ctx, input }) => createChallenge(ctx.auth, input.address as Address)),
    verify: t.procedure
      .input(z.object({ message: z.string().max(4_000), signature: hex }))
      .mutation(({ ctx, input }) =>
        verifySignIn(ctx.auth, { message: input.message, signature: input.signature as `0x${string}` })
          .then((s) => ({ token: s.token, address: s.address, expiresAt: s.expiresAt.toISOString() }))
          .catch(unauthorized),
      ),
  }),
  account: t.router({
    get: authed.query(async ({ ctx }) => {
      const [a] = await ctx.auth.db.select().from(accounts).where(eq(accounts.address, ctx.account));
      if (!a) throw new TRPCError({ code: 'NOT_FOUND' });
      return { address: a.address, number: a.number, tier: a.tier, frozen: a.frozen };
    }),
  }),
});

export type AppRouter = typeof appRouter;
