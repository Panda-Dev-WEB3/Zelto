import { initTRPC, TRPCError } from '@trpc/server';
import { accounts, cashbackClaims, cashbackEpochs, cashbackLeaves, cashbackRuns } from '@zelto/db';
import { and, desc, eq } from 'drizzle-orm';
import { type Address, isAddress, isHex, parseUnits } from 'viem';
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

const epochIn = z.union([z.number().int().positive(), z.string().regex(/^[1-9]\d{0,18}$/)]).transform(BigInt);
const CLAIM_PERIOD_MS = 180 * 86_400_000;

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
  cashback: t.router({
    /**
     * Published weekly epochs, newest first, with this account's share. `status` is the on-chain state once the
     * indexer has seen the post (`posted` | `vetoed` | `expired`), else `submitted`. Amounts are USDC decimals.
     */
    epochs: authed.query(async ({ ctx }) => {
      const db = ctx.auth.db;
      const rows = await db
        .select({ run: cashbackRuns, leaf: cashbackLeaves, chain: cashbackEpochs, claim: cashbackClaims })
        .from(cashbackRuns)
        .leftJoin(
          cashbackLeaves,
          and(eq(cashbackLeaves.epoch, cashbackRuns.epoch), eq(cashbackLeaves.address, ctx.account)),
        )
        .leftJoin(cashbackEpochs, eq(cashbackEpochs.epoch, cashbackRuns.epoch))
        .leftJoin(
          cashbackClaims,
          and(eq(cashbackClaims.epoch, cashbackRuns.epoch), eq(cashbackClaims.account, ctx.account)),
        )
        .where(eq(cashbackRuns.status, 'posted'))
        .orderBy(desc(cashbackRuns.epoch))
        .limit(52);
      return rows.map(({ run, leaf, chain, claim }) => ({
        epoch: run.epoch.toString(),
        weekStart: run.weekStart.toISOString(),
        weekEnd: run.weekEnd.toISOString(),
        total: run.total,
        scalePpm: run.scalePpm,
        status: chain?.status ?? ('submitted' as const),
        claimableAt: chain?.claimableAt.toISOString() ?? null,
        expiresAt: chain ? new Date(chain.claimableAt.getTime() + CLAIM_PERIOD_MS).toISOString() : null,
        mine: leaf
          ? { amount: leaf.amount, spend: leaf.spend, tier: leaf.tier, rateBps: leaf.rateBps }
          : null,
        claimed: claim ? { amount: claim.amount, tx: claim.tx, at: claim.at.toISOString() } : null,
      }));
    }),
    /** This account's leaf and Merkle proof for one posted epoch (amount in USDC base units, for `claim`). */
    proof: authed.input(z.object({ epoch: epochIn })).query(async ({ ctx, input }) => {
      const [row] = await ctx.auth.db
        .select({ leaf: cashbackLeaves })
        .from(cashbackLeaves)
        .innerJoin(cashbackRuns, eq(cashbackRuns.epoch, cashbackLeaves.epoch))
        .where(
          and(
            eq(cashbackLeaves.epoch, input.epoch),
            eq(cashbackLeaves.address, ctx.account),
            eq(cashbackRuns.status, 'posted'),
          ),
        );
      if (!row) throw new TRPCError({ code: 'NOT_FOUND' });
      return {
        epoch: input.epoch.toString(),
        account: row.leaf.address,
        amount: parseUnits(row.leaf.amount, 6).toString(),
        proof: row.leaf.proof as `0x${string}`[],
      };
    }),
  }),
});

export type AppRouter = typeof appRouter;
