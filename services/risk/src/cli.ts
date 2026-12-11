/**
 * Operator commands (M9a):
 *   bun run risk -- holds                           open holds with their reason and event
 *   bun run risk -- hold <address> --note "<why>"   put a reload hold on a Zelto account
 *   bun run risk -- clear <address> --note "<why>"  lift it
 *   bun run risk -- check <address>                 lists and hold status of an address
 * Hosted: docker compose -p zelto -f /opt/zelto/src/deploy/compose.yml exec app bun run risk -- <command>
 * hold, clear and check write a risk_events row; holds only reads. A refused command changes nothing.
 */
import { accounts, connect, type Db } from '@zelto/db';
import { clearHold, isHeld, listScreener, logEvent, openHolds, type Screener, setHold } from '@zelto/risk';
import { eq } from 'drizzle-orm';
import { getAddress, isAddress } from 'viem';

const USAGE =
  'usage: bun run risk -- holds | hold <address> --note "<why>" | clear <address> --note "<why>" | check <address>';

export async function runRisk(
  argv: readonly string[],
  deps: { db: Db; screener: Screener; out: (line: string) => void },
): Promise<number> {
  const args = argv[0] === '--' ? argv.slice(1) : [...argv];
  const [cmd, target] = args;
  const at = args.indexOf('--note');
  const note = at >= 0 ? args[at + 1]?.trim() : undefined;
  const usage = (why: string) => {
    deps.out(`${why}\n${USAGE}`);
    return 2;
  };

  if (cmd === 'holds') {
    const rows = await openHolds(deps.db);
    if (!rows.length) deps.out('no open holds');
    for (const h of rows)
      deps.out(`${h.address}  since ${h.since.toISOString()}  ${h.reason}  (event ${h.eventId ?? '-'})`);
    return 0;
  }
  if (cmd !== 'hold' && cmd !== 'clear' && cmd !== 'check')
    return usage(`unknown command: ${cmd ?? '(none)'}`);
  if (!target || !isAddress(target, { strict: false })) return usage('give a 0x address');
  if (cmd !== 'check' && !note) return usage(`${cmd} needs --note "<why>"`);
  const address = getAddress(target);
  const [acct] = await deps.db.select().from(accounts).where(eq(accounts.address, address));

  if (cmd === 'check') {
    const hits = await deps.screener.check([address]);
    for (const h of hits) deps.out(`${address}: listed on ${h.source} (${h.label})`);
    if (!hits.length) deps.out(`${address}: not on any list`);
    const held = acct ? await isHeld(deps.db, acct.id) : false;
    deps.out(acct ? (held ? 'account: on hold' : 'account: not on hold') : 'account: not a Zelto account');
    await logEvent(deps.db, {
      accountId: acct?.id ?? null,
      kind: 'check',
      action: hits.length ? 'refused' : 'allowed',
      detail: { address: address.toLowerCase(), lists: hits },
    });
    return 0;
  }
  if (!acct) {
    deps.out(`no Zelto account with address ${address}`);
    return 1;
  }
  if (cmd === 'hold') {
    const fresh = await deps.db.transaction(async (tx) => {
      const eventId = await logEvent(tx, {
        accountId: acct.id,
        kind: 'hold_set',
        action: 'hold',
        detail: { note, by: 'operator' },
      });
      return setHold(tx, { accountId: acct.id, reason: `operator: ${note}`, eventId });
    });
    deps.out(fresh ? `on hold: ${address}` : `already on hold: ${address}`);
    return 0;
  }
  const cleared = await deps.db.transaction(async (tx) => {
    const ok = await clearHold(tx, { accountId: acct.id, note: note as string });
    if (ok)
      await logEvent(tx, {
        accountId: acct.id,
        kind: 'hold_cleared',
        action: 'cleared',
        detail: { note, by: 'operator' },
      });
    return ok;
  });
  if (!cleared) {
    deps.out(`no open hold for ${address}`);
    return 1;
  }
  deps.out(`cleared: ${address}`);
  return 0;
}

if (import.meta.main) {
  const { db, close } = connect();
  try {
    process.exitCode = await runRisk(process.argv.slice(2), {
      db,
      screener: listScreener(db),
      out: (l) => console.log(l),
    });
  } finally {
    await close();
  }
}
