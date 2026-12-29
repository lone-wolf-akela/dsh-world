/**
 * Messages of one conversation that arrive close together are asked as one: people send two or three lines in a
 * row, and asking her each half sentence on its own costs a turn apiece. The quiet window restarts with every
 * message but never stretches past `maxMs` from the first, so a busy group still gets its answer.
 */
/** The longest a batch waits from its first message, so a quiet window past it changes nothing. */
export const MAX_BATCH_MS = 30_000;

export interface BatchStateEvent<T> {
  phase: 'begin' | 'renew' | 'end';
  key: string;
  batchId: string;
  items: readonly T[];
  waitMs?: number;
  reason?: 'flush' | 'clear' | 'cap';
}

let nextBatcherInstance = 0;

export function createBatcher<T>(options: {
  quietMs(): number;
  maxMs?: number;
  sentAt?(item: T): number | undefined;
  flush(key: string, items: T[]): void;
  onBatchState?(event: BatchStateEvent<T>): void;
}) {
  const maxMs = options.maxMs ?? MAX_BATCH_MS;
  const instanceId = ++nextBatcherInstance;
  let nextBatchSeq = 0;
  interface Batch {
    id: string;
    gen: number;
    items: T[];
    since: number;
    firstSentAt?: number;
    lastSentAt?: number;
    timer?: ReturnType<typeof setTimeout>;
    waiting: boolean;
  }
  const open = new Map<string, Batch>();
  function emitState(event: BatchStateEvent<T>): void {
    try {
      options.onBatchState?.(event);
    } catch { /* isolate batch observer */ }
  }
  function finish(key: string, batch: Batch, reason: 'flush' | 'cap' = 'flush'): void {
    clearTimeout(batch.timer);
    batch.timer = undefined;
    open.delete(key);
    if (batch.waiting) {
      batch.waiting = false;
      emitState({ phase: 'end', key, batchId: batch.id, items: batch.items, reason });
    }
    options.flush(key, batch.items);
  }
  return {
    add(key: string, item: T): void {
      const now = Date.now();
      const quietMs = options.quietMs(), sentAt = options.sentAt?.(item);
      // QQ timestamps are rounded to seconds even when the quiet window is shorter.
      const sendGapMs = Math.ceil(quietMs / 1000) * 1000;
      let batch = open.get(key);
      if (batch && sentAt !== undefined && (
        (batch.lastSentAt !== undefined && Math.abs(sentAt - batch.lastSentAt) > sendGapMs)
        || (batch.firstSentAt !== undefined && Math.abs(sentAt - batch.firstSentAt) > maxMs)
      )) {
        finish(key, batch, 'flush');
        batch = undefined;
      }
      batch ??= { id: `${instanceId}:${++nextBatchSeq}`, gen: 0, items: [], since: now, waiting: false };
      if (sentAt !== undefined) {
        batch.firstSentAt ??= sentAt;
        batch.lastSentAt = sentAt;
      }
      batch.items.push(item);
      clearTimeout(batch.timer);
      const waitMs = Math.max(0, Math.min(quietMs, maxMs - (now - batch.since)));
      const expectedGen = ++batch.gen;
      const targetBatch = batch;
      open.set(key, targetBatch);
      if (waitMs <= 0) {
        if (targetBatch.waiting) {
          targetBatch.waiting = false;
          emitState({ phase: 'end', key, batchId: targetBatch.id, items: targetBatch.items, reason: 'cap' });
        }
        targetBatch.timer = setTimeout(() => {
          if (open.get(key) !== targetBatch || targetBatch.gen !== expectedGen) return;
          finish(key, targetBatch, 'flush');
        }, 0);
        return;
      }
      targetBatch.timer = setTimeout(() => {
        if (open.get(key) !== targetBatch || targetBatch.gen !== expectedGen) return;
        finish(key, targetBatch, 'flush');
      }, waitMs);
      if (!targetBatch.waiting) {
        targetBatch.waiting = true;
        emitState({ phase: 'begin', key, batchId: targetBatch.id, items: targetBatch.items, waitMs });
      } else {
        emitState({ phase: 'renew', key, batchId: targetBatch.id, items: targetBatch.items, waitMs });
      }
    },
    /** Conversations with words still gathering. */
    get size() { return open.size; },
    listWaiting(): Array<{ key: string; batchId: string; items: readonly T[] }> {
      const result: Array<{ key: string; batchId: string; items: readonly T[] }> = [];
      for (const [key, batch] of open.entries()) {
        if (batch.waiting) result.push({ key, batchId: batch.id, items: batch.items });
      }
      return result;
    },
    clear(): void {
      const snapshot = [...open.entries()];
      for (const [, batch] of snapshot) clearTimeout(batch.timer);
      open.clear();
      for (const [key, batch] of snapshot) {
        if (batch.waiting) {
          batch.waiting = false;
          emitState({ phase: 'end', key, batchId: batch.id, items: batch.items, reason: 'clear' });
        }
      }
    },
  };
}
