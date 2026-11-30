import { describe, it, expect } from "vitest";
import { Bridge } from "../src/bridge";
import { MemoryBridgeStore } from "../src/memory-store";
import { MemoryTokenStore } from "../src/token-store";
import { Transport } from "../src/transport";
import { chainHashAsync } from "../src/hashing";

function makeFetch(handler: (url: string, init?: any) => any) {
  return async (url: string, init?: any) => {
    const result = await handler(url, init);
    return new Response(JSON.stringify(result.body ?? {}), {
      status: result.status ?? 200,
      headers: { "Content-Type": "application/json" },
    });
  };
}

describe("memory store end-to-end", () => {
  it("append 3 offline -> sync -> pull -> rebuild ok with manifest", async () => {
    const store = new MemoryBridgeStore();
    const fetchImpl = makeFetch(async (url, init) => {
      if (url.endsWith("/api/v1/status")) return { body: { companyId: "cmp_1", chain: { latestAcceptedSeq: 0, latestHubSeq: 0, latestChainHash: null }, counts: {} } };
      if (url.endsWith("/api/v1/relay/bundles")) {
        const body = JSON.parse(String(init?.body ?? "{}"));
        return { body: { status: "accepted", hubSeq: 1, chainHash: `h-${body.bundleId}` } };
      }
      if (url.includes("/api/v1/pull")) return { body: { bundles: [], nextSince: 0 } };
      if (url.endsWith("/api/v1/manifest")) return { body: { manifestId: "m", companyId: "cmp_1", ledgerStreamId: "sales", replicaId: "hub", replicaType: "hub", latestBundleId: null, latestBundleHash: null, latestHubSeq: 0, latestChainHash: null, latestAcceptedSeq: 0, latestSnapshotId: null, latestClosedPeriod: null, schemaVersion: 1, bundleFormatVersion: 1, updatedAt: new Date().toISOString() } };
      return { status: 404, body: {} };
    });

    const bridge = new Bridge(
      { hubUrl: "http://hub", ledgerStreamId: "sales", companyId: "cmp_1", deviceId: "dev_1", deviceToken: "tok" },
      { tokenStore: new MemoryTokenStore(), store },
    );
    (bridge as any).transport = new Transport({ baseUrl: "http://hub", getToken: async () => "tok", fetchImpl });
    await bridge.init();

    await bridge.append({ type: "sale.created", payload: { n: 1 } });
    await bridge.append({ type: "sale.created", payload: { n: 2 } });
    await bridge.append({ type: "sale.created", payload: { n: 3 } });

    // Make pull return the accepted bundles.
    const bundles = await store.bundles.toArray();
    const pulledBundles: any[] = [];
    let prevChain: string | null = null;
    for (let i = 0; i < bundles.length; i++) {
      const b = bundles[i];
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
    const fetchImpl2 = makeFetch(async (url) => {
      if (url.endsWith("/api/v1/status")) return { body: { companyId: "cmp_1", chain: { latestAcceptedSeq: 3, latestHubSeq: 3, latestChainHash: lastChainHash }, counts: {} } };
      if (url.includes("/api/v1/pull")) return { body: { bundles: pulledBundles, nextSince: 3 } };
      if (url.endsWith("/api/v1/manifest")) return { body: { manifestId: "m", companyId: "cmp_1", ledgerStreamId: "sales", replicaId: "hub", replicaType: "hub", latestBundleId: pulledBundles[2].bundleId, latestBundleHash: pulledBundles[2].bundleHash, latestHubSeq: 3, latestChainHash: lastChainHash, latestAcceptedSeq: 3, latestSnapshotId: null, latestClosedPeriod: null, schemaVersion: 1, bundleFormatVersion: 1, updatedAt: new Date().toISOString() } };
      return { status: 404, body: {} };
    });
    (bridge as any).transport = new Transport({ baseUrl: "http://hub", getToken: async () => "tok", fetchImpl: fetchImpl2 });

    await bridge.sync();
    const pulled = await bridge.pull(0);
    expect(pulled.length).toBe(3);

    const rebuilt = await bridge.rebuild();

    expect(rebuilt.ok).toBe(true);
    expect(rebuilt.errors).toEqual([]);
    expect(rebuilt.manifest).toBeTruthy();
  });
});
