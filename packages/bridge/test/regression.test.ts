import { describe, it, expect } from "vitest";
import { Bridge } from "../src/bridge";
import { MemoryTokenStore } from "../src/token-store";
import { BridgeDb, getMeta } from "../src/store";

function makeFetch(handler: (url: string, init?: any) => any) {
  return async (url: string, init?: any) => {
    const result = await handler(url, init);
    if (result.throw) throw new Error(result.throw);
    return new Response(JSON.stringify(result.body ?? {}), {
      status: result.status ?? 200,
      headers: { "Content-Type": "application/json" },
    });
  };
}

describe("regression", () => {
  it("append succeeds while fetch always rejects; event+outbox persisted; no push awaited", async () => {
    const fetchImpl = makeFetch(async () => ({ throw: "offline" }));
    const dbName = "reg_offline";
    const bridge = new Bridge(
      { hubUrl: "http://hub", ledgerStreamId: "sales", deviceId: "dev_1", deviceToken: "tok", companyId: "cmp_1", dbName },
      { tokenStore: new MemoryTokenStore() },
    );
    (bridge as any).config.fetchImpl = fetchImpl;
    bridge.transport = new (await import("../src/transport")).Transport({ baseUrl: "http://hub", getToken: async () => "tok", fetchImpl });
    await bridge.init();

    const r = await bridge.append({ type: "sale.created", payload: { amount: 10 } });
    expect(r.eventId).toBeTruthy();
    expect(r.bundleId).toBeTruthy();

    const db = bridge.db;
    const bundles = await db.bundles.toArray();
    expect(bundles.length).toBe(1);
    const outbox = await db.outbox.toArray();
    expect(outbox.length).toBe(1);
    expect(outbox[0].status).toBe("pending");
  });

  it("pairClaim 202 stores no token and returns awaiting_approval", async () => {
    const fetchImpl = makeFetch(async (url) => {
      if (url.endsWith("/api/v1/pair/claim")) return { status: 202, body: { status: "awaiting_approval", pairingId: "pair_1" } };
      return { status: 404, body: {} };
    });
    const bridge = new Bridge({ hubUrl: "http://hub", ledgerStreamId: "sales", dbName: "reg_pair" }, { tokenStore: new MemoryTokenStore() });
    (bridge as any).config.fetchImpl = fetchImpl;
    bridge.transport = new (await import("../src/transport")).Transport({ baseUrl: "http://hub", getToken: async () => null, fetchImpl });
    await bridge.init();

    const res: any = await bridge.pairClaim({ pairingId: "p1", device: { name: "dev" } });
    expect(res.status).toBe("awaiting_approval");
    expect(res.pairingId).toBe("pair_1");
    expect(await bridge.tokenStore.get()).toBeNull();
    expect(bridge.config.deviceId).toBeUndefined();
  });

  it("quarantined bundle does not advance device head; next bundle repeats devicePrevHash", async () => {
    const pushes: any[] = [];
    const fetchImpl = makeFetch(async (url, init) => {
      if (url.endsWith("/api/v1/status")) return { body: { companyId: "cmp_1", chain: { latestAcceptedSeq: 0, latestHubSeq: 0, latestChainHash: null }, counts: {} } };
      if (url.endsWith("/api/v1/relay/bundles")) {
        const body = JSON.parse(init.body);
        pushes.push(body);
        return { body: { status: "quarantined", reason: "bad" } };
      }
      return { status: 404, body: {} };
    });
    const bridge = new Bridge({ hubUrl: "http://hub", ledgerStreamId: "sales", deviceId: "dev_1", deviceToken: "tok", companyId: "cmp_1", dbName: "reg_q" }, { tokenStore: new MemoryTokenStore() });
    (bridge as any).config.fetchImpl = fetchImpl;
    bridge.transport = new (await import("../src/transport")).Transport({ baseUrl: "http://hub", getToken: async () => "tok", fetchImpl });
    await bridge.init();

    const r1 = await bridge.append({ type: "sale.created", payload: { amount: 1 } });
    await bridge.sync();
    const r2 = await bridge.append({ type: "sale.created", payload: { amount: 2 } });
    // both bundles should carry the same devicePrevHash (null, head not advanced)
    expect(pushes.length).toBeGreaterThanOrEqual(1);
    expect(pushes[0].devicePrevHash).toBeNull();
    // second bundle's stored devicePrevHash should equal first's (head unchanged)
    const b2 = await bridge.db.bundles.get(r2.bundleId);
    expect(b2?.devicePrevHash).toBeNull();
    const head = await getMeta(bridge.db, "devicePrevHash:dev_1");
    expect(head).toBeNull();
  });

  it("pending_parent keeps outbox pending; after parent accepted, child retried and head advances", async () => {
    let pushCount = 0;
    const fetchImpl = makeFetch(async (url, init) => {
      if (url.endsWith("/api/v1/status")) return { body: { companyId: "cmp_1", chain: { latestAcceptedSeq: 0, latestHubSeq: 0, latestChainHash: null }, counts: {} } };
      if (url.endsWith("/api/v1/relay/bundles")) {
        pushCount++;
        const body = JSON.parse(init.body);
        // first push returns pending_parent, second returns accepted
        if (pushCount === 1) return { body: { status: "pending_parent", reason: "parent missing" } };
        return { body: { status: "accepted", hubSeq: 1, chainHash: "h1" } };
      }
      return { status: 404, body: {} };
    });
    const bridge = new Bridge({ hubUrl: "http://hub", ledgerStreamId: "sales", deviceId: "dev_1", deviceToken: "tok", companyId: "cmp_1", dbName: "reg_pp" }, { tokenStore: new MemoryTokenStore() });
    (bridge as any).config.fetchImpl = fetchImpl;
    bridge.transport = new (await import("../src/transport")).Transport({ baseUrl: "http://hub", getToken: async () => "tok", fetchImpl });
    await bridge.init();

    const r = await bridge.append({ type: "sale.created", payload: { amount: 1 } });
    await bridge.sync(); // pending_parent -> stays pending
    const out1 = await bridge.db.outbox.get(r.bundleId);
    expect(out1?.status).toBe("pending");
    const head1 = await getMeta(bridge.db, "devicePrevHash:dev_1");
    expect(head1).toBeNull();

    await bridge.sync(); // retry -> accepted
    const out2 = await bridge.db.outbox.get(r.bundleId);
    expect(out2?.status).toBe("done");
    const head2 = await getMeta(bridge.db, "devicePrevHash:dev_1");
    expect(head2).toBe(r.bundleHash);
  });

  it("chainHash sync export is absent", async () => {
    const mod: any = await import("../src/hashing");
    expect(mod.chainHash).toBeUndefined();
    expect(typeof mod.chainHashAsync).toBe("function");
  });
});