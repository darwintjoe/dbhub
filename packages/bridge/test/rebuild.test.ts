import { describe, it, expect } from "vitest";
import { Bridge } from "../src/bridge";
import { MemoryTokenStore } from "../src/token-store";
import { canonicalJson } from "../src/canonical";
import { sha256Hex } from "../src/hashing";

async function makeBundle(deviceId: string, prevHash: string | null, seq: number) {
  const payload = [{ id: `evt_${seq}`, type: "sale.created", schemaVersion: 1, data: { seq } }];
  const payloadHash = await sha256Hex(canonicalJson(payload));
  const partial: any = {
    bundleId: `bdl_${seq}`,
    companyId: "cmp_1",
    ledgerStreamId: "sales",
    deviceId,
    userId: "u1",
    period: "2026-11",
    devicePrevHash: prevHash,
    payloadHash,
    eventCount: 1,
    schemaVersion: 1,
    bundleFormatVersion: 1,
    createdAt: new Date().toISOString(),
    payload,
  };
  // bundle hash via canonical of partial (without bundleHash)
  const bundleHash = await sha256Hex(canonicalJson(partial));
  const chainPrev = null;
  const chainHash = await sha256Hex(chainPrev === null ? bundleHash : `${chainPrev}:${bundleHash}`);
  return { bundle: { ...partial, bundleHash }, chainHash };
}

describe("rebuild", () => {
  it("pulls and verifies", async () => {
    const first = await makeBundle("dev_1", null, 1);
    const second = await makeBundle("dev_1", first.bundle.bundleHash, 2);
    // chain hashes need global chain: second chainHash based on first chainHash
    const secondChainHash = await sha256Hex(`${first.chainHash}:${second.bundle.bundleHash}`);
    const pulled = [
      { acceptedSeq: 1, hubSeq: 1, bundleId: first.bundle.bundleId, deviceId: "dev_1", devicePrevHash: null, payloadHash: first.bundle.payloadHash, bundleHash: first.bundle.bundleHash, chainPrevHash: null, chainHash: first.chainHash, createdAt: first.bundle.createdAt, payload: first.bundle.payload },
      { acceptedSeq: 2, hubSeq: 2, bundleId: second.bundle.bundleId, deviceId: "dev_1", devicePrevHash: first.bundle.bundleHash, payloadHash: second.bundle.payloadHash, bundleHash: second.bundle.bundleHash, chainPrevHash: first.chainHash, chainHash: secondChainHash, createdAt: second.bundle.createdAt, payload: second.bundle.payload },
    ];

    const fetchImpl = async (url: string) => {
      if (url.endsWith("/api/v1/status")) return new Response(JSON.stringify({ companyId: "cmp_1", chain: { latestAcceptedSeq: 2, latestHubSeq: 2, latestChainHash: secondChainHash }, counts: {} }), { status: 200, headers: { "Content-Type": "application/json" } });
      if (url.includes("/api/v1/pull")) return new Response(JSON.stringify({ bundles: pulled, nextSince: 2 }), { status: 200, headers: { "Content-Type": "application/json" } });
      if (url.endsWith("/api/v1/manifest")) return new Response(JSON.stringify({ latestAcceptedSeq: 2, latestBundleId: pulled[1].bundleId, latestChainHash: secondChainHash, manifestId: "m", companyId: "cmp_1", ledgerStreamId: "sales", replicaId: "hub", replicaType: "hub", latestBundleHash: pulled[1].bundleHash, latestHubSeq: 2, latestSnapshotId: null, latestClosedPeriod: null, schemaVersion: 1, bundleFormatVersion: 1, updatedAt: new Date().toISOString() }), { status: 200, headers: { "Content-Type": "application/json" } });
      return new Response("{}", { status: 404 });
    };

    const bridge = new Bridge({ hubUrl: "http://hub", ledgerStreamId: "sales", deviceId: "dev_1", deviceToken: "tok", dbName: "t3" }, { tokenStore: new MemoryTokenStore() });
    (bridge as any).transport = new (await import("../src/transport")).Transport({ baseUrl: "http://hub", getToken: async () => "tok", fetchImpl });
    await bridge.init();

    const res = await bridge.rebuild();
    expect(res.ok).toBe(true);
    expect(res.bundles).toBe(2);
  });
});