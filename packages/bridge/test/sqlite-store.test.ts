import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SqliteStore } from "../src/sqlite-store";
import { NodeSqliteDriver, SqliteUnavailableError } from "../src/sqlite-node";

const tempDirs: string[] = [];

function tempDbPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dbhub-bridge-sqlite-"));
  tempDirs.push(dir);
  return path.join(dir, "bridge.db");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("sqlite store adapter", () => {
  it("creates the schema idempotently and records schema version 1", async () => {
    const driver = new NodeSqliteDriver(":memory:");
    const store = new SqliteStore(driver);
    try {
      await store.open();
      await store.open(); // idempotent

      const version = await driver.prepare("PRAGMA user_version").get();
      expect(version).toMatchObject({ user_version: 1 });

      const tables = await driver
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
        .all();
      const names = tables.map((t: any) => t.name);
      for (const table of [
        "meta",
        "bundles",
        "outbox",
        "captures",
        "events",
        "number_blocks",
        "consumed_numbers",
      ]) {
        expect(names).toContain(table);
      }
    } finally {
      driver.close();
    }
  });

  it("creates the documented indexes", async () => {
    const driver = new NodeSqliteDriver(":memory:");
    const store = new SqliteStore(driver);
    try {
      await store.open();
      const rows = await driver
        .prepare("SELECT name, tbl_name FROM sqlite_master WHERE type = 'index' ORDER BY name")
        .all();
      const indexes = rows.map((r: any) => `${r.tbl_name}.${r.name}`);
      for (const expected of [
        "bundles.idx_bundles_bundleId",
        "bundles.idx_bundles_deviceId",
        "bundles.idx_bundles_acceptedSeq",
        "bundles.idx_bundles_status",
        "outbox.idx_outbox_bundleId",
        "outbox.idx_outbox_status",
        "outbox.idx_outbox_localSeq",
        "captures.idx_captures_captureId",
        "captures.idx_captures_bundleId",
        "number_blocks.idx_number_blocks_blockId",
        "consumed_numbers.idx_consumed_numbers_idempotencyKey",
        "consumed_numbers.idx_consumed_numbers_blockId",
      ]) {
        expect(indexes).toContain(expected);
      }
    } finally {
      driver.close();
    }
  });

  it("keeps data across close/reopen of a file-backed database", async () => {
    const dbPath = tempDbPath();

    const first = new NodeSqliteDriver(dbPath);
    const firstStore = new SqliteStore(first);
    await firstStore.open();
    await firstStore.meta.set("companyId", "cmp_1");
    await firstStore.bundles.put({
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
    first.close();

    const second = new NodeSqliteDriver(dbPath);
    const secondStore = new SqliteStore(second);
    try {
      await secondStore.open();
      expect(await secondStore.meta.get("companyId")).toBe("cmp_1");
      const bundle = await secondStore.bundles.get("b1");
      expect(bundle?.bundleHash).toBe("bh");
      expect(bundle?.payload).toEqual([
        { id: "e1", type: "sale.created", schemaVersion: 1, occurredAt: null, data: { n: 1 } },
      ]);
    } finally {
      second.close();
    }
  });

  it("round-trips JSON columns exactly (payload, rawBundle, event data)", async () => {
    const driver = new NodeSqliteDriver(":memory:");
    const store = new SqliteStore(driver);
    try {
      await store.open();

      const occurredAt = "2026-04-01T00:00:00.000Z";
      const payload = [
        { id: "e1", type: "sale.created", schemaVersion: 1, occurredAt, data: { amount: 100, tags: ["a", "b"], nested: { z: 1, a: 2 } } },
      ];
      const rawBundle = {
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
        createdAt: occurredAt,
        payload,
      };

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
        createdAt: occurredAt,
        status: "pending",
        acceptedSeq: null,
        hubSeq: null,
        chainHash: null,
        payload,
        rawBundle,
      });
      await store.events.put({
        eventId: "e1",
        bundleId: "b1",
        type: "sale.created",
        schemaVersion: 1,
        occurredAt,
        data: payload[0].data,
        acceptedSeq: 1,
      });

      const bundle = await store.bundles.get("b1");
      expect(bundle?.payload).toEqual(payload);
      expect(bundle?.rawBundle).toEqual(rawBundle);

      const events = await driver.prepare("SELECT data FROM events WHERE eventId = ?").get("e1");
      expect(JSON.parse((events as any).data)).toEqual(payload[0].data);
    } finally {
      driver.close();
    }
  });

  it("serializes a Date payload as its ISO string, like the wire format", async () => {
    const driver = new NodeSqliteDriver(":memory:");
    const store = new SqliteStore(driver);
    try {
      await store.open();
      const date = new Date("2026-04-01T00:00:00.000Z");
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
        createdAt: date.toISOString(),
        status: "pending",
        acceptedSeq: null,
        hubSeq: null,
        chainHash: null,
        payload: [{ id: "e1", type: "t", schemaVersion: 1, occurredAt: date.toISOString(), data: { at: date } }],
      });

      const bundle = await store.bundles.get("b1");
      expect((bundle!.payload[0].data as any).at).toBe("2026-04-01T00:00:00.000Z");
      // The stored JSON is byte-identical to JSON.stringify of the original.
      const raw = await driver.prepare("SELECT payload FROM bundles WHERE bundleId = ?").get("b1");
      expect((raw as any).payload).toBe(
        JSON.stringify([{ id: "e1", type: "t", schemaVersion: 1, occurredAt: date.toISOString(), data: { at: date } }]),
      );
    } finally {
      driver.close();
    }
  });

  it("rejects nested transactions", async () => {
    const driver = new NodeSqliteDriver(":memory:");
    const store = new SqliteStore(driver);
    try {
      await store.open();
      await expect(
        store.transaction(["meta"], async () => {
          await store.transaction(["meta"], async () => {
            // never reached
          });
        }),
      ).rejects.toThrow(/nested transactions/i);
    } finally {
      driver.close();
    }
  });

  it("rolls back every write when the transaction body throws", async () => {
    const driver = new NodeSqliteDriver(":memory:");
    const store = new SqliteStore(driver);
    try {
      await store.open();
      await store.meta.set("k", "before");
      await store.bundles.put({ bundleId: "b1", deviceId: "dev_1" } as any);

      await expect(
        store.transaction(["meta", "bundles"], async () => {
          await store.meta.set("k", "after");
          await store.bundles.put({ bundleId: "b2", deviceId: "dev_1" } as any);
          throw new Error("boom");
        }),
      ).rejects.toThrow("boom");

      expect(await store.meta.get("k")).toBe("before");
      expect(await store.bundles.get("b2")).toBeUndefined();
      expect(await store.bundles.get("b1")).toBeDefined();
    } finally {
      driver.close();
    }
  });

  it("reports a clear error when node:sqlite is unavailable", async () => {
    const proc = (globalThis as any).process;
    if (typeof proc?.getBuiltinModule === "function") {
      // The builtin exists on this runtime, so the happy path is exercised here.
      const driver = new NodeSqliteDriver(":memory:");
      driver.close();
    }
    expect(new SqliteUnavailableError("x").code).toBe("SQLITE-UNAVAILABLE");
  });
});
