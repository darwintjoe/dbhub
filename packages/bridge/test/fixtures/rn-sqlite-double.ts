// Test double for the React Native / Expo SQLite driver.
//
// This is NOT a real device or emulator implementation. It wraps the already
// installed sql.js (SQLite compiled to WebAssembly) behind the RnSqliteDatabase
// interface so the ReactNativeSqliteDriver can be exercised in Node CI without
// expo-sqlite, native code or a device. Real BEGIN/COMMIT/ROLLBACK semantics
// are provided by the underlying SQLite engine.

import type { RnSqliteDatabase, RnSqliteModule } from "../../src/sqlite-react-native";

type SqlJsStatement = {
  bind(values?: unknown[] | Record<string, unknown>): boolean;
  step(): boolean;
  getAsObject(): Record<string, unknown>;
  free(): boolean;
  reset(): boolean;
};

type SqlJsDatabase = {
  run(sql: string, params?: unknown[]): unknown;
  exec(sql: string, params?: unknown[]): unknown[];
  prepare(sql: string): SqlJsStatement;
  getRowsModified(): number;
  close(): void;
};

type SqlJsModule = {
  Database: new (data?: Uint8Array) => SqlJsDatabase;
};

async function loadSqlJs(): Promise<SqlJsModule> {
  const imported = (await import("sql.js")) as unknown as {
    default?: (config?: Record<string, unknown>) => Promise<SqlJsModule>;
  };
  const init = imported.default;
  if (typeof init !== "function") throw new Error("sql.js init function not found");
  return init();
}

function toBindValue(value: unknown): null | number | string | Uint8Array {
  if (value === null || value === undefined) return null;
  if (typeof value === "bigint") {
    const big = value as bigint;
    if (big >= BigInt(Number.MIN_SAFE_INTEGER) && big <= BigInt(Number.MAX_SAFE_INTEGER)) {
      return Number(big);
    }
    return big.toString();
  }
  if (typeof value === "string" || typeof value === "number") return value;
  if (value instanceof Uint8Array) return value;
  return String(value);
}

export async function createRnSqliteDatabase(): Promise<RnSqliteDatabase> {
  const SQL = await loadSqlJs();
  const db = new SQL.Database();

  let txDepth = 0;

  const double: RnSqliteDatabase = {
    async execAsync(sql: string): Promise<void> {
      db.exec(sql);
    },

    async runAsync(sql: string, params?: readonly unknown[]): Promise<{ changes: number; lastInsertRowid: number }> {
      const stmt = db.prepare(sql);
      try {
        const bind = (params ?? []).map(toBindValue);
        if (bind.length > 0) stmt.bind(bind);
        while (stmt.step()) {
          // Drain any returned rows so the statement completes.
        }
        return { changes: db.getRowsModified(), lastInsertRowid: 0 };
      } finally {
        stmt.free();
      }
    },

    async getAllAsync(sql: string, params?: readonly unknown[]): Promise<unknown[]> {
      const stmt = db.prepare(sql);
      try {
        const bind = (params ?? []).map(toBindValue);
        if (bind.length > 0) stmt.bind(bind);
        const rows: Record<string, unknown>[] = [];
        while (stmt.step()) {
          rows.push({ ...stmt.getAsObject() });
        }
        return rows;
      } finally {
        stmt.free();
      }
    },

    async getFirstAsync(sql: string, params?: readonly unknown[]): Promise<unknown | null> {
      const stmt = db.prepare(sql);
      try {
        const bind = (params ?? []).map(toBindValue);
        if (bind.length > 0) stmt.bind(bind);
        if (!stmt.step()) return null;
        return { ...stmt.getAsObject() };
      } finally {
        stmt.free();
      }
    },

    async withTransactionAsync<T>(fn: () => Promise<T>): Promise<T> {
      if (txDepth > 0) {
        throw new Error("SQLITE-TX-001: nested transactions are not supported");
      }
      txDepth += 1;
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
        txDepth -= 1;
      }
    },
  };

  return double;
}

export const createRnSqliteDouble = createRnSqliteDatabase;
export const makeRnSqliteDouble = createRnSqliteDatabase;
export const makeRnSqliteDatabase = createRnSqliteDatabase;
export const rnSqliteDouble = createRnSqliteDatabase;

// Convenience module matching RnSqliteModule, useful for driver construction tests.
export function createRnSqliteModule(double?: RnSqliteDatabase): RnSqliteModule {
  const db = double;
  return {
    openDatabaseAsync: async () => {
      if (db) return db;
      return createRnSqliteDatabase();
    },
  };
}
