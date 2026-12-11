import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { accounts, riskEvents, screenList } from '@zelto/db';
import { testDb } from '@zelto/db/testing';
import { listScreener } from '@zelto/risk';
import { asc } from 'drizzle-orm';
import { runRisk } from './cli';
import { ALICE } from './fixtures';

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

const run = async (...argv: string[]) => {
  const out: string[] = [];
  const code = await runRisk(argv, { db: db.db, screener: listScreener(db.db), out: (l) => out.push(l) });
  return { code, out: out.join('\n') };
};

test('hold, holds, clear and check; every command but holds writes a risk_events row', async () => {
  await db.db.insert(accounts).values({ address: ALICE });
  expect(await run('--', 'hold', ALICE, '--note', 'support ticket 12')).toEqual({
    code: 0,
    out: `on hold: ${ALICE}`,
  });
  expect((await run('hold', ALICE, '--note', 'again')).out).toBe(`already on hold: ${ALICE}`);
  const holds = await run('holds');
  expect(holds.code).toBe(0);
  expect(holds.out).toContain(ALICE);
  expect(holds.out).toContain('operator: support ticket 12');
  expect(await run('clear', ALICE.toLowerCase(), '--note', 'documents checked')).toEqual({
    code: 0,
    out: `cleared: ${ALICE}`,
  });
  expect(await run('clear', ALICE, '--note', 'again')).toEqual({ code: 1, out: `no open hold for ${ALICE}` });
  expect((await run('holds')).out).toBe('no open holds');
  await db.db
    .insert(screenList)
    .values({ address: ALICE.toLowerCase(), source: 'ofac', label: 'OFAC SDN: TEST' });
  expect((await run('check', ALICE)).out).toBe(
    `${ALICE}: listed on ofac (OFAC SDN: TEST)\naccount: not on hold`,
  );
  const events = await db.db.select().from(riskEvents).orderBy(asc(riskEvents.id));
  expect(events.map((e) => `${e.kind}:${e.action}`)).toEqual([
    'hold_set:hold',
    'hold_set:hold',
    'hold_cleared:cleared',
    'check:refused',
  ]);
});

test('usage errors and unknown accounts change nothing', async () => {
  expect((await run('hold', ALICE)).code).toBe(2); // --note is required
  expect((await run('frobnicate')).code).toBe(2);
  expect((await run('hold', '0x1234', '--note', 'x')).code).toBe(2);
  expect(await run('hold', ALICE, '--note', 'x')).toEqual({
    code: 1,
    out: `no Zelto account with address ${ALICE}`,
  });
  expect((await run('check', ALICE)).out).toBe(`${ALICE}: not on any list\naccount: not a Zelto account`);
  expect((await db.db.select().from(riskEvents)).map((e) => e.kind)).toEqual(['check']);
});
