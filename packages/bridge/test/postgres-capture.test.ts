import { describe, it, expect, beforeAll } from "vitest";
import { newDb } from "pg-mem";
import { Bridge } from "../src/bridge";
import { MemoryTokenStore } from "../src/token-store";
import { PostgresStore } from "../src/postgres-store";
import { NodePgDriver, type PgModuleLike } from "../src/postgres-node";
import { PostgresPollingCapture } from "../src/capture/postgres-polling";
import type { BridgeEventInput } from "../src/types";
import { ensureRealSchema, realPgConfig } from "./postgres-test-utils";

const DATABASE_URL = process.env.DATABASE_URL;
const REAL_DB_SCHEMA = "bridge_capture";

beforeAll(async () => {
  if (DATABASE_URL) await ensureRealSchema(REAL_DB_SCHEMA);
});

interface Harness {
  bridge: Bridge;
  store: PostgresStore;
  driver: NodePgDriver;
  appended: BridgeEventInput[];
}

async function makeHarness(driver: NodePgDriver): Promise<Harness> {
  const store = new PostgresStore(driver);
  await store.open();
  await driver.query(
    `CREATE TABLE IF NOT EXISTS "app_changes" ("id" INTEGER PRIMARY KEY, "type" TEXT, "payload" JSONB)`,
  );
  await driver.query(`DELETE FROM "app_changes"`);

  const bridge = new Bridge(
    {
      hubUrl: "http://hub",
      ledgerStreamId: "capture",
      companyId: "cmp_1",
      deviceId: "dev_1",
      deviceToken: "tok",
    },
    { tokenStore: new MemoryTokenStore(), store },
  );
  await bridge.init();

  const appended: BridgeEventInput[] = [];
  const realAppend = bridge.append.bind(bridge);
  (bridge as any).append = async (input: BridgeEventInput) => {
    appended.push(input);
    return realAppend(input);
  };
  return { bridge, store, driver, appended };
}

async function seed(driver: NodePgDriver, from: number, to: number): Promise<void> {
  for (let id = from; id <= to; id++) {
    await driver.query(`INSERT INTO "app_changes" ("id", "type", "payload") VALUES ($1, $2, $3)`, [
      id,
      "sale.created",
      JSON.stringify({ n: id }),
    ]);
  }
}

function makeCapture(h: Harness, batchSize = 2): PostgresPollingCapture {
  return new PostgresPollingCapture({
    bridge: h.bridge,
    driver: h.driver,
    table: "app_changes",
    cursorColumn: "id",
    batchSize,
    mapper: (row) => ({ type: String(row.type), payload: row.payload }),
    captureId: (row) => `change:${String(row.id)}`,
  });
}

async function runCaptureScenario(driver: NodePgDriver): Promise<void> {
  const h = await makeHarness(driver);

  try {
    await seed(driver, 1, 3);
    const capture = makeCapture(h);
    expect(await capture.pollOnce()).toBe(2);
    expect(await capture.pollOnce()).toBe(1);
    expect(h.appended.map((e) => e.captureId)).toEqual([
      "change:1",
      "change:2",
      "change:3",
    ]);
    expect(await h.store.meta.get("captureCursor:app_changes")).toBe("3");

    // Restart: a fresh capture instance resumes from the persisted cursor.
    await seed(driver, 4, 5);
    const restarted = makeCapture(h, 10);
    expect(await restarted.pollOnce()).toBe(2);
    expect(h.appended.map((e) => e.captureId)).toEqual([
      "change:1",
      "change:2",
      "change:3",
      "change:4",
      "change:5",
    ]);
    expect(await h.store.meta.get("captureCursor:app_changes")).toBe("5");

    // One append per row: the SDK store holds exactly five captures.
    for (let id = 1; id <= 5; id++) {
      expect(await h.store.captures.get(`change:${id}`)).toBeDefined();
    }

    // Replay from an old cursor: stable captureIds make append deduplicate.
    await h.store.meta.set("captureCursor:app_changes", "0");
    const replay = makeCapture(h, 10);
    expect(await replay.pollOnce()).toBe(5);
    expect((await h.store.bundles.toArray()).length).toBe(5);
    expect(h.appended.length).toBe(10);
  } finally {
    await driver.close();
  }
}

describe("postgres polling capture", () => {
  it("appends once per row, persists cursor, resumes without duplicates (pg-mem)", async () => {
    const db = newDb();
    const driver = new NodePgDriver({}, { pgModule: db.adapters.createPg() as unknown as PgModuleLike });
    await runCaptureScenario(driver);
  });
});

describe.skipIf(!DATABASE_URL)("postgres polling capture: real database", () => {
  it("appends once per row, persists cursor, resumes without duplicates", async () => {
    const driver = new NodePgDriver(realPgConfig(REAL_DB_SCHEMA));
    await runCaptureScenario(driver);
  }, 30_000);
});
