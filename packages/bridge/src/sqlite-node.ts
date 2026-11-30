// Node driver for the SQLite store adapter.
//
// Uses Node's built-in `node:sqlite` (DatabaseSync). No native npm dependency:
// nothing to compile, nothing to rebuild. Requires Node >= 22 (the `node:sqlite`
// builtin landed in 22.5 and is unflagged from 22.13).
//
// The module is loaded lazily and only through `process.getBuiltinModule`, so
// importing this file in a non-Node runtime does not throw at import time. The
// failure surfaces when a driver is actually constructed, as a clear
// SQLITE-UNAVAILABLE error.

import type { SqliteDriver, SqliteStatement, SqliteValue } from "./sqlite-driver";

interface NodeSqliteRunResult {
  changes: number | bigint;
  lastInsertRowid: number | bigint;
}

interface NodeSqliteStatement {
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
  run(...params: unknown[]): NodeSqliteRunResult;
}

interface NodeSqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): NodeSqliteStatement;
  close(): void;
}

interface NodeSqliteModule {
  DatabaseSync: new (path: string, options?: { readOnly?: boolean }) => NodeSqliteDatabase;
}

export class SqliteUnavailableError extends Error {
  readonly code = "SQLITE-UNAVAILABLE";
  constructor(message: string) {
    super(message);
    this.name = "SqliteUnavailableError";
  }
}

function loadNodeSqlite(): NodeSqliteModule {
  const proc = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } }).process;
  if (proc && typeof proc.getBuiltinModule === "function") {
    let mod: unknown;
    try {
      mod = proc.getBuiltinModule("node:sqlite");
    } catch {
      mod = undefined;
    }
    const candidate = mod as NodeSqliteModule | undefined;
    if (candidate && typeof candidate.DatabaseSync === "function") return candidate;
  }
  throw new SqliteUnavailableError(
    "SQLITE-UNAVAILABLE: node:sqlite is not available in this runtime. " +
      "Use Node.js >= 22 (>= 22.13 for an unflagged node:sqlite), or supply another SqliteDriver implementation.",
  );
}

/** Converts an arbitrary value into a bindable SQLite parameter. */
function toParam(value: unknown): SqliteValue {
  if (value === undefined || value === null) return null;
  if (typeof value === "string" || typeof value === "number" || typeof value === "bigint") return value;
  if (value instanceof Uint8Array) return value;
  return JSON.stringify(value) ?? null;
}

export interface NodeSqliteDriverOptions {
  /** Open the database read-only. */
  readOnly?: boolean;
}

/**
 * Driver over Node's built-in `node:sqlite`.
 *
 * The path is always supplied by the caller: pass ":memory:" for an ephemeral
 * database or a filesystem path for a persistent one. No path is hardcoded.
 */
export class NodeSqliteDriver implements SqliteDriver {
  private readonly db: NodeSqliteDatabase;
  private readonly statements = new Map<string, NodeSqliteStatement>();
  private txDepth = 0;
  private closed = false;

  constructor(path: string, options?: NodeSqliteDriverOptions) {
    if (typeof path !== "string" || path.length === 0) {
      throw new Error("NodeSqliteDriver requires a path (use \":memory:\" for an ephemeral database)");
    }
    const mod = loadNodeSqlite();
    this.db = options?.readOnly
      ? new mod.DatabaseSync(path, { readOnly: true })
      : new mod.DatabaseSync(path);
  }

  private statement(sql: string): NodeSqliteStatement {
    let st = this.statements.get(sql);
    if (!st) {
      // Bound the cache: dynamically built statements (e.g. UPDATE with a
      // varying SET list) would otherwise grow it without limit.
      if (this.statements.size >= 256) {
        const oldest = this.statements.keys().next();
        if (!oldest.done) this.statements.delete(oldest.value);
      }
      st = this.db.prepare(sql);
      this.statements.set(sql, st);
    }
    return st;
  }

  async exec(sql: string): Promise<void> {
    this.db.exec(sql);
  }

  prepare(sql: string): SqliteStatement {
    return {
      get: async (...params: SqliteValue[]) => this.statement(sql).get(...params.map(toParam)),
      all: async (...params: SqliteValue[]) => this.statement(sql).all(...params.map(toParam)),
      run: async (...params: SqliteValue[]) => this.statement(sql).run(...params.map(toParam)),
    };
  }

  async transaction<T>(fn: () => Promise<T> | T): Promise<T> {
    if (this.txDepth > 0) {
      throw new Error("SQLITE-TX-001: nested transactions are not supported");
    }
    this.txDepth += 1;
    this.db.exec("BEGIN");
    try {
      const result = await fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // The transaction was already aborted by SQLite; keep the original error.
      }
      throw error;
    } finally {
      this.txDepth -= 1;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.statements.clear();
    this.db.close();
  }
}
