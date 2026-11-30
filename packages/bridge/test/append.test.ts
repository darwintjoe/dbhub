import { describe, it, expect } from "vitest";
import { Bridge } from "../src/bridge";
import { MemoryTokenStore } from "../src/token-store";

function makeFetch(handler: (url: string, init?: any) => any) {
  return async (url: string, init?: any) => {
    const result = await handler(url, init);
    return new Response(JSON.stringify(result.body ?? {}), {
      status: result.status ?? 200,
      headers: { "Content-Type": "application/json" },
    });
  };
}

describe("append", () => {
  it("creates bundle and dedupes captureId", async () => {
    let pushed = 0;
    const fetchImpl = makeFetch(async (url) => {
      if (url.endsWith("/api/v1/status")) return { body: { companyId: "cmp_1", chain: { latestAcceptedSeq: 0, latestHubSeq: 0, latestChainHash: null }, counts: {} } };
      if (url.endsWith("/api/v1/relay/bundles")) { pushed++; return { body: { status: "accepted", hubSeq: 1, chainHash: "h1" } }; }
      return { status: 404, body: {} };
    });
    const bridge = new Bridge(
      { hubUrl: "http://hub", ledgerStreamId: "sales", deviceId: "dev_1", deviceToken: "tok", dbName: "t1" },
      { tokenStore: new MemoryTokenStore() },
    );
    (bridge as any).config.fetchImpl = fetchImpl;
    bridge.transport = new (await import("../src/transport")).Transport({ baseUrl: "http://hub", getToken: async () => "tok", fetchImpl });
    await bridge.init();

    const r1 = await bridge.append({ type: "sale.created", payload: { amount: 10 }, captureId: "c1" });
    expect(r1.duplicate).toBeFalsy();
    expect(pushed).toBe(0); // append is offline-safe: no push awaited
    await bridge.sync();
    expect(pushed).toBe(1);

    const r2 = await bridge.append({ type: "sale.created", payload: { amount: 10 }, captureId: "c1" });
    expect(r2.duplicate).toBe(true);
    expect(pushed).toBe(1);
  });

  it("rejects empty type", async () => {
    const bridge = new Bridge({ hubUrl: "http://hub", ledgerStreamId: "sales", deviceId: "dev_1", deviceToken: "tok", dbName: "t2" });
    await expect(bridge.append({ type: "" })).rejects.toThrow();
  });
});