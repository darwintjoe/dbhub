import type { BundleV1, LedgerEvent, PulledBundle } from "./types";
import type { AppendResult } from "./types";

export interface MetaRow {
  key: string;
  value: string;
}

export interface StoredBundleRow {
  bundleId: string;
  companyId: string;
  ledgerStreamId: string;
  deviceId: string;
  userId: string;
  period: string;
  devicePrevHash: string | null;
  payloadHash: string;
  bundleHash: string;
  eventCount: number;
  schemaVersion: number;
  bundleFormatVersion: number;
  createdAt: string;
  status: string;
  acceptedSeq: number | null;
  hubSeq: number | null;
  chainHash: string | null;
  payload: LedgerEvent[];
  rawBundle?: BundleV1;
}

export interface StoredEventRow {
  eventId: string;
  bundleId: string;
  type: string;
  schemaVersion: number;
  occurredAt: string | null;
  data: unknown;
  acceptedSeq: number;
}

export interface OutboxRow {
  bundleId: string;
  status: "pending" | "done" | "failed" | "quarantined";
  attempts: number;
  lastError: string | null;
  nextAttemptAt: number;
  localSeq: number;
}

export interface CaptureRow {
  captureId: string;
  eventId: string;
  bundleId: string;
}

export interface NumberBlockRow {
  blockId: string;
  docType: string;
  prefix: string;
  rangeFrom: number;
  rangeTo: number;
  nextValue: number;
  consumedCount: number;
  status: string;
}

export interface ConsumedNumberRow {
  idempotencyKey: string;
  blockId: string;
  number: number;
}

export interface BridgeStore {
  open?(): Promise<void>;
  meta: {
    get(key: string): Promise<string | null>;
    set(key: string, value: string): Promise<void>;
    delete(key: string): Promise<void>;
  };
  bundles: {
    put(row: StoredBundleRow): Promise<void>;
    get(id: string): Promise<StoredBundleRow | undefined>;
    delete(id: string): Promise<void>;
    update(id: string, patch: Partial<StoredBundleRow>): Promise<void>;
    toArray(): Promise<StoredBundleRow[]>;
    byDevice(deviceId: string): Promise<StoredBundleRow[]>;
  };
  outbox: {
    put(row: OutboxRow): Promise<void>;
    get(id: string): Promise<OutboxRow | undefined>;
    update(id: string, patch: Partial<OutboxRow>): Promise<void>;
    delete(id: string): Promise<void>;
    toArray(): Promise<OutboxRow[]>;
    byStatus(statuses: string[]): Promise<OutboxRow[]>;
    byDevice(deviceId: string): Promise<OutboxRow[]>;
  };
  captures: {
    get(captureId: string): Promise<CaptureRow | undefined>;
    put(row: CaptureRow): Promise<void>;
    byBundleId(bundleId: string): Promise<CaptureRow[]>;
  };
  events: {
    put(row: StoredEventRow): Promise<void>;
  };
  numberBlocks: {
    put(row: NumberBlockRow): Promise<void>;
    update(id: string, patch: Partial<NumberBlockRow>): Promise<void>;
    toArray(): Promise<NumberBlockRow[]>;
    byStatus(status: string): Promise<NumberBlockRow[]>;
  };
  consumedNumbers: {
    get(id: string): Promise<ConsumedNumberRow | undefined>;
    put(row: ConsumedNumberRow): Promise<void>;
    byBlockId(blockId: string): Promise<ConsumedNumberRow[]>;
  };
  transaction(tableNames: string[], fn: () => Promise<void>): Promise<void>;
}

export async function getMeta(store: BridgeStore, key: string): Promise<string | null> {
  return store.meta.get(key);
}

export async function setMeta(store: BridgeStore, key: string, value: string): Promise<void> {
  await store.meta.set(key, value);
}

// Capture seam: explicit append is the only v1 adapter. DB-tail adapters (Dexie hooks,
// SQLite triggers/WAL, Postgres logical replication, Supabase Realtime) can implement
// this interface later without changing core.
export interface CaptureSource {
  // Explicit append is the only default. Polling / Realtime plugs are opt-in.
  readonly mode: "explicit" | "polling" | "supabase-realtime";
  append(input: unknown): Promise<AppendResult>;
}
