/**
 * Auto-reload settings (M8b): read the rules, turn auto-reload on (or change the rules) and off.
 *
 * Turning on is one passkey-signed op: (remove the old permission if it is still installed) + install the
 * AutoReloadPolicy permission for a session key derived from the keeper secret + `execute` access + the escrow
 * allowance. The browser checks the policy, the card and every rule against the screen; the policy on chain is
 * what limits the session key, whoever holds it.
 */
import { TRPCError } from '@trpc/server';
import { installAutoReloadCalls, kernelAdminAbi, permissionVId, revokeAutoReloadCalls } from '@zelto/account';
import { IZIPAY_MAX_TOPUP_CENTS } from '@zelto/cards';
import { autoreloadPolicies, autoreloadRuns } from '@zelto/db';
import { deriveSessionKey, permissionIdFor } from '@zelto/keeper';
import { desc, eq } from 'drizzle-orm';
import { type Address, formatUnits, type Hex, parseAbi, parseUnits, zeroAddress } from 'viem';
import { z } from 'zod';
import { assertAllowed } from './risk';
import { type ApiServices, authedSvc, t } from './trpc';
import { accountOf, bad, buildOp, cardOf, chainTime, usd } from './webapp';

const DAY_S = 86_400;
export const MAX_DAYS = 90;
/** Highest target balance: izipay's single top-up maximum, the only card limit it documents. */
export const MAX_TARGET = IZIPAY_MAX_TOPUP_CENTS * 10_000n; // cents -> USDC base units
export const DEFAULT_RULES = {
  floor: '50',
  target: '150',
  maxPerReload: '150',
  dailyCap: '300',
  days: MAX_DAYS,
};

const escrowConfigAbi = parseAbi([
  'struct Config { uint128 minReload; uint128 perReload; uint128 perAccountDay; uint128 globalDay; uint64 timeout; uint16 feeBps; uint16 costBps; uint128 costFlat; }',
  'function config() view returns (Config)',
  'function quote(uint256 amount) view returns (uint256 cost, uint256 fee, uint256 total)',
]);

/**
 * The escrow limits the rules must respect. The policy counts what leaves the account (amount + cost + fee) against
 * maxPerReload and dailyCap, so the smallest useful maxPerReload is the total of a minimum reload: `minPerReload`.
 */
async function limits(svc: ApiServices) {
  const cfg = await svc.publicClient.readContract({
    address: svc.deployment.reloadEscrow,
    abi: escrowConfigAbi,
    functionName: 'config',
  });
  const [, , minPerReload] = await svc.publicClient.readContract({
    address: svc.deployment.reloadEscrow,
    abi: escrowConfigAbi,
    functionName: 'quote',
    args: [cfg.minReload],
  });
  return {
    minReload: cfg.minReload,
    minPerReload,
    perReload: cfg.perReload,
    perAccountDay: cfg.perAccountDay,
  };
}

/** True if the permission is installed on the account (Kernel stores a non-zero hook for installed validations). */
async function installed(svc: ApiServices, account: Address, permissionId: Hex): Promise<boolean> {
  const code = await svc.publicClient.getCode({ address: account });
  if (!code || code === '0x') return false;
  const cfg = await svc.publicClient.readContract({
    address: account,
    abi: kernelAdminAbi,
    functionName: 'validationConfig',
    args: [permissionVId(permissionId) as Hex],
  });
  return cfg.hook !== zeroAddress;
}

const usdStr = (v: bigint) => formatUnits(v, 6);
/** USDC base units -> "7.00", rounded up to the next cent (a minimum shown to the user must be enough). */
const usdCentsUp = (v: bigint) => {
  const cents = (v + 9_999n) / 10_000n;
  return `${cents / 100n}.${(cents % 100n).toString().padStart(2, '0')}`;
};

export const autoreloadRouter = t.router({
  /** Current rules (if any), the last keeper decisions, and the limits the form must respect. */
  get: authedSvc.query(async ({ ctx }) => {
    const db = ctx.auth.db;
    const acct = await accountOf(db, ctx.account);
    const [p] = await db.select().from(autoreloadPolicies).where(eq(autoreloadPolicies.accountId, acct.id));
    const runs = await db
      .select()
      .from(autoreloadRuns)
      .where(eq(autoreloadRuns.accountId, acct.id))
      .orderBy(desc(autoreloadRuns.at))
      .limit(5);
    const l = await limits(ctx.svc);
    const at = await chainTime(ctx.svc);
    const available = !!(
      ctx.svc.deployment.autoReloadPolicy &&
      ctx.svc.deployment.sessionKeySigner &&
      ctx.svc.keeperSecret
    );
    return {
      available,
      on: !!p?.active && p.expiresAt > at,
      expired: !!p?.active && p.expiresAt <= at,
      rules: p
        ? {
            floor: p.floor,
            target: p.target,
            maxPerReload: p.maxPerReload,
            dailyCap: p.dailyCap,
            expiresAt: p.expiresAt.toISOString(),
          }
        : null,
      runs: runs.map((r) => ({ at: r.at.toISOString(), decision: r.decision, amount: r.amountUsd })),
      defaults: DEFAULT_RULES,
      limits: {
        minReload: usdStr(l.minReload),
        minPerReload: usdCentsUp(l.minPerReload),
        perReload: usdStr(l.perReload),
        perAccountDay: usdStr(l.perAccountDay),
        maxTarget: usdStr(MAX_TARGET),
        maxDays: MAX_DAYS,
      },
    };
  }),

  /** Turn auto-reload on with these rules (replacing any installed permission in the same op). */
  build: authedSvc
    .input(
      z.object({
        floor: usd,
        target: usd,
        maxPerReload: usd,
        dailyCap: usd,
        days: z.number().int().min(1).max(MAX_DAYS),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const { autoReloadPolicy, sessionKeySigner, reloadEscrow, usdc } = ctx.svc.deployment;
      const secret = ctx.svc.keeperSecret;
      if (!autoReloadPolicy || !sessionKeySigner || !secret)
        throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'auto-reload is not available here' });
      const db = ctx.auth.db;
      const acct = await accountOf(db, ctx.account);
      if (acct.frozen)
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'the card is frozen: unfreeze it to turn on auto-reload',
        });
      await assertAllowed(ctx, acct, 'autoreload.build');
      const card = await cardOf(db, acct.id);
      if (card?.status !== 'issued') bad('the card is not issued yet');

      const floor = parseUnits(input.floor, 6);
      const target = parseUnits(input.target, 6);
      const maxPerReload = parseUnits(input.maxPerReload, 6);
      const dailyCap = parseUnits(input.dailyCap, 6);
      const l = await limits(ctx.svc);
      if (floor <= 0n) bad('the floor must be above $0');
      if (target <= floor) bad('the target must be above the floor');
      if (target > MAX_TARGET) bad(`the target can be at most $${usdStr(MAX_TARGET)}`);
      if (maxPerReload < l.minPerReload)
        bad(`each reload must allow at least $${usdCentsUp(l.minPerReload)}, fees included`);
      if (maxPerReload > l.perReload) bad(`each reload can be at most $${usdStr(l.perReload)}`);
      if (dailyCap < maxPerReload) bad('the daily cap must be at least the per-reload maximum');
      if (dailyCap > l.perAccountDay) bad(`the daily cap can be at most $${usdStr(l.perAccountDay)}`);

      const [prev] = await db
        .select()
        .from(autoreloadPolicies)
        .where(eq(autoreloadPolicies.accountId, acct.id));
      const keyNonce = (prev?.keyNonce ?? 0) + 1;
      const permissionId = permissionIdFor(ctx.account, keyNonce);
      const replaces =
        prev && (await installed(ctx.svc, ctx.account, prev.permissionId as Hex))
          ? (prev.permissionId as Hex)
          : null;
      const sessionKey = deriveSessionKey(secret, ctx.account, keyNonce).address;
      const expiry = Math.floor((await chainTime(ctx.svc)).getTime() / 1000) + input.days * DAY_S;
      const code = await ctx.svc.publicClient.getCode({ address: ctx.account });
      const cardRef = (card as { cardRef: Hex }).cardRef;
      const calls = [
        ...(replaces ? revokeAutoReloadCalls(ctx.account, replaces) : []),
        ...(await installAutoReloadCalls(ctx.svc.publicClient, {
          account: ctx.account,
          deployed: !!code && code !== '0x',
          permissionId,
          policy: autoReloadPolicy,
          signer: sessionKeySigner,
          sessionKey,
          usdc,
          rules: { escrow: reloadEscrow, cardRef, floor, target, maxPerReload, dailyCap, expiry },
        })),
      ];
      return buildOp(ctx, 'autoreload', calls, {
        permissionId,
        replaces,
        rules: {
          floor: floor.toString(),
          target: target.toString(),
          maxPerReload: maxPerReload.toString(),
          dailyCap: dailyCap.toString(),
          expiry,
        },
        keyNonce,
        sessionKey,
        cardId: (card as { id: string }).id,
      });
    }),

  /** Turn auto-reload off: remove the permission (allowed while frozen). */
  revokeBuild: authedSvc.mutation(async ({ ctx }) => {
    const db = ctx.auth.db;
    const acct = await accountOf(db, ctx.account);
    const [p] = await db.select().from(autoreloadPolicies).where(eq(autoreloadPolicies.accountId, acct.id));
    if (!p || !(await installed(ctx.svc, ctx.account, p.permissionId as Hex))) bad('auto-reload is not on');
    const permissionId = (p as { permissionId: Hex }).permissionId;
    return buildOp(ctx, 'revoke', revokeAutoReloadCalls(ctx.account, permissionId), { permissionId });
  }),
});
