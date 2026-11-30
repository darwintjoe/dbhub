import { describe, it, expect } from "vitest";
import { Bridge } from "../src/bridge";
import { MemoryTokenStore } from "../src/token-store";
import { Transport } from "../src/transport";
import { setMeta } from "../src/store";
import { SqliteStore } from "../src/sqlite-store";
import { NodeSqliteDriver } from "../src/sqlite-node";
import { chainHashAsync } from "../src/hashing";
import type { BridgeStore } from "../src/store-interface";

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

/**
 * Bundles of one device in per-device chain order. The outbox localSeq column
 * is the append order; SQLite row order is not a contract, so chain order is
 * reconstructed from localSeq.
 */
async function bundlesInChainOrder(store: BridgeStore, deviceId: string) {
  const outbox = await store.outbox.byDevice(deviceId);
  outbox.sort((a, b) => (a.localSeq ?? 0) - (b.localSeq ?? 0));
  const ordered = [];
  for (const row of outbox) {
    const bundle = await store.bundles.get(row.bundleId);
    if (bundle) ordered.push(bundle);
  }
  return ordered;
}

describe("sqlite store end-to-end", () => {
  it("append 3 offline -> sync -> pull -> rebuild ok with manifest", async () => {
    const driver = new NodeSqliteDriver(":memory:");
    const store = new SqliteStore(driver);

    try {
      // Offline phase: the Hub is unreachable, appends must still persist.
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

      // Everything is queued locally, in per-device chain order.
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

      // The Hub hands the same three bundles back on pull.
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
      const lastChainHash = prevChain;

      const pullFetch = makeFetch(async (url) => {
        if (url.endsWith("/api/v1/status")) {
          return {
            body: {
              companyId: "cmp_1",
              chain: { latestAcceptedSeq: 3, latestHubSeq: 3, latestChainHash: lastChainHash },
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
              latestChainHash: lastChainHash,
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

      // Per-device chain order survives the round trip through SQLite.
      const pulledForDevice = pulled.filter((b) => b.deviceId === "dev_1").sort((a, b) => a.acceptedSeq - b.acceptedSeq);
      expect(pulledForDevice.length).toBe(3);
      expect(pulledForDevice[0].devicePrevHash).toBeNull();
      expect(pulledForDevice[1].devicePrevHash).toBe(pulledForDevice[0].bundleHash);
      expect(pulledForDevice[2].devicePrevHash).toBe(pulledForDevice[1].bundleHash);

      const rebuilt = await bridge.rebuild();
      expect(rebuilt.ok).toBe(true);
      expect(rebuilt.errors).toEqual([]);
      expect(rebuilt.manifest).toBeTruthy();
      expect(rebuilt.bundles).toBe(3);
    } finally {
      driver.close();
    }
  });
});

const HUB_URL = process.env.HUB_URL;
const HUB_DEVICE_TOKEN = process.env.HUB_DEVICE_TOKEN;
const HUB_DEVICE_ID = process.env.HUB_DEVICE_ID;
const HUB_COMPANY_ID = process.env.HUB_COMPANY_ID;

describe.skipIf(!HUB_URL || !HUB_DEVICE_TOKEN || !HUB_DEVICE_ID || !HUB_COMPANY_ID)(
  "sqlite store: real Hub",
  () => {
    it("append -> sync -> pull -> rebuild keeps the per-device chain", async () => {
      const driver = new NodeSqliteDriver(":memory:");
      const store = new SqliteStore(driver);

      try {
        const bridge = new Bridge(
          {
            hubUrl: HUB_URL!,
            ledgerStreamId: `sqlite-real-${Date.now()}`,
            companyId: HUB_COMPANY_ID!,
            deviceId: HUB_DEVICE_ID!,
            deviceToken: HUB_DEVICE_TOKEN!,
          },
          { tokenStore: new MemoryTokenStore(), store },
        );
        await bridge.init();

        // Recover this device's accepted head from the Hub before appending, so
        // a fresh local store does not fork the per-device chain.
        const prior = await bridge.pull(0);
        const deviceHead =
          prior
            .filter((b) => b.deviceId === HUB_DEVICE_ID)
            .sort((a, b) => a.acceptedSeq - b.acceptedSeq)
            .at(-1)?.bundleHash ?? null;
        if (deviceHead) {
          await setMeta(store, `acceptedHead:${HUB_DEVICE_ID!}`, deviceHead);
        }

        await bridge.append({ type: "sale.created", payload: { n: 1 } });
        await bridge.append({ type: "sale.created", payload: { n: 2 } });
        await bridge.append({ type: "sale.created", payload: { n: 3 } });

        const local = await bundlesInChainOrder(store, HUB_DEVICE_ID!);
        expect(local.length).toBe(3);
        expect(local[1].devicePrevHash).toBe(local[0].bundleHash);
        expect(local[2].devicePrevHash).toBe(local[1].bundleHash);

        await bridge.sync();
        expect((await store.outbox.byStatus(["pending"])).length).toBe(0);
        expect((await store.outbox.byStatus(["done"])).length).toBe(3);

        const pulled = await bridge.pull(0);
        const forDevice = pulled
          .filter((b) => b.deviceId === HUB_DEVICE_ID)
          .sort((a, b) => a.acceptedSeq - b.acceptedSeq);
        expect(forDevice.length).toBeGreaterThanOrEqual(3);
        for (let i = 1; i < forDevice.length; i++) {
          expect(forDevice[i].devicePrevHash).toBe(forDevice[i - 1].bundleHash);
        }

        const rebuilt = await bridge.rebuild();
        expect(rebuilt.ok).toBe(true);
        expect(rebuilt.errors).toEqual([]);
        expect(rebuilt.manifest).toBeTruthy();
      } finally {
        driver.close();
      }
    });
  },
);
