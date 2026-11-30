// Minimal Postgres driver contract. The store adapter depends only on this
// interface, never on a concrete driver, so the same core can talk to plain
// Postgres, Supabase's Postgres endpoint, or an in-memory test double.
//
// Methods are asynchronous. `PgDriver.query` routes through the transaction's
// client when called inside `transaction(fn)`, so every store write in the
// callback is covered by the same BEGIN / COMMIT / ROLLBACK.

export interface PgQueryResult<T = unknown> {
  rows: T[];
  rowCount?: number | null;
  command?: string;
}

export interface PgClient {
  /** Executes a parameterized query ($1, $2, ...). */
  query<T = unknown>(text: string, params?: readonly unknown[]): Promise<PgQueryResult<T>>;
  /** Releases the client back to the pool (no-op for dedicated connections). */
  release(): void;
}

export interface PgDriver {
  /**
   * Runs a query on the ambient client: the transaction client when inside
   * `transaction(fn)`, otherwise a freshly acquired client that is released
   * immediately afterwards.
   */
  query<T = unknown>(text: string, params?: readonly unknown[]): Promise<PgQueryResult<T>>;
  /** Acquires a client from the pool. The caller must release it. */
  connect(): Promise<PgClient>;
  /**
   * Runs `fn` in a real transaction on a dedicated client. Implementations
   * must COMMIT on success, ROLLBACK on failure and reject nested calls with
   * PG-TX-001.
   */
  transaction<T>(fn: () => Promise<T> | T): Promise<T>;
  /** Closes the pool. Optional. */
  close?(): Promise<void>;
}

export class PgDriverError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
    this.name = "PgDriverError";
  }
}
