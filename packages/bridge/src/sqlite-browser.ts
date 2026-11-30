// Browser SQLite driver for the Bridge store.
//
// Uses sql.js (SQLite compiled to WebAssembly) so a PWA can run the very same
// SqliteStore core as the Node adapter — no Dexie, no native code, no server.
//
// This file contains no Node builtins: it is plain browser code. sql.js is an
// optional dependency and is loaded lazily through a dynamic import, so a
// bundle that never constructs this driver does not pull in the WASM.
//
// Persistence policy belongs to the host app: the driver can be seeded with
// initial database bytes and can export the current database bytes, but it
// never picks a storage location, key or path.

import type { SqliteDriver, SqliteStatement, SqliteValue } from "./sqlite-driver";

export interface SqlJsStatement {
  bind(values?: unknown[] | Record<string, unknown>): boolean;
  step(): boolean;
  getAsObject(): Record<string, unknown>;
  free(): boolean;
  reset(): boolean;
}

export interface SqlJsDatabase {
  run(sql: string, params?: unknown[]): unknown;
  exec(sql: string, params?: unknown[]): unknown[];
  prepare(sql: string): SqlJsStatement;
  getRowsModified(): number;
  export(): Uint8Array;
  close(): void;
}

export interface SqlJsModule {
  Database: new (data?: Uint8Array) => SqlJsDatabase;
}

export interface BrowserSqliteDriverOptions {
  /**
   * An already-initialized sql.js module. Supply this when the host bundles
   * the WASM itself (tests, custom bundler pipelines, CDN pinning).
   */
  module?: SqlJsModule;
  /**
   * Passed straight to sql.js' init function. Use `locateFile` to point at
   * your own WASM asset, e.g. `{ locateFile: (f) => `/assets/${f}` }`.
   */
  initConfig?: Record<string, unknown>;
  /** Existing database bytes, e.g. restored from IndexedDB or OPFS. */
  initialBytes?: Uint8Array;
}

export class SqliteWasmUnavailableError extends Error {
  readonly code = "SQLITE-WASM-UNAVAILABLE";
  constructor(message: string) {
    super(message);
    this.name = "SqliteWasmUnavailableError";
  }
}

/**
 * Loads and initializes sql.js.
 *
 * Note: sql.js caches its initialization promise per module instance, so the
 * first init config in a page wins. Hosts that need their own WASM location
 * should inject an already-initialized module via `BrowserSqliteDriver({ module })`.
 */
async function loadSqlJs(initConfig?: Record<string, unknown>): Promise<SqlJsModule> {
  try {
    const imported = (await import("sql.js")) as unknown as {
      default?: (config?: Record<string, unknown>) => Promise<SqlJsModule>;
    };
    const init = typeof imported.default === "function" ? imported.default : (imported as unknown as (c?: Record<string, unknown>) => Promise<SqlJsModule>);
    const sql = await init(initConfig);
    if (!sql || typeof sql.Database !== "function") throw new Error("module has no Database constructor");
    return sql;
  } catch {
    throw new SqliteWasmUnavailableError(
      "SQLITE-WASM-UNAVAILABLE: sql.js could not be loaded. " +
        "Install the optional 'sql.js' dependency, or pass an initialized module via BrowserSqliteDriver({ module }).",
    );
  }
}

/** Converts a seam parameter into a value sql.js can bind. */
function toBindValue(value: SqliteValue): string | number | Uint8Array | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "bigint") {
    return value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER)
      ? Number(value)
      : value.toString();
  }
  if (typeof value === "string" || typeof value === "number") return value;
  if (value instanceof Uint8Array) return value;
  return String(value);
}

export class BrowserSqliteDriver implements SqliteDriver {
  private readonly options: BrowserSqliteDriverOptions;
  private db: SqlJsDatabase | null = null;
  private loading: Promise<SqlJsDatabase> | null = null;
  private txDepth = 0;

  constructor(options: BrowserSqliteDriverOptions = {}) {
    this.options = options;
  }

  /** Lazy-init path: loads sql.js (or uses the injected module) and returns a ready driver. */
  static async create(options: BrowserSqliteDriverOptions = {}): Promise<BrowserSqliteDriver> {
    const driver = new BrowserSqliteDriver(options);
    await driver.ready();
    return driver;
  }

  /** Ensures the WASM module is loaded and the database exists. */
  async ready(): Promise<void> {
    await this.requireDb();
  }

  private async requireDb(): Promise<SqlJsDatabase> {
    if (this.db) return this.db;
    if (!this.loading) {
      this.loading = (async () => {
        try {
          const mod = this.options.module ?? (await loadSqlJs(this.options.initConfig));
          const db = new mod.Database(this.options.initialBytes);
          this.db = db;
          return db;
        } catch (error) {
          if (error instanceof SqliteWasmUnavailableError) throw error;
          throw new SqliteWasmUnavailableError(
            `SQLITE-WASM-UNAVAILABLE: the SQLite WASM module could not be started (${
              error instanceof Error ? error.message : String(error)
            }).`,
          );
        }
      })();
    }
    return this.loading;
  }

  /** Serialized database bytes. The host app decides where to keep them. */
  export(): Uint8Array {
    if (!this.db) {
      throw new Error(
        "BrowserSqliteDriver is not initialized yet: await ready() or use BrowserSqliteDriver.create() before export().",
      );
    }
    return this.db.export();
  }

  async exec(sql: string): Promise<void> {
    const db = await this.requireDb();
    db.exec(sql);
  }

  prepare(sql: string): SqliteStatement {
    return {
      get: async (...params: SqliteValue[]) => {
        const db = await this.requireDb();
        const statement = db.prepare(sql);
        try {
          if (params.length > 0) statement.bind(params.map(toBindValue));
          return statement.step() ? statement.getAsObject() : undefined;
        } finally {
          statement.free();
        }
      },
      all: async (...params: SqliteValue[]) => {
        const db = await this.requireDb();
        const statement = db.prepare(sql);
        try {
          if (params.length > 0) statement.bind(params.map(toBindValue));
          const rows: unknown[] = [];
          while (statement.step()) rows.push(statement.getAsObject());
          return rows;
        } finally {
          statement.free();
        }
      },
      run: async (...params: SqliteValue[]) => {
        const db = await this.requireDb();
        const statement = db.prepare(sql);
        try {
          if (params.length > 0) statement.bind(params.map(toBindValue));
          while (statement.step());
          return { changes: db.getRowsModified() };
        } finally {
          statement.free();
        }
      },
    };
  }

  async transaction<T>(fn: () => Promise<T> | T): Promise<T> {
    if (this.txDepth > 0) {
      throw new Error("SQLITE-TX-001: nested transactions are not supported");
    }
    const db = await this.requireDb();
    this.txDepth += 1;
    db.run("BEGIN");
    try {
      const result = await fn();
      db.run("COMMIT");
      return result;
    } catch (error) {
      try {
        db.run("ROLLBACK");
      } catch {
        // SQLite already aborted the transaction; keep the original error.
      }
      throw error;
    } finally {
      this.txDepth -= 1;
    }
  }

  close(): void {
    this.db?.close();
    this.db = null;
    this.loading = null;
  }
}
