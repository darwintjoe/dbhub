// Minimal SQLite driver contract. The store adapter depends only on this
// interface, never on a concrete driver, so the same core can run on:
//
//   - Node's built-in SQLite module (see ./sqlite-node.ts)
//   - Browser SQLite (wa-sqlite) — future plug
//   - React Native SQLite — future plug
//
// The interface is deliberately tiny: exec, prepare, transaction.
//
// Statement methods are asynchronous so that non-blocking runtimes (browser
// WASM SQLite, React Native bridges) can implement the same contract without
// changing the store adapter.

export type SqliteValue = string | number | bigint | Uint8Array | null;

export interface SqliteStatement {
  /** Returns the first row, or undefined when there is no row. */
  get(...params: SqliteValue[]): Promise<unknown>;
  /** Returns all matching rows. */
  all(...params: SqliteValue[]): Promise<unknown[]>;
  /** Executes a mutating statement. */
  run(...params: SqliteValue[]): Promise<unknown>;
}

export interface SqliteDriver {
  /** Executes one or more SQL statements without returning rows. */
  exec(sql: string): Promise<void>;
  /** Prepares a statement for repeated execution. */
  prepare(sql: string): SqliteStatement;
  /**
   * Runs `fn` inside a real transaction. Implementations must COMMIT when `fn`
   * resolves and ROLLBACK when it rejects. Nested transactions are rejected.
   */
  transaction<T>(fn: () => Promise<T> | T): Promise<T>;
  /** Releases driver resources. Optional. */
  close?(): void;
}
