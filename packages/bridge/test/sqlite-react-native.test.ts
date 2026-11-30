import { describe, it, expect } from "vitest";
import {
  ReactNativeSqliteDriver,
  RnSqliteUnavailableError,
  type RnSqliteDatabase,
} from "../src/sqlite-react-native";
import { createRnSqliteDouble } from "./fixtures/rn-sqlite-double";

describe("react native sqlite driver", () => {
  it("binds strings, numbers, null and JSON text", async () => {
    const db = await createRnSqliteDouble();
    const driver = new ReactNativeSqliteDriver(db);
    try {
      await driver.exec("CREATE TABLE t (s TEXT, n INTEGER, nul TEXT, j TEXT)");
      const payload = { amount: 100, tags: ["a", "b"] };
      await driver.prepare("INSERT INTO t (s, n, nul, j) VALUES (?, ?, ?, ?)").run("hello", 42, null, JSON.stringify(payload));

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
    const db = await createRnSqliteDouble();
    const driver = new ReactNativeSqliteDriver(db);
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

  it("rejects nested transactions", async () => {
    const db = await createRnSqliteDouble();
    const driver = new ReactNativeSqliteDriver(db);
    try {
      await driver.exec("CREATE TABLE t (a TEXT PRIMARY KEY)");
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

  it("rolls back a failed transaction", async () => {
    const db = await createRnSqliteDouble();
    const driver = new ReactNativeSqliteDriver(db);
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
    const db = await createRnSqliteDouble();
    const driver = new ReactNativeSqliteDriver(db);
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

  it("honors an injected database", async () => {
    const db = await createRnSqliteDouble();
    const driver = new ReactNativeSqliteDriver(db);
    try {
      await driver.exec("CREATE TABLE t (a TEXT)");
      await driver.prepare("INSERT INTO t (a) VALUES (?)").run("x");
      const rows = await db.getAllAsync("SELECT a FROM t", []);
      expect(rows).toEqual([{ a: "x" }]);
    } finally {
      driver.close();
    }
  });

  it("surfaces SQLITE-RN-UNAVAILABLE when the module cannot be loaded", async () => {
    const failingModule = {
      openDatabaseAsync: async () => {
        throw new Error("module missing");
      },
    };
    const driver = new ReactNativeSqliteDriver({ databaseName: "x", module: failingModule });
    await expect(driver.exec("SELECT 1")).rejects.toThrow(/SQLITE-RN-UNAVAILABLE/);
    await expect(driver.exec("SELECT 1")).rejects.toBeInstanceOf(RnSqliteUnavailableError);
    expect(new RnSqliteUnavailableError("x").code).toBe("SQLITE-RN-UNAVAILABLE");
  });

  it("surfaces SQLITE-RN-UNAVAILABLE when no database is injected and no name is given", async () => {
    const driver = new ReactNativeSqliteDriver();
    await expect(driver.exec("SELECT 1")).rejects.toThrow(/SQLITE-RN-UNAVAILABLE/);
  });

  it("converts bigint parameters safely", async () => {
    const db = await createRnSqliteDouble();
    const driver = new ReactNativeSqliteDriver(db);
    try {
      await driver.exec("CREATE TABLE t (a TEXT, b INTEGER)");
      const big = BigInt(9007199254740991);
      const tooBig = BigInt("999999999999999999999");
      await driver.prepare("INSERT INTO t (a, b) VALUES (?, ?)").run("ok", big);
      // Bind bigint in a text column to confirm string fallback path.
      await driver.exec("CREATE TABLE t2 (a TEXT)");
      await driver.prepare("INSERT INTO t2 (a) VALUES (?)").run(tooBig as any);
      const row = (await driver.prepare("SELECT a FROM t2").get()) as Record<string, unknown>;
      expect(row.a).toBe(tooBig.toString());
    } finally {
      driver.close();
    }
  });
});
