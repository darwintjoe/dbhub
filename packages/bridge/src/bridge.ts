import { DexieBridgeStore } from "./store";
import {
  getMeta,
  setMeta,
  type StoredBundleRow,
  type OutboxRow,
  type BridgeStore,
} from "./store-interface";
import type { CaptureSource } from "./store-interface";
import { Transport } from "./transport";
import { MemoryTokenStore, LocalStorageTokenStore } from "./token-store";
import { NumbersManager } from "./numbers";
import { newId, periodFromDate } from "./ids";
import { canonicalJson } from "./canonical";
import { payloadHash, bundleHashFromBundle } from "./hashing";

import { verifyAll } from "./verify";
import type {
  BridgeConfig,
  BridgeEventInput,
  LedgerEvent,
  BundleV1,
  PulledBundle,
  PullResult,
  Projector,
  TokenStore,
  Manifest,
  StatusResult,
  AppendResult,
} from "./types";

export class Bridge {
  config: BridgeConfig;
  store: BridgeStore;
  // Deprecated Dexie-only alias for existing callers/tests. Core uses this.store.
  db!: BridgeStore;
  tokenStore: TokenStore;
  transport: Transport;
  numbers: NumbersManager;
  captureSource: CaptureSource;

  private appendChain: Promise<unknown> = Promise.resolve();

  constructor(config: BridgeConfig, opts?: { tokenStore?: TokenStore; store?: BridgeStore }) {
    this.config = { ...config };
    this.store =
      opts?.store ??
      new DexieBridgeStore(this.config.dbName ?? `dbhub-bridge-${this.config.ledgerStreamId}`);
    this.db = this.store;
    this.tokenStore =
      opts?.tokenStore ??
      (typeof localStorage !== "undefined" ? new LocalStorageTokenStore() : new MemoryTokenStore());
    const transportOpts: any = {
      baseUrl: this.config.hubUrl,
      getToken: async () => this.config.deviceToken ?? (await this.tokenStore.get()) ?? null,
    };
    if (this.config.fetchImpl) transportOpts.fetchImpl = this.config.fetchImpl;
    this.transport = new Transport(transportOpts);
    this.numbers = new NumbersManager(this);
    this.captureSource = {
      mode: "explicit",
      append: (input: unknown) => this.append(input as BridgeEventInput),
    };
  }

  async init(): Promise<void> {
    await this.store.open?.();
    if (!this.config.deviceToken) {
      const t = await this.tokenStore.get();
      if (t) this.config.deviceToken = t;
    }
    if (!this.config.deviceId) {
      const d = await getMeta(this.store, "deviceId");
      if (d) this.config.deviceId = d;
    }
    if (!this.config.companyId) {
      const c = await getMeta(this.store, "companyId");
      if (c) this.config.companyId = c;
      else {
        try { await this.ensureCompany(); } catch { /* offline; retry later */ }
      }
    }
  }

  async pairClaim(input: {
    pairingId: string;
    code?: string;
    secret?: string;
    device: { name: string; platform?: string; appVersion?: string; publicKey?: string };
  }): Promise<any> {
    const res: any = await this.transport.claimPairing(input);
    if (res?.status === "awaiting_approval" || !res?.token) {
      return { status: "awaiting_approval", pairingId: res?.pairingId };
    }
    await this.tokenStore.set(res.token);
    this.config.deviceToken = res.token;
    this.config.deviceId = res.deviceId;
    await setMeta(this.store, "deviceId", res.deviceId);
    return { status: "paired", deviceId: res.deviceId, token: res.token, hub: res.hub, endpoints: res.endpoints, tlsFingerprint: res.tlsFingerprint ?? null };
  }

  async ensureCompany(): Promise<string> {
    if (this.config.companyId) return this.config.companyId;
    const st: any = await this.transport.status();
    if (!st?.companyId) throw new Error("Hub did not return companyId");
    this.config.companyId = st.companyId;
    await setMeta(this.store, "companyId", st.companyId);
    return st.companyId;
  }

  async append(input: BridgeEventInput): Promise<AppendResult> {
    const run = () => this.appendNow(input);
    this.appendChain = this.appendChain.then(run, run);
    return (await this.appendChain) as AppendResult;
  }

  private async appendNow(input: BridgeEventInput): Promise<AppendResult> {
    if (!input || typeof input.type !== "string" || input.type.trim() === "") {
      throw new Error("event.type must be a non-empty string");
    }
    const companyId = this.config.companyId;
    if (!companyId) throw new Error("companyId required; pair before appending");
    const deviceId = this.config.deviceId;
    if (!deviceId) throw new Error("deviceId is required before append");

    const captureId = input.captureId;
    if (captureId) {
      const existing = await this.store.captures.get(captureId);
      if (existing) {
        return { eventId: existing.eventId, bundleId: existing.bundleId, bundleHash: "", duplicate: true, ingestResult: null };
      }
    }

    const eventId = newId("evt");
    const occurredAt = input.occurredAt ?? new Date().toISOString();
    const event = toLedgerEvent(input, eventId, occurredAt);
    const period = periodFromDate(occurredAt);
    const userId = input.userId ?? this.config.userId ?? deviceId;

    const accepted = await getMeta(this.store, `acceptedHead:${deviceId}`);
    const local = await getMeta(this.store, `localHead:${deviceId}`);
    const prevHead = local ?? accepted ?? null;
    const deviceBundles = await this.store.bundles.byDevice(deviceId);
    const bundleIds = new Set(deviceBundles.map((b) => b.bundleId));
    const deviceOutbox = (await this.store.outbox.toArray()).filter((o) => bundleIds.has(o.bundleId));
    const maxSeq = deviceOutbox.reduce((m, o) => Math.max(m, o.localSeq ?? 0), 0);
    const nextSeq = maxSeq + 1;

    const payload = [event];
    const payloadHashValue = await payloadHash(payload);
    const bundleId = newId("bdl");
    const partial: Omit<BundleV1, "bundleHash"> = {
      bundleId,
      companyId,
      ledgerStreamId: this.config.ledgerStreamId,
      deviceId,
      userId,
      period,
      devicePrevHash: prevHead,
      payloadHash: payloadHashValue,
      eventCount: 1,
      schemaVersion: event.schemaVersion,
      bundleFormatVersion: 1,
      createdAt: occurredAt,
      payload,
    };
    const bundleHashValue = await bundleHashFromBundle(partial);
    const bundle: BundleV1 = { ...partial, bundleHash: bundleHashValue };

    await this.store.transaction(["bundles", "outbox", "captures", "meta"], async () => {
      const row: StoredBundleRow = {
        bundleId: bundle.bundleId,
        companyId: bundle.companyId,
        ledgerStreamId: bundle.ledgerStreamId,
        deviceId: bundle.deviceId,
        userId: bundle.userId,
        period: bundle.period,
        devicePrevHash: bundle.devicePrevHash,
        payloadHash: bundle.payloadHash,
        bundleHash: bundle.bundleHash,
        eventCount: bundle.eventCount,
        schemaVersion: bundle.schemaVersion,
        bundleFormatVersion: bundle.bundleFormatVersion,
        createdAt: bundle.createdAt,
        status: "pending",
        acceptedSeq: null,
        hubSeq: null,
        chainHash: null,
        payload: bundle.payload,
        rawBundle: bundle,
      };
      await this.store.bundles.put(row);
      const outbox: OutboxRow = {
        bundleId: bundle.bundleId,
        status: "pending",
        attempts: 0,
        lastError: null,
        nextAttemptAt: Date.now(),
        localSeq: nextSeq,
      };
      await this.store.outbox.put(outbox);
      if (captureId) {
        await this.store.captures.put({ captureId, eventId, bundleId: bundle.bundleId });
      }
      await setMeta(this.store, `localHead:${deviceId}`, bundle.bundleHash);
    });

    return { eventId, bundleId: bundle.bundleId, bundleHash: bundle.bundleHash, ingestResult: null };
  }

  async sync(): Promise<void> {
    if (!this.config.companyId) return;
    let progress = true;
    while (progress) {
      progress = false;
      const allPending = await this.store.outbox.byStatus(["pending", "failed"]);
      const byDevice = new Map<string, any[]>();
      for (const row of allPending) {
        const bundleRow = await this.store.bundles.get(row.bundleId);
        if (!bundleRow?.rawBundle) continue;
        const device = bundleRow.deviceId;
        const list = byDevice.get(device) ?? [];
        list.push({ row, bundleRow });
        byDevice.set(device, list);
      }

      const now = Date.now();
      for (const [deviceId, items] of byDevice) {
        items.sort((a, b) => (a.row.localSeq ?? 0) - (b.row.localSeq ?? 0));
        for (const item of items) {
          const row = item.row;
          const bundleRow = item.bundleRow;
          const bundle = bundleRow.rawBundle;
          if ((row.nextAttemptAt ?? 0) > now) break;
          try {
            const result: any = await this.transport.pushBundle(bundle);
            const status = result?.status ?? "accepted";
            if (status === "pending_parent") {
              const attempts = row.attempts + 1;
              await this.store.outbox.update(row.bundleId, {
                status: "pending",
                attempts,
                lastError: result?.reason ?? "pending_parent",
                nextAttemptAt: Date.now(),
              });
              await this.store.bundles.update(row.bundleId, {
                status: "pending_parent",
                hubSeq: result?.hubSeq ?? bundleRow.hubSeq,
                chainHash: result?.chainHash ?? bundleRow.chainHash,
              });
              break;
            }
            if (status === "quarantined") {
              await this.store.bundles.update(row.bundleId, {
                status: "quarantined",
                hubSeq: result?.hubSeq ?? bundleRow.hubSeq,
                chainHash: result?.chainHash ?? bundleRow.chainHash,
              });
              await this.store.outbox.update(row.bundleId, {
                status: "quarantined",
                attempts: row.attempts + 1,
                lastError: result?.reason ?? "quarantined",
                nextAttemptAt: Date.now(),
              });
              await this.rechainDevice(deviceId);
              progress = true;
              break;
            }
            await this.store.transaction(["bundles", "outbox", "meta"], async () => {
              await this.store.bundles.update(row.bundleId, {
                status: "accepted",
                hubSeq: result?.hubSeq ?? bundleRow.hubSeq,
                chainHash: result?.chainHash ?? bundleRow.chainHash,
              });
              await this.store.outbox.update(row.bundleId, {
                status: "done",
                attempts: row.attempts + 1,
                lastError: null,
                nextAttemptAt: Date.now(),
              });
              await setMeta(this.store, `acceptedHead:${deviceId}`, bundleRow.bundleHash);
              await setMeta(this.store, `devicePrevHash:${deviceId}`, bundleRow.bundleHash);
            });
            progress = true;
          } catch (e) {
            const attempts = row.attempts + 1;
            await this.store.outbox.update(row.bundleId, {
              status: attempts >= 10 ? "failed" : "pending",
              attempts,
              lastError: String(e),
              nextAttemptAt: Date.now() + Math.min(60000, 1000 * Math.pow(2, Math.max(0, attempts - 1))),
            });
            break;
          }
        }
      }
    }
    try { await this.pull(); } catch { /* offline pull; retry later */ }
    try {
      await this.numbers.reconcileAll();
    } catch {
      // ignore
    }
  }

  async pull(since?: number): Promise<PulledBundle[]> {
    const start = since ?? (Number(await getMeta(this.store, "lastAcceptedSeq")) || 0);
    let cursor = start;
    const all: PulledBundle[] = [];
    while (true) {
      const res: any = await this.transport.pull(cursor, 200);
      const bundles = (res.bundles ?? []) as PulledBundle[];
      all.push(...bundles);
      cursor = res.nextSince ?? cursor;
      if (bundles.length < 200) break;
    }

    await this.store.transaction(["bundles", "events", "meta"], async () => {
      for (const b of all) {
        const row: StoredBundleRow = {
          bundleId: b.bundleId,
          companyId: this.config.companyId ?? "",
          ledgerStreamId: this.config.ledgerStreamId,
          deviceId: b.deviceId,
          userId: "",
          period: "",
          devicePrevHash: b.devicePrevHash,
          payloadHash: b.payloadHash,
          bundleHash: b.bundleHash,
          eventCount: b.payload.length,
          schemaVersion: 1,
          bundleFormatVersion: 1,
          createdAt: b.createdAt,
          status: "accepted",
          acceptedSeq: b.acceptedSeq,
          hubSeq: b.hubSeq,
          chainHash: b.chainHash,
          payload: b.payload,
        };
        await this.store.bundles.put(row);
        for (const e of b.payload) {
          await this.store.events.put({
            eventId: e.id,
            bundleId: b.bundleId,
            type: e.type,
            schemaVersion: e.schemaVersion,
            occurredAt: e.occurredAt ?? null,
            data: e.data,
            acceptedSeq: b.acceptedSeq,
          });
        }
      }
      if (all.length > 0) {
        const maxAccepted = all.reduce((m, b) => Math.max(m, b.acceptedSeq), 0);
        const current = Number(await getMeta(this.store, "lastAcceptedSeq")) || 0;
        if (maxAccepted > current) await setMeta(this.store, "lastAcceptedSeq", String(maxAccepted));
      }
    });

    return all;
  }

  async rebuild(projector?: Projector): Promise<{ ok: boolean; bundles: number; events: number; errors: string[]; manifest?: Manifest }> {
    const bundles = await this.pull(0);
    const manifest = await this.transport.manifest();
    const verification = await verifyAll(bundles, manifest);
    if (!verification.ok) {
      return { ok: false, bundles: bundles.length, events: bundles.reduce((n, b) => n + b.payload.length, 0), errors: verification.errors, manifest };
    }

    if (projector?.reset) await projector.reset();
    const sorted = [...bundles].sort((a, b) => a.acceptedSeq - b.acceptedSeq);
    for (const b of sorted) {
      for (const e of b.payload) {
        await projector?.apply?.(e, { bundle: b });
      }
    }
    const snapshot = projector?.snapshot ? await projector.snapshot() : null;

    return {
      ok: true,
      bundles: bundles.length,
      events: bundles.reduce((n, b) => n + b.payload.length, 0),
      errors: [],
      manifest,
      ...(snapshot !== null ? { snapshot } : {}),
    } as any;
  }

  async status(): Promise<StatusResult> {
    return this.transport.status();
  }

  async manifest(): Promise<Manifest> {
    return this.transport.manifest();
  }

  private async rechainDevice(deviceId: string): Promise<void> {
    const acceptedHead = await getMeta(this.store, `acceptedHead:${deviceId}`);
    const pendingRows = await this.store.outbox.byStatus(["pending", "failed"]);
    const pendingForDevice: { row: any; bundleRow: any }[] = [];
    for (const row of pendingRows) {
      const bundleRow = await this.store.bundles.get(row.bundleId);
      if (!bundleRow?.rawBundle || bundleRow.deviceId !== deviceId) continue;
      if (bundleRow.status === "accepted" || bundleRow.status === "quarantined") continue;
      pendingForDevice.push({ row, bundleRow });
    }
    pendingForDevice.sort((a, b) => (a.row.localSeq ?? 0) - (b.row.localSeq ?? 0));

    let localHead = acceptedHead ?? null;
    const replacements: { oldBundleId: string; oldOutbox: any; bundle: any; localSeq: number; captures: any[] }[] = [];
    for (const item of pendingForDevice) {
      const oldBundle = item.bundleRow.rawBundle;
      const payload = oldBundle.payload;
      const payloadHashValue = await payloadHash(payload);
      const newBundleId = newId("bdl");
      const partial: any = {
        bundleId: newBundleId,
        companyId: oldBundle.companyId,
        ledgerStreamId: oldBundle.ledgerStreamId,
        deviceId: oldBundle.deviceId,
        userId: oldBundle.userId,
        period: oldBundle.period,
        devicePrevHash: localHead,
        payloadHash: payloadHashValue,
        eventCount: oldBundle.eventCount,
        schemaVersion: oldBundle.schemaVersion,
        bundleFormatVersion: oldBundle.bundleFormatVersion,
        createdAt: oldBundle.createdAt,
        payload,
      };
      const bundleHashValue = await bundleHashFromBundle(partial);
      const newBundle = { ...partial, bundleHash: bundleHashValue };

      const captures = await this.store.captures.byBundleId(item.row.bundleId);
      replacements.push({
        oldBundleId: item.row.bundleId,
        oldOutbox: item.row,
        bundle: newBundle,
        localSeq: item.row.localSeq,
        captures,
      });
      localHead = newBundle.bundleHash;
    }

    await this.store.transaction(["bundles", "outbox", "captures", "meta"], async () => {
      for (const rep of replacements) {
        const bundleRow: any = {
          bundleId: rep.bundle.bundleId,
          companyId: rep.bundle.companyId,
          ledgerStreamId: rep.bundle.ledgerStreamId,
          deviceId: rep.bundle.deviceId,
          userId: rep.bundle.userId,
          period: rep.bundle.period,
          devicePrevHash: rep.bundle.devicePrevHash,
          payloadHash: rep.bundle.payloadHash,
          bundleHash: rep.bundle.bundleHash,
          eventCount: rep.bundle.eventCount,
          schemaVersion: rep.bundle.schemaVersion,
          bundleFormatVersion: rep.bundle.bundleFormatVersion,
          createdAt: rep.bundle.createdAt,
          status: "pending",
          acceptedSeq: null,
          hubSeq: null,
          chainHash: null,
          payload: rep.bundle.payload,
          rawBundle: rep.bundle,
        };
        await this.store.bundles.put(bundleRow);
        await this.store.bundles.delete(rep.oldBundleId);
        await this.store.outbox.put({
          bundleId: rep.bundle.bundleId,
          status: "pending",
          attempts: rep.oldOutbox.attempts,
          lastError: null,
          nextAttemptAt: Date.now(),
          localSeq: rep.localSeq,
        });
        await this.store.outbox.delete(rep.oldBundleId);
        for (const cap of rep.captures) {
          await this.store.captures.put({ ...cap, bundleId: rep.bundle.bundleId });
        }
      }
      if (localHead) {
        await setMeta(this.store, `localHead:${deviceId}`, localHead);
      } else {
        await this.store.meta.delete(`localHead:${deviceId}`);
      }
    });
  }

  private async getDevicePrevHash(deviceId: string): Promise<string | null> {
    return getMeta(this.store, `devicePrevHash:${deviceId}`);
  }

  private async setDevicePrevHash(deviceId: string, value: string): Promise<void> {
    await setMeta(this.store, `devicePrevHash:${deviceId}`, value);
  }
}

export function toLedgerEvent(input: BridgeEventInput, id: string, occurredAt: string): LedgerEvent {
  let data: unknown;
  if (input.data !== undefined) data = input.data;
  else data = { meta: input.meta ?? {}, payload: input.payload };
  return {
    id,
    type: input.type,
    schemaVersion: input.schemaVersion ?? 1,
    occurredAt,
    data,
  };
}
