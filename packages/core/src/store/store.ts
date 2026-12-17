import type { Database } from 'better-sqlite3';

import { RunAttemptStore } from './attempts.js';
import { BatchStore } from './batches.js';
import { ConversationStore } from './conversations.js';
import { CursorStore } from './cursors.js';
import { backupDatabase, openDatabase } from './db.js';
import { EventStore } from './events.js';
import { LedgerStore } from './ledger.js';
import { ModelInputStore } from './model-inputs.js';
import { PauseStore } from './pauses.js';
import { RunStore } from './runs.js';
import { StateStore } from './state.js';
import { TranscriptStore } from './transcripts.js';
import { WaitStore } from './waits.js';

export interface Store {
  readonly db: Database;
  readonly events: EventStore;
  readonly runs: RunStore;
  /** One row per attempt of a run: times, status, error, output tail. */
  readonly attempts: RunAttemptStore;
  readonly cursors: CursorStore;
  readonly state: StateStore;
  readonly waits: WaitStore;
  readonly ledger: LedgerStore;
  readonly transcripts: TranscriptStore;
  /** `llm` requests submitted to a Message Batches API and not settled yet. */
  readonly batches: BatchStore;
  /** Tasks paused with `oa tasks pause`. */
  readonly pauses: PauseStore;
  /** Conversations of the `chat` action and their entries. */
  readonly conversations: ConversationStore;
  /** What each model call of a run was sent, kept with the run. */
  readonly modelInputs: ModelInputStore;
  /** Runs `fn` in a `BEGIN IMMEDIATE` transaction (nested calls become savepoints). */
  transaction<T>(fn: () => T): T;
  /**
   * Commits one tiny write (the `health` cursor, set to `at` in epoch ms) and throws what
   * SQLite throws: a read-only file, a full disk, a lock held past 250 ms. The short wait
   * keeps a lock held elsewhere from stalling the event loop on every health poll.
   */
  probeWrite(at: number): void;
  /**
   * Writes a consistent copy of the database to `dest`, a new 0600 file, while writes go
   * on (`oa backup`). Rejects when `dest` exists.
   */
  backup(dest: string): Promise<void>;
  close(): void;
}

export function openStore(path: string): Store {
  const db = openDatabase(path);
  const cursors = new CursorStore(db);
  const waits = new WaitStore(db);
  return {
    db,
    events: new EventStore(db),
    runs: new RunStore(db),
    attempts: new RunAttemptStore(db),
    cursors,
    state: new StateStore(db),
    waits,
    ledger: new LedgerStore(db),
    transcripts: new TranscriptStore(db),
    batches: new BatchStore(db),
    pauses: new PauseStore(db),
    conversations: new ConversationStore(db),
    modelInputs: new ModelInputStore(db),
    transaction: <T>(fn: () => T): T => {
      try {
        return db.transaction(fn).immediate();
      } catch (err) {
        waits.invalidate(); // a rollback may undo a wait change a cache already saw
        throw err;
      }
    },
    probeWrite: (at) => {
      const busy = db.pragma('busy_timeout', { simple: true }) as number;
      db.pragma('busy_timeout = 250');
      try {
        db.transaction(() => {
          cursors.set('health', at);
        }).immediate();
      } finally {
        db.pragma(`busy_timeout = ${String(busy)}`);
      }
    },
    backup: (dest) => backupDatabase(db, dest),
    close: () => {
      db.close();
    },
  };
}
