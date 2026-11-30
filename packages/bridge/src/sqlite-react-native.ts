// React Native / Expo SQLite driver for the Bridge store.
//
// Implements the SqliteDriver seam over expo-sqlite's asynchronous API so the
// same SqliteStore core runs on iOS/Android without Dexie or a server. The
// expo-sqlite module is an optional dependency and is loaded lazily through a
// dynamic import, so a bundle that never constructs this driver does not pull
// it in.
//
// The database name is always supplied by the caller. This driver never picks a
// database name, file path or storage location. An already-opened
// RnSqliteDatabase may also be injected (tests, custom open flags, op-sqlite).

import type { SqliteDriver, SqliteStatement, SqliteValue } from "./sqlite-driver";

export interface RnSqliteRunResult {
  changes?: number;
  lastInsertRowid?: number | string;
}

export interface RnSqliteDatabase {
  execAsync(sql: string): Promise<void>;
  runAsync(sql: string, params?: readonly unknown[]): Promise<RnSqliteRunResult | void>;
  getAllAsync(sql: string, params?: readonly unknown[]): Promise<unknown[]>;
  getFirstAsync(sql: string, params?: readonly unknown[]): Promise<unknown | null | undefined>;
  withTransactionAsync<T>(fn: () => Promise<T>): Promise<T>;
}

export interface RnSqliteModule {
  openDatabaseAsync(name: string): RnSqliteDatabase | Promise<RnSqliteDatabase>;
}

export interface ReactNativeSqliteDriverOptions {
  /** An already-opened database. Takes precedence over `databaseName`. */
  database?: RnSqliteDatabase;
  /** Alias for `database`. */
  db?: RnSqliteDatabase;
  /** Caller-supplied database name. Required when no database is injected. */
  databaseName?: string;
  /** Alias for `databaseName`. */
  name?: string;
  /** Inject an expo-sqlite-compatible module (tests, custom bundling). */
  module?: RnSqliteModule;
  /** Inject a loader for an expo-sqlite-compatible module. */
  loadModule?: () => RnSqliteModule | Promise<RnSqliteModule>;
}

export class RnSqliteUnavailableError extends Error {
  readonly code = "SQLITE-RN-UNAVAILABLE";
  constructor(message: string) {
    super(message);
    this.name = "RnSqliteUnavailableError";
  }
}

/** Converts a seam parameter into a value expo-sqlite can bind. */
function toBindValue(value: SqliteValue): null | number | string | Uint8Array {
  if (value === null || value === undefined) return null;
  if (typeof value === "bigint") {
    if (value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER)) {
      return Number(value);
    }
    return value.toString();
  }
  if (typeof value === "string" || typeof value === "number") return value;
  if (value instanceof Uint8Array) return value;
  return String(value);
}

function isModule(value: unknown): value is RnSqliteModule {
  return !!value && typeof value === "object" && typeof (value as Record<string, unknown>).openDatabaseAsync === "function";
}

function isDatabase(value: unknown): value is RnSqliteDatabase {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.execAsync === "function" &&
    typeof candidate.runAsync === "function" &&
    typeof candidate.getAllAsync === "function" &&
    typeof candidate.getFirstAsync === "function" &&
    typeof candidate.withTransactionAsync === "function"
  );
}

function cloneRow(row: unknown): Record<string, unknown> | undefined {
  if (row === null || row === undefined) return undefined;
  if (typeof row === "object") return { ...(row as Record<string, unknown>) };
  return { value: row };
}

async function loadExpoSqlite(): Promise<RnSqliteModule> {
  try {
    const moduleName = "expo-sqlite";
    const imported = (await import(moduleName)) as unknown as Record<string, unknown>;
    const candidate =
      typeof imported.openDatabaseAsync === "function" ? imported : (imported.default as Record<string, unknown> | undefined);
    const mod = candidate as RnSqliteModule | undefined;
    if (!mod || typeof mod.openDatabaseAsync !== "function") {
      throw new Error("module has no openDatabaseAsync");
    }
    return mod;
  } catch (error) {
    if (error instanceof RnSqliteUnavailableError) throw error;
    throw new RnSqliteUnavailableError(
      "SQLITE-RN-UNAVAILABLE: expo-sqlite could not be loaded. " +
        "Install the optional 'expo-sqlite' dependency, inject a database via " +
        "ReactNativeSqliteDriver(database), or pass a module via options. " +
        (error instanceof Error ? `(${error.message})` : ""),
    );
  }
}

export class ReactNativeSqliteDriver implements SqliteDriver {
  private db: RnSqliteDatabase | null;
  private loading: Promise<RnSqliteDatabase> | null = null;
  private txDepth = 0;
  private readonly dbName: string | undefined;
  private readonly options: ReactNativeSqliteDriverOptions;

  constructor(
    arg?: RnSqliteDatabase | string | ReactNativeSqliteDriverOptions,
    options?: ReactNativeSqliteDriverOptions,
  ) {
    let merged: ReactNativeSqliteDriverOptions = {};
    let injected: RnSqliteDatabase | undefined;

    if (typeof arg === "string") {
      merged = { databaseName: arg };
      if (options) {
        if (isModule(options)) {
          merged.module = options as RnSqliteModule;
        } else {
          merged = { ...merged, ...(options as ReactNativeSqliteDriverOptions) };
        }
      }
    } else if (isDatabase(arg)) {
      injected = arg;
      if (options) {
        if (isModule(options)) merged = { module: options as RnSqliteModule };
        else merged = { ...(options as ReactNativeSqliteDriverOptions) };
      }
    } else if (arg && typeof arg === "object") {
      merged = { ...(arg as ReactNativeSqliteDriverOptions), ...(options ?? {}) };
      if (merged.database) injected = merged.database;
      if (merged.db) injected = merged.db;
    } else if (options) {
      merged = { ...options };
    }

    this.db = injected ?? null;
    this.dbName = merged.databaseName ?? merged.name;
    this.options = merged;
  }

  async ready(): Promise<void> {
    await this.requireDb();
  }

  private async requireDb(): Promise<RnSqliteDatabase> {
    if (this.db) return this.db;
    if (!this.loading) {
      this.loading = (async () => {
        try {
          if (!this.dbName) {
            throw new Error("ReactNativeSqliteDriver requires a database name when no database is injected");
          }
          const mod =
            this.options.module ??
            (this.options.loadModule ? await this.options.loadModule() : await loadExpoSqlite());
          if (!mod || typeof mod.openDatabaseAsync !== "function") {
            throw new Error("module has no openDatabaseAsync");
          }
          const db = await mod.openDatabaseAsync(this.dbName);
          if (!isDatabase(db)) {
            throw new Error("openDatabaseAsync returned an invalid database");
          }
          this.db = db;
          return db;
        } catch (error) {
          if (error instanceof RnSqliteUnavailableError) throw error;
          throw new RnSqliteUnavailableError(
            `SQLITE-RN-UNAVAILABLE: the React Native SQLite database could not be opened (${
              error instanceof Error ? error.message : String(error)
            }).`,
          );
        }
      })();
    }
    try {
      return await this.loading;
    } catch (error) {
      this.loading = null;
      throw error;
    }
  }

  async exec(sql: string): Promise<void> {
    const db = await this.requireDb();
    await db.execAsync(sql);
  }

  prepare(sql: string): SqliteStatement {
    return {
      get: async (...params: SqliteValue[]) => {
        const db = await this.requireDb();
        const row = await db.getFirstAsync(sql, params.map(toBindValue));
        return cloneRow(row);
      },
      all: async (...params: SqliteValue[]) => {
        const db = await this.requireDb();
        const rows = await db.getAllAsync(sql, params.map(toBindValue));
        return (rows ?? []).map((row) => cloneRow(row)) as unknown[];
      },
      run: async (...params: SqliteValue[]) => {
        const db = await this.requireDb();
        return db.runAsync(sql, params.map(toBindValue));
      },
    };
  }

  async transaction<T>(fn: () => Promise<T> | T): Promise<T> {
    if (this.txDepth > 0) {
      throw new Error("SQLITE-TX-001: nested transactions are not supported");
    }
    const db = await this.requireDb();
    this.txDepth += 1;
    try {
      return await db.withTransactionAsync(async () => {
        return await fn();
      });
    } finally {
      this.txDepth -= 1;
    }
  }

  close(): void {
    this.db = null;
    this.loading = null;
  }
}

export { RnSqliteUnavailableError as SqliteRnUnavailableError };
export { RnSqliteUnavailableError as ReactNativeSqliteUnavailableError };
export { RnSqliteUnavailableError as SqliteRNUnavailableError };
