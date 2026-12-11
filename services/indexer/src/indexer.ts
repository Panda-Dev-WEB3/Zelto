/**
 * Polls Zelto's contract logs into Postgres (backend spec §4: every 250 ms, reorg-safe).
 *
 * Each poll reads logs from `max(next, head - 63)` to the latest block, batched with the head in one RPC round
 * trip: the last 64 blocks are re-read every time. If what is stored for an already-indexed block differs from what the chain now returns (a log
 * disappeared, appeared, or moved to another block hash), everything from that block on is deleted and the
 * projections are rebuilt from the remaining stored logs, then the fresh logs are applied. All writes of a poll
 * happen in one transaction. Blocks at or below the chain's `finalized` tag are marked final and never re-read.
 */
import type { ZeltoDeployment } from '@zelto/chain';
import { chainLogs, type Db, indexerState } from '@zelto/db';
import { and, asc, eq, gte, lte, sql } from 'drizzle-orm';
import type { Address } from 'viem';
import { contractsOf, decodeLog, type LogRow, wanted } from './decode';
import { applyLog, clearProjections } from './project';
import type { LogSource, RawLog } from './source';

export const REORG_WINDOW = 64n;
export const MAX_RANGE = 2_000n;
export const FINALIZED_REFRESH_MS = 5_000;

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

  /** In-memory cursor: the indexer is the single writer of its state, so it reads the row once at start. */
  private cursor?: { nextBlock: bigint; finalizedBlock: bigint };
  /** Polls completed and polls that found nothing to do (for monitoring). */
  polls = 0;
  idlePolls = 0;
  /** Next block to index and the chain head seen by the last poll (for monitoring). */
  get position() {
    return { nextBlock: this.cursor?.nextBlock, lastHead: this.lastHead, stage: this.stage };
  }
  private lastHead?: bigint;
  private finalizedAt = 0;

  private async loadCursor() {
    if (this.cursor) return this.cursor;
    const [s] = await this.db.select().from(indexerState).where(eq(indexerState.chainId, this.chainId));
    this.cursor = s
      ? { nextBlock: s.nextBlock, finalizedBlock: s.finalizedBlock }
      : { nextBlock: BigInt(this.deployment.startBlock), finalizedBlock: 0n };
    return this.cursor;
  }

  /**
   * One poll = one RPC round trip (head + logs batched; `finalized` added to the same batch every 5 s), then one
   * database transaction.
   */
  async poll(): Promise<PollResult | null> {
    const state = await this.loadCursor();
    const start = BigInt(this.deployment.startBlock);
    let from = state.nextBlock - REORG_WINDOW + 1n;
    if (from < start) from = start;
    if (from <= state.finalizedBlock) from = state.finalizedBlock + 1n;
    if (from > state.nextBlock) from = state.nextBlock;
    // Head unknown (start, or after an error): read one block to learn it. Far behind: bounded ranges.
    // Caught up: read to `latest` (the logs then cover at least up to `head`).
    const bounded =
      this.lastHead === undefined
        ? from
        : this.lastHead - from + 1n > MAX_RANGE
          ? from + MAX_RANGE - 1n
          : undefined;
    const refreshFinalized = Date.now() - this.finalizedAt >= FINALIZED_REFRESH_MS;
    let head: bigint;
    let logs: RawLog[];
    let reportedFinal: bigint;
    this.stage = 'rpc';
    try {
      [{ head, logs }, reportedFinal] = await Promise.all([
        this.source.poll(this.addresses, from, bounded),
        refreshFinalized ? this.source.finalized() : Promise.resolve(state.finalizedBlock),
      ]);
    } catch (e) {
      this.lastHead = undefined; // e.g. a range the RPC refused: restart small
      throw e;
    }
    if (refreshFinalized) this.finalizedAt = Date.now();
    this.lastHead = head;
    if (from > head) {
      this.idlePolls++;
      return null;
    }
    const to = bounded ?? head;
    const finalized = reportedFinal > state.finalizedBlock ? reportedFinal : state.finalizedBlock;

    const fetched = logs
      .filter((l) => wanted(this.contracts, l))
      .sort((x, y) =>
        x.blockNumber === y.blockNumber ? x.logIndex - y.logIndex : x.blockNumber < y.blockNumber ? -1 : 1,
      );

    // Compare the re-read part (already indexed blocks) with what is stored.
    this.stage = 'read-stored';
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
    this.stage = 'decode';
    const rows = await this.decodeAll(toApply);

    this.stage = 'write';
    await this.db.transaction(async (tx) => {
      // The index can always be re-derived from the chain, and the cursor commits together with the data: if a
      // crash loses the last commits, it loses their cursor too and those blocks are simply read again. So the
      // commit need not wait for the disk flush (which dominated poll time).
      await tx.execute(sql`set local synchronous_commit = off`);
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
    this.cursor = { nextBlock: to + 1n, finalizedBlock: finalized };
    this.stage = 'idle';
    this.polls++;
    return { from, to, inserted: rows.length, ...(reorgFrom !== undefined ? { reorgFrom } : {}) };
  }

  private async decodeAll(logs: RawLog[]): Promise<LogRow[]> {
    const times = new Map<bigint, Date>();
    for (const l of logs) if (l.blockTime) times.set(l.blockNumber, l.blockTime);
    const missing = [...new Set(logs.map((l) => l.blockNumber))].filter((n) => !times.has(n));
    const fetchedTimes = await Promise.all(missing.map((n) => this.source.blockTime(n)));
    for (const [i, n] of missing.entries()) times.set(n, fetchedTimes[i] as Date);
    const rows: LogRow[] = [];
    for (const l of logs) {
      const row = decodeLog(this.chainId, this.contracts, l, times.get(l.blockNumber) as Date);
      if (row) rows.push(row);
    }
    return rows;
  }

  /** Where the current poll is (rpc, read-stored, decode, write, idle): reported if a poll stalls. */
  stage = 'idle';

  /**
   * Polls forever every `intervalMs`, reporting errors and continuing. A poll running longer than `stallMs` is
   * reported once with its stage. Returns a stop function that resolves once the current poll has finished.
   */
  run(
    intervalMs = 250,
    onPoll?: (r: PollResult | null) => void,
    onError: (e: unknown) => void = console.error,
    stallMs = 15_000,
  ): () => Promise<void> {
    let stopped = false;
    let pollStarted = 0;
    let reported = false;
    const watchdog = setInterval(() => {
      if (pollStarted && !reported && Date.now() - pollStarted > stallMs) {
        reported = true;
        onError(new Error(`indexer poll stalled for ${Date.now() - pollStarted} ms at stage ${this.stage}`));
      }
    }, 1_000);
    const loop = async () => {
      while (!stopped) {
        pollStarted = Date.now();
        reported = false;
        try {
          // Not `onPoll?.(await this.poll())`: an absent callback would skip evaluating its argument, i.e. the poll.
          const result = await this.poll();
          onPoll?.(result);
        } catch (e) {
          onError(e);
        }
        const elapsed = Date.now() - pollStarted;
        pollStarted = 0;
        await Bun.sleep(Math.max(0, intervalMs - elapsed));
      }
      clearInterval(watchdog);
    };
    const done = loop();
    return () => {
      stopped = true;
      return done;
    };
  }
}

const min = (a: bigint | undefined, b: bigint) => (a === undefined || b < a ? b : a);
