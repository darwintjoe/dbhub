import { describe, it, expect } from "vitest";
import { Bridge } from "../src/bridge";
import { MemoryTokenStore } from "../src/token-store";
import { Transport } from "../src/transport";
import { getMeta } from "../src/store";
import { payloadHash, bundleHashFromBundle } from "../src/hashing";
import type { BundleV1 } from "../src/types";

function makeFetch(handler: (url: string, init?: any) => any) {
  return async (url: string, init?: any) => {
    const result = await handler(url, init);
    return new Response(JSON.stringify(result.body ?? {}), {
      status: result.status ?? 200,
      headers: { "Content-Type": "application/json" },
    });
  };
}

async function makeBundle(companyId: string, deviceId: string, prev: string | null, seq: number): Promise<BundleV1> {
  const occurredAt = new Date().toISOString();
  const payload = [{ id: `evt_${seq}`, type: "sale.created", schemaVersion: 1, data: { seq } }];
  const ph = await payloadHash(payload);
  const partial: any = {
    bundleId: `bdl_${seq}`,
    companyId,
    ledgerStreamId: "sales",
    deviceId,
    userId: deviceId,
    period: occurredAt.slice(0, 7),
    devicePrevHash: prev,
    payloadHash: ph,
    eventCount: 1,
    schemaVersion: 1,
    bundleFormatVersion: 1,
    createdAt: occurredAt,
    payload,
  };
  const bh = await bundleHashFromBundle(partial);
  return { ...partial, bundleHash: bh };
}

describe("offline chain", () => {
  it("three appends produce a chained devicePrevHash sequence", async () => {
    const bridge = new Bridge(
      { hubUrl: "http://hub", ledgerStreamId: "sales", companyId: "cmp_1", deviceId: "dev_1", deviceToken: "tok", dbName: "chain1" },
      { tokenStore: new MemoryTokenStore() },
    );
    await bridge.init();
    const r1 = await bridge.append({ type: "sale.created", payload: { n: 1 }, captureId: "a" });
    const r2 = await bridge.append({ type: "sale.created", payload: { n: 2 }, captureId: "b" });
    const r3 = await bridge.append({ type: "sale.created", payload: { n: 3 }, captureId: "c" });

    const b1 = await bridge.db.bundles.get(r1.bundleId);
    const b2 = await bridge.db.bundles.get(r2.bundleId);
    const b3 = await bridge.db.bundles.get(r3.bundleId);
    expect(b1?.devicePrevHash).toBeNull();
    expect(b2?.devicePrevHash).toBe(r1.bundleHash);
    expect(b3?.devicePrevHash).toBe(r2.bundleHash);

    const o1 = await bridge.db.outbox.get(r1.bundleId);
    const o2 = await bridge.db.outbox.get(r2.bundleId);
    const o3 = await bridge.db.outbox.get(r3.bundleId);
    expect(o1?.localSeq).toBe(1);
    expect(o2?.localSeq).toBe(2);
    expect(o3?.localSeq).toBe(3);
  });
});

describe("sync order", () => {
  it("pushes in localSeq order and advances acceptedHead to last bundle", async () => {
    const bridge = new Bridge(
      { hubUrl: "http://hub", ledgerStreamId: "sales", companyId: "cmp_1", deviceId: "dev_1", deviceToken: "tok", dbName: "sync1" },
      { tokenStore: new MemoryTokenStore() },
    );
    await bridge.init();
    const r1 = await bridge.append({ type: "sale.created", payload: { n: 1 } });
    const r2 = await bridge.append({ type: "sale.created", payload: { n: 2 } });
    const r3 = await bridge.append({ type: "sale.created", payload: { n: 3 } });

    const order: string[] = [];
    const fetchImpl = makeFetch(async (url, init) => {
      if (url.endsWith("/api/v1/relay/bundles")) {
        const body = JSON.parse(String(init?.body ?? "{}"));
        order.push(body.bundleId);
        return { body: { status: "accepted", hubSeq: order.length, chainHash: `h${order.length}` } };
      }
      return { status: 404, body: {} };
    });
    (bridge as any).transport = new Transport({ baseUrl: "http://hub", getToken: async () => "tok", fetchImpl });

    await bridge.sync();
    expect(order).toEqual([r1.bundleId, r2.bundleId, r3.bundleId]);
    const head = await getMeta(bridge.db, "acceptedHead:dev_1");
    expect(head).toBe(r3.bundleHash);
  });
});

describe("quarantine rechain", () => {
  it("re-chains later pending bundle with new bundleId and preserves capture dedupe", async () => {
    const bridge = new Bridge(
      { hubUrl: "http://hub", ledgerStreamId: "sales", companyId: "cmp_1", deviceId: "dev_1", deviceToken: "tok", dbName: "q2" },
      { tokenStore: new MemoryTokenStore() },
    );
    await bridge.init();
    const r1 = await bridge.append({ type: "sale.created", payload: { n: 1 }, captureId: "cap1" });
    const r2 = await bridge.append({ type: "sale.created", payload: { n: 2 }, captureId: "cap2" });
    const r3 = await bridge.append({ type: "sale.created", payload: { n: 3 }, captureId: "cap3" });

    const fetchImpl = makeFetch(async (url, init) => {
      if (!url.endsWith("/api/v1/relay/bundles")) return { status: 404, body: {} };
      const body = JSON.parse(String(init?.body ?? "{}"));
      if (body.bundleId === r2.bundleId) return { body: { status: "quarantined", reason: "hash_mismatch" } };
      return { body: { status: "accepted", hubSeq: 1, chainHash: "h" } };
    });
    (bridge as any).transport = new Transport({ baseUrl: "http://hub", getToken: async () => "tok", fetchImpl });

    await bridge.sync();

    const quarantined = await bridge.db.bundles.get(r2.bundleId);
    expect(quarantined?.status).toBe("quarantined");

    const pendingOrDone = await bridge.db.bundles.toArray();
    const rechained = pendingOrDone.find((b) => b.payload[0]?.data?.payload?.n === 3 && b.bundleId !== r3.bundleId);
    expect(rechained).toBeTruthy();
    expect(rechained?.devicePrevHash).toBe(r1.bundleHash);

    const dup = await bridge.append({ type: "sale.created", payload: { n: 3 }, captureId: "cap3" });
    expect(dup.duplicate).toBe(true);
  });
});

describe("pending_parent retry", () => {
  it("keeps pending then accepts after retry", async () => {
    const bridge = new Bridge(
      { hubUrl: "http://hub", ledgerStreamId: "sales", companyId: "cmp_1", deviceId: "dev_1", deviceToken: "tok", dbName: "pp1" },
      { tokenStore: new MemoryTokenStore() },
    );
    await bridge.init();
    const r = await bridge.append({ type: "sale.created", payload: { n: 1 } });

    let calls = 0;
    const fetchImpl = makeFetch(async () => {
      calls++;
      if (calls === 1) return { body: { status: "pending_parent" } };
      return { body: { status: "accepted", hubSeq: 1, chainHash: "h1" } };
    });
    (bridge as any).transport = new Transport({ baseUrl: "http://hub", getToken: async () => "tok", fetchImpl });

    await bridge.sync();
    const first = await bridge.db.outbox.get(r.bundleId);
    expect(first?.status).toBe("pending");

    await new Promise((resolve) => setTimeout(resolve, 1100));
    await bridge.sync();
    const second = await bridge.db.outbox.get(r.bundleId);
    expect(second?.status).toBe("done");
    const head = await getMeta(bridge.db, "acceptedHead:dev_1");
    expect(head).toBe(r.bundleHash);
  });
});

describe("pairing", () => {
  it("202 returns awaiting_approval and stores no token", async () => {
    const tokenStore = new MemoryTokenStore();
    const fetchImpl = makeFetch(async () => ({ status: 202, body: { status: "awaiting_approval", pairingId: "p1" } }));
    const bridge = new Bridge(
      { hubUrl: "http://hub", ledgerStreamId: "sales", dbName: "pair1" },
      { tokenStore },
    );
    (bridge as any).transport = new Transport({ baseUrl: "http://hub", getToken: async () => null, fetchImpl });
    await bridge.init();
    const res = await bridge.pairClaim({ pairingId: "p1", code: "123456", device: { name: "dev" } });
    expect(res.status).toBe("awaiting_approval");
    expect(await tokenStore.get()).toBeNull();
  });
});

describe("hashing exports", () => {
  it("does not export sync chainHash", async () => {
    const mod: any = await import("../src/hashing");
    expect(mod.chainHash).toBeUndefined();
  });
});