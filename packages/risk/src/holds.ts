/** Risk events (the audit trail of every decision) and reload holds (set automatically, cleared by an operator). */
import { accounts, type DbOrTx, type RISK_ACTIONS, type RISK_KINDS, riskEvents, riskHolds } from '@zelto/db';
import { and, asc, eq, isNull, sql } from 'drizzle-orm';

export type RiskKind = (typeof RISK_KINDS)[number];
export type RiskAction = (typeof RISK_ACTIONS)[number];

export async function logEvent(
  db: DbOrTx,
  e: { accountId?: string | null; kind: RiskKind; action: RiskAction; detail?: Record<string, unknown> },
): Promise<bigint> {
  const [row] = await db
    .insert(riskEvents)
    .values({ accountId: e.accountId ?? null, kind: e.kind, action: e.action, detail: e.detail ?? {} })
    .returning({ id: riskEvents.id });
  if (!row) throw new Error('risk event insert returned nothing');
  return row.id;
}

/** Puts a reload hold on the account (re-opens a cleared one). False if it was already on hold (unchanged). */
export async function setHold(
  db: DbOrTx,
  h: { accountId: string; reason: string; eventId: bigint },
): Promise<boolean> {
  const rows = await db
    .insert(riskHolds)
    .values({ accountId: h.accountId, reason: h.reason, eventId: h.eventId })
    .onConflictDoUpdate({
      target: riskHolds.accountId,
      set: {
        reason: h.reason,
        eventId: h.eventId,
        createdAt: new Date(),
        clearedAt: null,
        clearedNote: null,
      },
      setWhere: sql`${riskHolds.clearedAt} is not null`,
    })
    .returning({ accountId: riskHolds.accountId });
  return rows.length > 0;
}

/** Lifts an open hold. False if the account had none. */
export async function clearHold(
  db: DbOrTx,
  c: { accountId: string; note: string; at?: Date },
): Promise<boolean> {
  const rows = await db
    .update(riskHolds)
    .set({ clearedAt: c.at ?? new Date(), clearedNote: c.note })
    .where(and(eq(riskHolds.accountId, c.accountId), isNull(riskHolds.clearedAt)))
    .returning({ accountId: riskHolds.accountId });
  return rows.length > 0;
}

export async function isHeld(db: DbOrTx, accountId: string): Promise<boolean> {
  const [h] = await db
    .select({ id: riskHolds.accountId })
    .from(riskHolds)
    .where(and(eq(riskHolds.accountId, accountId), isNull(riskHolds.clearedAt)));
  return !!h;
}

export async function openHolds(db: DbOrTx) {
  return db
    .select({
      address: accounts.address,
      accountId: riskHolds.accountId,
      reason: riskHolds.reason,
      since: riskHolds.createdAt,
      eventId: riskHolds.eventId,
    })
    .from(riskHolds)
    .innerJoin(accounts, eq(accounts.id, riskHolds.accountId))
    .where(isNull(riskHolds.clearedAt))
    .orderBy(asc(riskHolds.createdAt));
}
