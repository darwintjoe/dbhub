import { describe, it, expect } from "vitest";
import {
  BrowserSqliteDriver,
  SqliteWasmUnavailableError,
  type SqlJsModule,
} from "../src/sqlite-browser";
import { SqliteStore } from "../src/sqlite-store";

async function initSqlJsModule(): Promise<SqlJsModule> {
  const imported = (await import("sql.js")) as unknown as {
    default?: (config?: Record<string, unknown>) => Promise<SqlJsModule>;
  };
  const init = imported.default;
  if (!init) throw new Error("sql.js init function not found");
  return init();
}

describe("browser sqlite driver", () => {
  it("exports database bytes and restores them into a second driver", async () => {
    const driver = await BrowserSqliteDriver.create();
    const store = new SqliteStore(driver);
    try {
      await store.open();
      await store.meta.set("companyId", "cmp_1");
      await store.bundles.put({
        bundleId: "b1",
        companyId: "cmp_1",
        ledgerStreamId: "sales",
        deviceId: "dev_1",
        userId: "u1",
        period: "2026-04",
        devicePrevHash: null,
        payloadHash: "ph",
        bundleHash: "bh",
        eventCount: 1,
        schemaVersion: 1,
        bundleFormatVersion: 1,
        createdAt: "2026-04-01T00:00:00.000Z",
        status: "pending",
        acceptedSeq: null,
        hubSeq: null,
        chainHash: null,
        payload: [{ id: "e1", type: "sale.created", schemaVersion: 1, occurredAt: null, data: { n: 1 } }],
      });

      const bytes = driver.export();
      expect(bytes).toBeInstanceOf(Uint8Array);
      expect(bytes.length).toBeGreaterThan(0);

      // The host app persists those bytes and restores them later.
      const restoredDriver = await BrowserSqliteDriver.create({ initialBytes: bytes });
      const restoredStore = new SqliteStore(restoredDriver);
      try {
        await restoredStore.open();
        expect(await restoredStore.meta.get("companyId")).toBe("cmp_1");
        const bundle = await restoredStore.bundles.get("b1");
        expect(bundle?.bundleHash).toBe("bh");
        expect(bundle?.payload).toEqual([
          { id: "e1", type: "sale.created", schemaVersion: 1, occurredAt: null, data: { n: 1 } },
        ]);
      } finally {
        restoredDriver.close();
      }
    } finally {
      driver.close();
    }
  });

  it("accepts an injected, already-initialized sql.js module", async () => {
    const module = await initSqlJsModule();
    const driver = new BrowserSqliteDriver({ module });
    try {
      await driver.exec("CREATE TABLE t (a TEXT PRIMARY KEY)");
      await driver.prepare("INSERT INTO t (a) VALUES (?)").run("x");
      const row = await driver.prepare("SELECT a FROM t WHERE a = ?").get("x");
      expect(row).toEqual({ a: "x" });
    } finally {
      driver.close();
    }
  });

  it("binds strings, numbers, null and JSON text", async () => {
    const driver = await BrowserSqliteDriver.create();
    try {
      await driver.exec("CREATE TABLE t (s TEXT, n INTEGER, nul TEXT, j TEXT)");
      const payload = { amount: 100, tags: ["a", "b"] };
      await driver
        .prepare("INSERT INTO t (s, n, nul, j) VALUES (?, ?, ?, ?)")
        .run("hello", 42, null, JSON.stringify(payload));

      const row = (await driver.prepare("SELECT s, n, nul, j FROM t").get()) as Record<string, unknown>;
      expect(row.s).toBe("hello");
      expect(row.n).toBe(42);
      expect(row.nul).toBeNull();
      expect(JSON.parse(String(row.j))).toEqual(payload);
    } finally {
      driver.close();
    }
  });

  it("returns undefined for a missing row and plain objects for hits", async () => {
    const driver = await BrowserSqliteDriver.create();
    try {
      await driver.exec("CREATE TABLE t (a TEXT PRIMARY KEY, b INTEGER)");
      await driver.prepare("INSERT INTO t (a, b) VALUES (?, ?)").run("x", 1);
      expect(await driver.prepare("SELECT * FROM t WHERE a = ?").get("zz")).toBeUndefined();
      const rows = await driver.prepare("SELECT * FROM t").all();
      expect(rows).toEqual([{ a: "x", b: 1 }]);
      expect(Object.getPrototypeOf(rows[0] as object)).toBe(Object.prototype);
    } finally {
      driver.close();
    }
  });

  it("rolls back a failed transaction", async () => {
    const driver = await BrowserSqliteDriver.create();
    try {
      await driver.exec("CREATE TABLE t (a TEXT PRIMARY KEY)");
      await driver.prepare("INSERT INTO t (a) VALUES (?)").run("before");
      await expect(
        driver.transaction(async () => {
          await driver.prepare("INSERT INTO t (a) VALUES (?)").run("after");
          throw new Error("boom");
        }),
      ).rejects.toThrow("boom");
      const rows = await driver.prepare("SELECT a FROM t").all();
      expect(rows).toEqual([{ a: "before" }]);
    } finally {
      driver.close();
    }
  });

  it("commits a successful transaction", async () => {
    const driver = await BrowserSqliteDriver.create();
    try {
      await driver.exec("CREATE TABLE t (a TEXT PRIMARY KEY)");
      await driver.transaction(async () => {
        await driver.prepare("INSERT INTO t (a) VALUES (?)").run("kept");
      });
      expect(await driver.prepare("SELECT a FROM t").all()).toEqual([{ a: "kept" }]);
    } finally {
      driver.close();
    }
  });

  it("rejects nested transactions", async () => {
    const driver = await BrowserSqliteDriver.create();
    try {
      await expect(
        driver.transaction(async () => {
          await driver.transaction(async () => {
            // never reached
          });
        }),
      ).rejects.toThrow(/nested transactions/i);
    } finally {
      driver.close();
    }
  });

  it("reports SQLITE-WASM-UNAVAILABLE when the WASM cannot be started", async () => {
    // sql.js caches its init promise per module instance, so the failure is
    // injected at the module boundary instead of re-running a broken init.
    const driver = new BrowserSqliteDriver({
      module: {
        Database: class {
          constructor() {
            throw new Error("wasm missing");
          }
        },
      } as unknown as SqlJsModule,
    });
    await expect(driver.ready()).rejects.toThrow(/SQLITE-WASM-UNAVAILABLE/);
    await expect(driver.ready()).rejects.toBeInstanceOf(SqliteWasmUnavailableError);
    expect(new SqliteWasmUnavailableError("x").code).toBe("SQLITE-WASM-UNAVAILABLE");
  });

  it("refuses to export before initialization", () => {
    const driver = new BrowserSqliteDriver();
    expect(() => driver.export()).toThrow(/not initialized/i);
  });
});
