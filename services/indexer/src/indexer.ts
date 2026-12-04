/**
 * Polls Zelto's contract logs into Postgres (backend spec §4: every 250 ms, reorg-safe).
 *
 * Each poll reads logs from `max(next, head - 63)` to `head` in one getLogs call: the last 64 blocks are re-read
 * every time. If what is stored for an already-indexed block differs from what the chain now returns (a log
 * disappeared, appeared, or moved to another block hash), everything from that block on is deleted and the
 * projections are rebuilt from the remaining stored logs, then the fresh logs are applied. All writes of a poll
 * happen in one transaction. Blocks at or below the chain's `finalized` tag are marked final and never re-read.
 */
import type { ZeltoDeployment } from '@zelto/chain';
import { chainLogs, type Db, indexerState } from '@zelto/db';
import { and, asc, eq, gte, lte, sql } from 'drizzle-orm';
import type { Address } from 'viem';
import { contractsOf, decodeLog, type LogRow } from './decode';
import { applyLog, clearProjections } from './project';
import type { LogSource, RawLog } from './source';

export const REORG_WINDOW = 64n;
export const MAX_RANGE = 2_000n;

export type PollResult = { from: bigint; to: bigint; inserted: number; reorgFrom?: bigint };

const keyOf = (l: { transactionHash?: string; txHash?: string; logIndex: number; blockHash: string }) =>
  `${l.transactionHash ?? l.txHash}:${l.logIndex}@${l.blockHash.toLowerCase()}`;

export class Indexer {
  readonly chainId: number;
  private readonly contracts;
  private readonly addresses: Address[];

  constructor(
    private readonly db: Db,
    private readonly source: LogSource,
    private readonly deployment: ZeltoDeployment,
  ) {
    this.chainId = deployment.chainId;
    this.contracts = contractsOf(deployment);
    this.addresses = [...this.contracts.keys()] as Address[];
  }

  private async state() {
    const [s] = await this.db.select().from(indexerState).where(eq(indexerState.chainId, this.chainId));
    if (s) return s;
    const init = { chainId: this.chainId, nextBlock: BigInt(this.deployment.startBlock), finalizedBlock: 0n };
    await this.db.insert(indexerState).values(init).onConflictDoNothing();
    return init;
  }

  async poll(): Promise<PollResult | null> {
    const [state, head, finalized] = await Promise.all([
      this.state(),
      this.source.head(),
      this.source.finalized(),
    ]);
    const start = BigInt(this.deployment.startBlock);
    let from = state.nextBlock - REORG_WINDOW + 1n;
    if (from < start) from = start;
    if (from <= state.finalizedBlock) from = state.finalizedBlock + 1n;
    if (from > state.nextBlock) from = state.nextBlock;
    if (from > head) return null;
    const to = head - from + 1n > MAX_RANGE ? from + MAX_RANGE - 1n : head;

    const fetched = (await this.source.logs(this.addresses, from, to)).sort((x, y) =>
      x.blockNumber === y.blockNumber ? x.logIndex - y.logIndex : x.blockNumber < y.blockNumber ? -1 : 1,
    );

    // Compare the re-read part (already indexed blocks) with what is stored.
    const stored = await this.db
      .select({
        txHash: chainLogs.txHash,
        logIndex: chainLogs.logIndex,
        blockHash: chainLogs.blockHash,
        blockNumber: chainLogs.blockNumber,
      })
      .from(chainLogs)
      .where(
        and(
          eq(chainLogs.chainId, this.chainId),
          gte(chainLogs.blockNumber, from),
          lte(chainLogs.blockNumber, state.nextBlock - 1n),
        ),
      );
    const fetchedOld = fetched.filter((l) => l.blockNumber < state.nextBlock);
    const fetchedKeys = new Set(fetchedOld.map(keyOf));
    const storedKeys = new Set(stored.map(keyOf));
    let reorgFrom: bigint | undefined;
    for (const s of stored) if (!fetchedKeys.has(keyOf(s))) reorgFrom = min(reorgFrom, s.blockNumber);
    for (const f of fetchedOld) if (!storedKeys.has(keyOf(f))) reorgFrom = min(reorgFrom, f.blockNumber);

    const applyFrom = reorgFrom ?? state.nextBlock;
    const toApply = fetched.filter((l) => l.blockNumber >= applyFrom);
    const rows = await this.decodeAll(toApply);

    await this.db.transaction(async (tx) => {
      if (reorgFrom !== undefined) {
        await tx
          .delete(chainLogs)
          .where(and(eq(chainLogs.chainId, this.chainId), gte(chainLogs.blockNumber, reorgFrom)));
        await clearProjections(tx);
        const kept = await tx
          .select()
          .from(chainLogs)
          .where(eq(chainLogs.chainId, this.chainId))
          .orderBy(asc(chainLogs.blockNumber), asc(chainLogs.logIndex));
        for (const r of kept) await applyLog(tx, r as LogRow);
      }
      for (const r of rows) {
        const inserted = await tx
          .insert(chainLogs)
          .values(r)
          .onConflictDoNothing()
          .returning({ i: chainLogs.logIndex });
        if (inserted.length) await applyLog(tx, r);
      }
      await tx
        .update(chainLogs)
        .set({ finalized: true })
        .where(
          and(
            eq(chainLogs.chainId, this.chainId),
            lte(chainLogs.blockNumber, finalized),
            eq(chainLogs.finalized, false),
          ),
        );
      await tx
        .insert(indexerState)
        .values({ chainId: this.chainId, nextBlock: to + 1n, finalizedBlock: finalized })
        .onConflictDoUpdate({
          target: indexerState.chainId,
          set: { nextBlock: to + 1n, finalizedBlock: finalized, updatedAt: sql`now()` },
        });
    });
    return { from, to, inserted: rows.length, ...(reorgFrom !== undefined ? { reorgFrom } : {}) };
  }

  private async decodeAll(logs: RawLog[]): Promise<LogRow[]> {
    const times = new Map<bigint, Date>();
    for (const n of new Set(logs.map((l) => l.blockNumber))) times.set(n, await this.source.blockTime(n));
    const rows: LogRow[] = [];
    for (const l of logs) {
      const row = decodeLog(this.chainId, this.contracts, l, times.get(l.blockNumber) as Date);
      if (row) rows.push(row);
    }
    return rows;
  }

  /** Polls forever every `intervalMs`, logging errors and continuing. Returns a stop function. */
  run(intervalMs = 250, onPoll?: (r: PollResult | null) => void, onError = console.error): () => void {
    let stopped = false;
    const loop = async () => {
      while (!stopped) {
        const t0 = Date.now();
        try {
          onPoll?.(await this.poll());
        } catch (e) {
          onError(e);
        }
        await Bun.sleep(Math.max(0, intervalMs - (Date.now() - t0)));
      }
    };
    void loop();
    return () => {
      stopped = true;
    };
  }
}

const min = (a: bigint | undefined, b: bigint) => (a === undefined || b < a ? b : a);
