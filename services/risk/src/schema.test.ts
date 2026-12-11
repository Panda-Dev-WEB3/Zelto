import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { accounts, deposits, PROJECTION_TABLES, riskEvents, riskHolds, screenList } from '@zelto/db';
import { testDb } from '@zelto/db/testing';
import { sql } from 'drizzle-orm';
import { getAddress } from 'viem';

let db: Awaited<ReturnType<typeof testDb>>;
beforeAll(async () => {
  db = await testDb();
});
afterAll(async () => {
  await db.close();
});
beforeEach(async () => {
  await db.reset();
});

const LISTED = `0x${'ab'.repeat(20)}`;

test('M9a tables exist; deposits is a projection; reset empties them all', async () => {
  const [a] = await db.db
    .insert(accounts)
    .values({ address: getAddress(`0x${'a1'.repeat(20)}`), lastCountry: 'US', lastSeenAt: new Date() })
    .returning();
  const accountId = a?.id as string;
  await db.db.insert(screenList).values([
    { address: LISTED, source: 'ofac', label: 'OFAC SDN: TEST' },
    { address: LISTED, source: 'exploits', label: 'Test exploit' },
  ]);
  await db.db.insert(deposits).values({
    tx: '0x01',
    logIndex: 0,
    accountId,
    fromAddr: LISTED,
    amount: '5.000000',
    block: 1n,
    at: new Date(),
  });
  const [e] = await db.db
    .insert(riskEvents)
    .values({ accountId, kind: 'deposit_hit', action: 'hold', detail: { tx: '0x01', logIndex: 0 } })
    .returning();
  await db.db.insert(riskHolds).values({ accountId, reason: 'test', eventId: e?.id });
  expect(await db.db.select().from(screenList)).toHaveLength(2);
  expect((await db.db.select().from(deposits))[0]?.screenedAt).toBeNull();

  await db.db.execute(sql`truncate ${PROJECTION_TABLES}`);
  expect(await db.db.select().from(deposits)).toHaveLength(0);
  expect(await db.db.select().from(riskHolds)).toHaveLength(1); // holds are not a projection

  await db.reset();
  expect(await db.db.select().from(screenList)).toHaveLength(0);
  expect(await db.db.select().from(riskEvents)).toHaveLength(0);
  expect(await db.db.select().from(riskHolds)).toHaveLength(0);
});
