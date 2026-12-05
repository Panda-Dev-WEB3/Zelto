/**
 * Pay a Zelto user (M8b): send USDC to another account by its 8-digit Zelto number. No fee. The browser resolves
 * the number on chain itself and refuses to sign a transfer to any other account.
 */
import { TRPCError } from '@trpc/server';
import { isValidNumber, normalizeNumber } from '@zelto/client';
import { encodeFunctionData, erc20Abi, getAddress, isAddressEqual, parseAbi, parseUnits } from 'viem';
import { z } from 'zod';
import { type ApiServices, authedSvc, t } from './trpc';
import { accountOf, bad, buildOp, usd, usdcBalance } from './webapp';

const registryAbi = parseAbi(['function resolve(uint32 number) view returns (address account)']);
const number = z.string().max(16).transform(normalizeNumber);

async function resolve(svc: ApiServices, n: string) {
  const registry = svc.deployment.numberRegistry;
  if (!registry)
    throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'Zelto numbers are not available here' });
  if (!isValidNumber(n)) bad('that is not a valid Zelto number: check the digits');
  const account = await svc.publicClient
    .readContract({ address: registry, abi: registryAbi, functionName: 'resolve', args: [Number(n)] })
    .catch(() => null);
  if (!account) throw new TRPCError({ code: 'NOT_FOUND', message: 'no Zelto account has this number' });
  return getAddress(account);
}

export const payRouter = t.router({
  /** The account behind a number (never the caller's own). */
  lookup: authedSvc.input(z.object({ number })).query(async ({ ctx, input }) => {
    const account = await resolve(ctx.svc, input.number);
    if (isAddressEqual(account, ctx.account)) bad('this is your own Zelto number');
    return { number: input.number, account };
  }),

  /** One USDC transfer to the account behind the number. Freeze does not apply: it is about card reloads. */
  build: authedSvc.input(z.object({ number, amount: usd })).mutation(async ({ ctx, input }) => {
    const to = await resolve(ctx.svc, input.number);
    if (isAddressEqual(to, ctx.account)) bad('you cannot pay yourself');
    const amount = parseUnits(input.amount, 6);
    if (amount <= 0n) bad('enter an amount above $0');
    await accountOf(ctx.auth.db, ctx.account);
    if ((await usdcBalance(ctx.svc, ctx.account)) < amount) bad('not enough USDC for this payment');
    return buildOp(
      ctx,
      'pay',
      [
        {
          to: ctx.svc.deployment.usdc,
          data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [to, amount] }),
        },
      ],
      { number: input.number, to, amount: amount.toString() },
    );
  }),
});
