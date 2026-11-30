import type {
  BridgeConfig,
  ClaimResult,
  DelegatedBlock,
  HubIngestResult,
  Manifest,
  PullResult,
  StatusResult,
  BlockStatus,
} from "./types";
import type { BundleV1 } from "./types";

export class TransportError extends Error {
  constructor(message: string, public status?: number, public code?: string) {
    super(message);
  }
}

export class Transport {
  private baseUrl: string;
  private getToken: () => string | null | Promise<string | null>;
  private fetchImpl: typeof fetch;

  constructor(opts: {
    baseUrl: string;
    getToken: () => string | null | Promise<string | null>;
    fetchImpl?: typeof fetch;
  }) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.getToken = opts.getToken;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  private async request(path: string, init: RequestInit = {}): Promise<any> {
    const token = await this.getToken();
    const headers = new Headers(init.headers);
    headers.set("Content-Type", "application/json");
    if (token) headers.set("Authorization", `Bearer ${token}`);
    const res = await this.fetchImpl(`${this.baseUrl}${path}`, { ...init, headers });
    const text = await res.text();
    let body: any = null;
    if (text) {
      try { body = JSON.parse(text); } catch { body = text; }
    }
    if (!res.ok) {
      const code = body?.error?.code;
      const msg = body?.error?.message ?? res.statusText;
      throw new TransportError(msg, res.status, code);
    }
    return body;
  }

  async pushBundle(bundle: BundleV1): Promise<HubIngestResult> {
    return this.request("/api/v1/relay/bundles", {
      method: "POST",
      body: JSON.stringify(bundle),
    });
  }

  async pull(since: number, limit = 200): Promise<PullResult> {
    return this.request(`/api/v1/pull?since=${encodeURIComponent(String(since))}&limit=${limit}`, {
      method: "GET",
    });
  }

  async status(): Promise<StatusResult> {
    return this.request("/api/v1/status", { method: "GET" });
  }

  async manifest(): Promise<Manifest> {
    return this.request("/api/v1/manifest", { method: "GET" });
  }

  async claimPairing(input: {
    pairingId: string;
    code?: string;
    secret?: string;
    device: { name: string; platform?: string; appVersion?: string; publicKey?: string };
  }): Promise<ClaimResult> {
    return this.request("/api/v1/pair/claim", {
      method: "POST",
      body: JSON.stringify(input),
    });
  }

  async issueNumberBlock(input: {
    docType: string;
    prefix: string;
    size: number;
  }): Promise<DelegatedBlock> {
    return this.request("/api/v1/numbers/block", {
      method: "POST",
      body: JSON.stringify({ doc_type: input.docType, prefix: input.prefix, size: input.size }),
    });
  }

  async nextNumber(input: {
    docType: string;
    prefix: string;
    idempotencyKey: string;
  }): Promise<{ number: number; blockId: string }> {
    const res = await this.request("/api/v1/numbers/next", {
      method: "POST",
      body: JSON.stringify({ doc_type: input.docType, prefix: input.prefix, idempotency_key: input.idempotencyKey }),
    });
    return { number: res.number, blockId: res.blockId };
  }

  async reconcileBlock(input: { blockId: string; consumed: number[]; voided: number[] }): Promise<BlockStatus> {
    return this.request("/api/v1/numbers/reconcile", {
      method: "POST",
      body: JSON.stringify({ block_id: input.blockId, consumed: input.consumed, voided: input.voided }),
    });
  }

  async voidNumber(idempotencyKey: string): Promise<unknown> {
    return this.request("/api/v1/numbers/void", {
      method: "POST",
      body: JSON.stringify({ idempotency_key: idempotencyKey }),
    });
  }

  async abandonBlock(blockId: string): Promise<unknown> {
    return this.request("/api/v1/numbers/abandon", {
      method: "POST",
      body: JSON.stringify({ block_id: blockId }),
    });
  }
}
