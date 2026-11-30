import { describe, it, expect, beforeAll } from "vitest";
import { newDb } from "pg-mem";
import { Bridge } from "../src/bridge";
import { MemoryTokenStore } from "../src/token-store";
import { Transport } from "../src/transport";
import { chainHashAsync } from "../src/hashing";
import { PostgresStore } from "../src/postgres-store";
import { NodePgDriver, type PgModuleLike } from "../src/postgres-node";
import type { BridgeStore } from "../src/store-interface";
import { ensureRealSchema, realPgConfig, truncateAll } from "./postgres-test-utils";

const DATABASE_URL = process.env.DATABASE_URL;
const REAL_DB_SCHEMA = "bridge_e2e";

beforeAll(async () => {
  if (DATABASE_URL) await ensureRealSchema(REAL_DB_SCHEMA);
});
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY;

function makeFetch(handler: (url: string, init?: any) => any) {
  return async (url: string, init?: any) => {
    const result = await handler(url, init);
    if (result?.throw) throw new Error(result.throw);
    return new Response(JSON.stringify(result.body ?? {}), {
      status: result.status ?? 200,
      headers: { "Content-Type": "application/json" },
    });
  };
}

async function bundlesInChainOrder(store: BridgeStore, deviceId: string) {
  const outbox = await store.outbox.byDevice(deviceId);
  outbox.sort((a, b) => (a.localSeq ?? 0) - (b.localSeq ?? 0));
  const ordered: Awaited<ReturnType<BridgeStore["bundles"]["get"]>>[] = [];
  for (const row of outbox) {
    const bundle = await store.bundles.get(row.bundleId);
    if (bundle) ordered.push(bundle);
  }
  return ordered;
}

async function runScenario(store: PostgresStore): Promise<void> {
  await store.open();

  // Offline phase: appends persist while the Hub is unreachable.
  const offlineFetch = makeFetch(async () => ({ throw: "offline" }));
  const bridge = new Bridge(
    {
      hubUrl: "http://hub",
      ledgerStreamId: "sales",
      companyId: "cmp_1",
      deviceId: "dev_1",
      deviceToken: "tok",
    },
    { tokenStore: new MemoryTokenStore(), store },
  );
  (bridge as any).transport = new Transport({
    baseUrl: "http://hub",
    getToken: async () => "tok",
    fetchImpl: offlineFetch,
  });
  await bridge.init();

  await bridge.append({ type: "sale.created", payload: { n: 1 } });
  await bridge.append({ type: "sale.created", payload: { n: 2 } });
  await bridge.append({ type: "sale.created", payload: { n: 3 } });

  const pending = await store.outbox.byStatus(["pending"]);
  expect(pending.length).toBe(3);
  expect(pending.map((r) => r.localSeq)).toEqual([1, 2, 3]);

  const local = await bundlesInChainOrder(store, "dev_1");
  expect(local.length).toBe(3);
  expect(local[0].devicePrevHash).toBeNull();
  expect(local[1].devicePrevHash).toBe(local[0].bundleHash);
  expect(local[2].devicePrevHash).toBe(local[1].bundleHash);

  // Online phase: the Hub accepts the three bundles.
  const pushed: any[] = [];
  const onlineFetch = makeFetch(async (url, init) => {
    if (url.endsWith("/api/v1/status")) {
      return {
        body: {
          companyId: "cmp_1",
          chain: { latestAcceptedSeq: 0, latestHubSeq: 0, latestChainHash: null },
          counts: {},
        },
      };
    }
    if (url.endsWith("/api/v1/relay/bundles")) {
      const body = JSON.parse(String(init?.body ?? "{}"));
      pushed.push(body);
      return { body: { status: "accepted", hubSeq: pushed.length, chainHash: `h-${body.bundleId}` } };
    }
    return { status: 404, body: {} };
  });
  (bridge as any).transport = new Transport({
    baseUrl: "http://hub",
    getToken: async () => "tok",
    fetchImpl: onlineFetch,
  });

  await bridge.sync();
  expect(pushed.length).toBe(3);
  expect((await store.outbox.byStatus(["pending"])).length).toBe(0);
  expect((await store.outbox.byStatus(["done"])).length).toBe(3);

  // Pull phase: the Hub returns the same three bundles.
  const pulledBundles: any[] = [];
  let prevChain: string | null = null;
  for (let i = 0; i < local.length; i++) {
    const b = local[i];
    const chainHash = await chainHashAsync(prevChain, b.bundleHash);
    pulledBundles.push({
      acceptedSeq: i + 1,
      hubSeq: i + 1,
      bundleId: b.bundleId,
      deviceId: b.deviceId,
      devicePrevHash: b.devicePrevHash,
      payloadHash: b.payloadHash,
      bundleHash: b.bundleHash,
      chainPrevHash: prevChain,
      chainHash,
      createdAt: b.createdAt,
      payload: b.payload,
    });
    prevChain = chainHash;
  }

  const pullFetch = makeFetch(async (url) => {
    if (url.endsWith("/api/v1/status")) {
      return {
        body: {
          companyId: "cmp_1",
          chain: { latestAcceptedSeq: 3, latestHubSeq: 3, latestChainHash: prevChain },
          counts: {},
        },
      };
    }
    if (url.includes("/api/v1/pull")) {
      return { body: { bundles: pulledBundles, nextSince: pulledBundles.length } };
    }
    if (url.endsWith("/api/v1/manifest")) {
      return {
        body: {
          manifestId: "m",
          companyId: "cmp_1",
          ledgerStreamId: "sales",
          replicaId: "hub",
          replicaType: "hub",
          latestBundleId: pulledBundles[2].bundleId,
          latestBundleHash: pulledBundles[2].bundleHash,
          latestHubSeq: 3,
          latestChainHash: prevChain,
          latestAcceptedSeq: 3,
          latestSnapshotId: null,
          latestClosedPeriod: null,
          schemaVersion: 1,
          bundleFormatVersion: 1,
          updatedAt: new Date().toISOString(),
        },
      };
    }
    return { status: 404, body: {} };
  });
  (bridge as any).transport = new Transport({
    baseUrl: "http://hub",
    getToken: async () => "tok",
    fetchImpl: pullFetch,
  });

  const pulled = await bridge.pull(0);
  expect(pulled.length).toBe(3);
  const forDevice = pulled.filter((b) => b.deviceId === "dev_1").sort((a, b) => a.acceptedSeq - b.acceptedSeq);
  expect(forDevice[0].devicePrevHash).toBeNull();
  expect(forDevice[1].devicePrevHash).toBe(forDevice[0].bundleHash);
  expect(forDevice[2].devicePrevHash).toBe(forDevice[1].bundleHash);

  const rebuilt = await bridge.rebuild();
  expect(rebuilt.ok).toBe(true);
  expect(rebuilt.errors).toEqual([]);
  expect(rebuilt.manifest).toBeTruthy();
  expect(rebuilt.bundles).toBe(3);
}

describe("postgres store end-to-end", () => {
  it("append 3 offline -> sync -> pull -> rebuild ok with manifest (pg-mem)", async () => {
    const db = newDb();
    const driver = new NodePgDriver({}, { pgModule: db.adapters.createPg() as unknown as PgModuleLike });
    const store = new PostgresStore(driver);
    try {
      await runScenario(store);
    } finally {
      await driver.close();
    }
  });
});

describe.skipIf(!DATABASE_URL)("postgres store: real database", () => {
  it("append -> sync -> pull -> rebuild with per-device chain", async () => {
    const driver = new NodePgDriver(realPgConfig(REAL_DB_SCHEMA));
    const store = new PostgresStore(driver);
    try {
      await store.open();
      await truncateAll(driver);
      await runScenario(store);
    } finally {
      await driver.close();
    }
  }, 30_000);
});

describe.skipIf(!SUPABASE_URL || !SUPABASE_ANON_KEY)("supabase realtime: real connection", () => {
  it("starts and stops a realtime subscription", async () => {
    // Configured credentials come only from the environment; nothing is stored.
    const { SupabaseRealtimeCapture } = await import("../src/capture/supabase-realtime");
    const { MemoryBridgeStore } = await import("../src/memory-store");
    const { MemoryTokenStore } = await import("../src/token-store");
    const { Bridge } = await import("../src/bridge");

    const bridge = new Bridge(
      {
        hubUrl: "http://hub",
        ledgerStreamId: "supabase-smoke",
        companyId: "cmp_1",
        deviceId: "dev_1",
        deviceToken: "tok",
      },
      { store: new MemoryBridgeStore(), tokenStore: new MemoryTokenStore() },
    );
    const capture = new SupabaseRealtimeCapture({
      bridge,
      table: "app_changes",
      url: SUPABASE_URL,
      anonKey: SUPABASE_ANON_KEY,
      mapper: () => null,
    });
    await capture.start();
    capture.stop();
  });
});
