/**
 * Passkeys (M8b): list them, add a second passkey (installed on the validator copy as a non-root validator with
 * `execute` access, equal in power to the primary), remove it. The primary passkey cannot be removed here.
 */
import { TRPCError } from '@trpc/server';
import {
  installValidatorCall,
  kernelAdminAbi,
  type StoredPasskey,
  toZeltoPasskeyValidator,
  validatorId,
  verifyOnlyWebAuthnKey,
} from '@zelto/account';
import { passkeys } from '@zelto/db';
import { and, asc, eq } from 'drizzle-orm';
import { encodeFunctionData, type Hex } from 'viem';
import { z } from 'zod';
import { authedSvc, t } from './trpc';
import { accountOf, b64, bad, buildOp, coord, onchainKey } from './webapp';

export const passkeysRouter = t.router({
  list: authedSvc.query(async ({ ctx }) => {
    const acct = await accountOf(ctx.auth.db, ctx.account);
    const rows = await ctx.auth.db
      .select()
      .from(passkeys)
      .where(and(eq(passkeys.accountId, acct.id), eq(passkeys.pending, false)))
      .orderBy(asc(passkeys.createdAt));
    const v2 = ctx.svc.deployment.webAuthnValidator2;
    return {
      passkeys: rows.map((r) => ({
        credentialId: r.credentialId,
        slot: r.slot,
        createdAt: r.createdAt.toISOString(),
        lastUsedAt: r.lastUsedAt?.toISOString() ?? null,
        current: r.credentialId === ctx.passkey,
      })),
      canAdd: !!v2 && !rows.some((r) => r.slot === 'second'),
      available: !!v2,
    };
  }),

  /** Stores the new passkey as pending and returns the op that installs it (signed by the current passkey). */
  addBuild: authedSvc
    .input(z.object({ credentialId: b64, pubX: coord, pubY: coord }))
    .mutation(async ({ ctx, input }) => {
      const v2 = ctx.svc.deployment.webAuthnValidator2;
      if (!v2)
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: 'a second passkey is not available here',
        });
      const db = ctx.auth.db;
      const acct = await accountOf(db, ctx.account);
      const rows = await db.select().from(passkeys).where(eq(passkeys.accountId, acct.id));
      if (rows.some((r) => r.slot === 'second' && !r.pending))
        bad('you already have two passkeys: remove one first');
      const [x] = await onchainKey(ctx.svc, v2, ctx.account);
      if (x !== 0n) bad('a second passkey is already installed on chain: remove it first');
      const [taken] = await db.select().from(passkeys).where(eq(passkeys.credentialId, input.credentialId));
      if (taken && taken.accountId !== acct.id)
        throw new TRPCError({ code: 'CONFLICT', message: 'passkey already registered' });
      if (taken && taken.slot === 'primary') bad('this passkey is already on the account');
      // An earlier attempt that was never confirmed is replaced.
      await db.delete(passkeys).where(and(eq(passkeys.accountId, acct.id), eq(passkeys.pending, true)));
      const key: StoredPasskey = {
        credentialId: input.credentialId,
        pubX: input.pubX as Hex,
        pubY: input.pubY as Hex,
        rpId: ctx.svc.webauthn.rpId,
      };
      await db.insert(passkeys).values({ ...key, accountId: acct.id, slot: 'second', pending: true });
      const validator = await toZeltoPasskeyValidator(
        ctx.svc.publicClient,
        verifyOnlyWebAuthnKey(key, true),
        v2,
      );
      return buildOp(
        ctx,
        'passkeyAdd',
        [installValidatorCall(ctx.account, v2, await validator.getEnableData())],
        {
          credentialId: key.credentialId,
          pubX: key.pubX,
          pubY: key.pubY,
        },
      );
    }),

  /** Removes the second passkey (signed by either passkey). */
  removeBuild: authedSvc.mutation(async ({ ctx }) => {
    const v2 = ctx.svc.deployment.webAuthnValidator2;
    if (!v2)
      throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'a second passkey is not available here' });
    const [x] = await onchainKey(ctx.svc, v2, ctx.account);
    if (x === 0n) bad('there is no second passkey to remove');
    return buildOp(
      ctx,
      'passkeyRemove',
      [
        {
          to: ctx.account,
          data: encodeFunctionData({
            abi: kernelAdminAbi,
            functionName: 'uninstallValidation',
            args: [validatorId(v2) as Hex, '0x', '0x'],
          }),
        },
      ],
      {},
    );
  }),
});
