/** Monthly statements (M8b): the months with activity, and one month as CSV or PDF. */
import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { buildStatement, monthRange, statementCsv, statementPdf } from './statements';
import { authedSvc, t } from './trpc';
import { activityOf, numberOf } from './webapp';

const month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'month must be YYYY-MM');

export const statementsRouter = t.router({
  /** UTC months (YYYY-MM) with any activity, newest first. */
  list: authedSvc.query(async ({ ctx }) => {
    const items = await activityOf(ctx.auth.db, ctx.account);
    return [...new Set(items.map((i) => i.at.slice(0, 7)))].sort().reverse();
  }),

  get: authedSvc
    .input(z.object({ month, format: z.enum(['csv', 'pdf']) }))
    .mutation(async ({ ctx, input }) => {
      const range = monthRange(input.month);
      if (range.from.getTime() > Date.now())
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'that month has not started' });
      const items = await activityOf(ctx.auth.db, ctx.account, range);
      const s = buildStatement(items as never, input.month);
      const meta = {
        month: input.month,
        address: ctx.account,
        number: await numberOf(ctx.svc, ctx.account),
        testnet: ctx.svc.testnet,
        generatedAt: ctx.auth.now?.() ?? new Date(),
      };
      const filename = `Zelto-Statement-${input.month}.${input.format}`;
      if (input.format === 'csv')
        return {
          filename,
          mime: 'text/csv;charset=utf-8',
          base64: Buffer.from(statementCsv(s, meta), 'utf8').toString('base64'),
        };
      return {
        filename,
        mime: 'application/pdf',
        base64: Buffer.from(await statementPdf(s, meta)).toString('base64'),
      };
    }),
});
