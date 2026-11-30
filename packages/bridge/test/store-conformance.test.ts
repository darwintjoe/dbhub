import { describe, it, expect, beforeAll } from "vitest";
import { createRequire } from "node:module";
import { newDb } from "pg-mem";
import { DexieBridgeStore } from "../src/store";
import { MemoryBridgeStore } from "../src/memory-store";
import { SqliteStore } from "../src/sqlite-store";
import { NodeSqliteDriver } from "../src/sqlite-node";
import { BrowserSqliteDriver } from "../src/sqlite-browser";
import { ReactNativeSqliteDriver } from "../src/sqlite-react-native";
import { createRnSqliteDouble } from "./fixtures/rn-sqlite-double";
import { PostgresStore } from "../src/postgres-store";
import { NodePgDriver, type PgModuleLike } from "../src/postgres-node";
import type { BridgeStore } from "../src/store-interface";
import { ensureRealSchema, realPgConfig, truncateAll } from "./postgres-test-utils";

interface Adapter {
  name: string;
  create: () => BridgeStore | Promise<BridgeStore>;
  dispose?: (store: BridgeStore) => void | Promise<void>;
  reset?: (store: BridgeStore) => Promise<void>;
  available?: boolean;
  timeout?: number;
  /** pg-mem ignores SQL ROLLBACK, so it cannot prove the rollback case. */
  supportsRollback?: boolean;
}

function makeDexieStore() {
  return new DexieBridgeStore(`conformance-${Date.now()}-${Math.random()}`);
}

function makeMemoryStore() {
  return new MemoryBridgeStore();
}

function makeSqliteStore() {
  return new SqliteStore(new NodeSqliteDriver(":memory:"));
}

/** The SQLite adapter needs Node's built-in node:sqlite (Node >= 22). */
function sqliteAvailable(): boolean {
  try {
    const driver = new NodeSqliteDriver(":memory:");
    driver.close();
    return true;
  } catch {
    return false;
  }
}

/** The browser adapter needs the optional sql.js package (WASM). */
const nodeRequire = createRequire(import.meta.url);
function browserSqliteAvailable(): boolean {
  try {
    nodeRequire.resolve("sql.js");
    return true;
  } catch {
    return false;
  }
}

/** The RN double is backed by the optional sql.js package (WASM). */
function rnSqliteAvailable(): boolean {
  try {
    nodeRequire.resolve("sql.js");
    return true;
  } catch {
    return false;
  }
}

async function makeRnSqliteStore() {
  const db = await createRnSqliteDouble();
  return new SqliteStore(new ReactNativeSqliteDriver(db));
}

function makePgMemStore() {
  const db = newDb();
  const pgModule = db.adapters.createPg() as unknown as PgModuleLike;
  return new PostgresStore(new NodePgDriver({}, { pgModule }));
}

const DATABASE_URL = process.env.DATABASE_URL;
const REAL_DB_TIMEOUT = 30_000;
const REAL_DB_SCHEMA = "bridge_conformance";

beforeAll(async () => {
  if (DATABASE_URL) await ensureRealSchema(REAL_DB_SCHEMA);
});

const adapters: Adapter[] = [
  { name: "DexieBridgeStore", create: makeDexieStore },
  { name: "MemoryBridgeStore", create: makeMemoryStore },
  {
    name: "SqliteStore",
    create: makeSqliteStore,
    dispose: (store) => (store as SqliteStore).driver.close?.(),
    available: sqliteAvailable(),
  },
  {
    name: "SqliteStore (BrowserSqliteDriver)",
    create: async () => new SqliteStore(await BrowserSqliteDriver.create()),
    dispose: (store) => (store as SqliteStore).driver.close?.(),
    available: browserSqliteAvailable(),
  },
  {
    name: "SqliteStore (ReactNativeSqliteDriver)",
    create: makeRnSqliteStore,
    dispose: (store) => (store as SqliteStore).driver.close?.(),
    available: rnSqliteAvailable(),
  },
  {
    name: "PostgresStore (pg-mem)",
    create: makePgMemStore,
    dispose: async (store) => (store as PostgresStore).driver.close?.(),
    supportsRollback: false,
  },
  {
    name: "PostgresStore (DATABASE_URL)",
    create: () => new PostgresStore(new NodePgDriver(realPgConfig(REAL_DB_SCHEMA))),
    dispose: async (store) => (store as PostgresStore).driver.close?.(),
    reset: async (store) => truncateAll((store as PostgresStore).driver),
    available: !!DATABASE_URL,
    timeout: REAL_DB_TIMEOUT,
  },
];

for (const adapter of adapters) {
  const describeAdapter = adapter.available === false ? describe.skipIf(true) : describe;
  const timeout = adapter.timeout;

  describeAdapter(`store conformance: ${adapter.name}`, () => {
    async function withStore(fn: (store: BridgeStore) => Promise<void>): Promise<void> {
      const store = await adapter.create();
      try {
        await store.open?.();
        await adapter.reset?.(store);
        await fn(store);
      } finally {
        await adapter.dispose?.(store);
      }
    }

    it(
      "meta get/set/delete",
      async () => {
        await withStore(async (store) => {
          await store.meta.set("k", "v");
          expect(await store.meta.get("k")).toBe("v");
          await store.meta.delete("k");
          expect(await store.meta.get("k")).toBeNull();
        });
      },
      timeout,
    );

    it(
      "bundles put/get/update/delete/toArray/byDevice",
      async () => {
        await withStore(async (store) => {
          const row: any = { bundleId: "b1", deviceId: "d1", bundleHash: "h1" };
          await store.bundles.put(row);
          expect((await store.bundles.get("b1"))?.bundleId).toBe("b1");
          await store.bundles.update("b1", { status: "accepted" } as any);
          expect((await store.bundles.get("b1"))?.status).toBe("accepted");
          expect((await store.bundles.byDevice("d1")).map((r) => r.bundleId)).toEqual(["b1"]);
          expect((await store.bundles.toArray()).map((r) => r.bundleId)).toEqual(["b1"]);
          await store.bundles.delete("b1");
          expect(await store.bundles.get("b1")).toBeUndefined();
        });
      },
      timeout,
    );

    it(
      "outbox put/get/update/delete/toArray/byStatus/byDevice",
      async () => {
        await withStore(async (store) => {
          await store.bundles.put({ bundleId: "b1", deviceId: "d1" } as any);
          const row: any = { bundleId: "b1", status: "pending", attempts: 0, localSeq: 1 };
          await store.outbox.put(row);
          expect((await store.outbox.get("b1"))?.status).toBe("pending");
          await store.outbox.update("b1", { status: "done" });
          expect((await store.outbox.get("b1"))?.status).toBe("done");
          expect((await store.outbox.byStatus(["done"])).map((r) => r.bundleId)).toEqual(["b1"]);
          expect((await store.outbox.byDevice("d1")).map((r) => r.bundleId)).toEqual(["b1"]);
          expect((await store.outbox.toArray()).map((r) => r.bundleId)).toEqual(["b1"]);
          await store.outbox.delete("b1");
          expect(await store.outbox.get("b1")).toBeUndefined();
        });
      },
      timeout,
    );

    it(
      "captures get/put/byBundleId",
      async () => {
        await withStore(async (store) => {
          const row: any = { captureId: "c1", eventId: "e1", bundleId: "b1" };
          await store.captures.put(row);
          expect((await store.captures.get("c1"))?.eventId).toBe("e1");
          expect((await store.captures.byBundleId("b1")).map((r) => r.captureId)).toEqual(["c1"]);
        });
      },
      timeout,
    );

    it(
      "events put",
      async () => {
        await withStore(async (store) => {
          await store.events.put({
            eventId: "e1",
            bundleId: "b1",
            type: "t",
            schemaVersion: 1,
            occurredAt: null,
            data: null,
            acceptedSeq: 1,
          } as any);
        });
      },
      timeout,
    );

    it(
      "numberBlocks put/update/toArray/byStatus",
      async () => {
        await withStore(async (store) => {
          const row: any = { blockId: "blk1", status: "active" };
          await store.numberBlocks.put(row);
          await store.numberBlocks.update("blk1", { status: "done" });
          expect((await store.numberBlocks.byStatus("done")).map((r) => r.blockId)).toEqual(["blk1"]);
          expect((await store.numberBlocks.toArray()).map((r) => r.blockId)).toEqual(["blk1"]);
        });
      },
      timeout,
    );

    it(
      "consumedNumbers get/put/byBlockId",
      async () => {
        await withStore(async (store) => {
          const row: any = { idempotencyKey: "k1", blockId: "blk1", number: 5 };
          await store.consumedNumbers.put(row);
          expect((await store.consumedNumbers.get("k1"))?.number).toBe(5);
          expect((await store.consumedNumbers.byBlockId("blk1")).map((r) => r.idempotencyKey)).toEqual(["k1"]);
        });
      },
      timeout,
    );

    const rollbackIt = adapter.supportsRollback === false ? it.skipIf(true) : it;
    const rollbackTitle =
      adapter.supportsRollback === false
        ? "transaction rolls back on throw (SKIPPED: pg-mem ignores ROLLBACK; needs DATABASE_URL)"
        : "transaction rolls back on throw";
    rollbackIt(
      rollbackTitle,
      async () => {
        await withStore(async (store) => {
          await store.meta.set("k", "before");
          await expect(
            store.transaction(["meta"], async () => {
              await store.meta.set("k", "after");
              throw new Error("boom");
            }),
          ).rejects.toThrow("boom");
          expect(await store.meta.get("k")).toBe("before");
        });
      },
      timeout,
    );
  });
}
