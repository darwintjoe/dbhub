export type JsonValue = unknown;

export interface LedgerEvent {
  id: string;
  type: string;
  schemaVersion: number;
  occurredAt?: string;
  data: unknown;
}

export interface BundleV1 {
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
  signature?: string;
  payload: LedgerEvent[];
}

export interface HubIngestResult {
  status: "accepted" | "pending_parent" | "quarantined" | "duplicate";
  hubSeq?: number;
  chainHash?: string;
  reason?: string;
}

export interface PulledBundle {
  acceptedSeq: number;
  hubSeq: number;
  bundleId: string;
  deviceId: string;
  devicePrevHash: string | null;
  payloadHash: string;
  bundleHash: string;
  chainPrevHash: string | null;
  chainHash: string;
  createdAt: string;
  payload: LedgerEvent[];
}

export interface PullResult {
  bundles: PulledBundle[];
  nextSince: number;
}

export interface Manifest {
  manifestId: string;
  companyId: string;
  ledgerStreamId: string;
  replicaId: string;
  replicaType: string;
  latestBundleId: string | null;
  latestBundleHash: string | null;
  latestHubSeq: number;
  latestChainHash: string | null;
  latestAcceptedSeq: number;
  latestSnapshotId: string | null;
  latestClosedPeriod: string | null;
  schemaVersion: number;
  bundleFormatVersion: number;
  updatedAt: string;
}

export interface StatusResult {
  version: string;
  companyId: string;
  counts: Record<string, number>;
  chain: { latestAcceptedSeq: number; latestHubSeq: number; latestChainHash: string | null };
  dataSafety?: { level: string; score: number; label: string; message: string; action: string };
  [key: string]: unknown;
}

export interface DelegatedBlock {
  blockId: string;
  docType: string;
  prefix: string;
  rangeFrom: number;
  rangeTo: number;
  expiresAt: string;
  quotaLimit: number;
  quotaUsed: number;
}

export interface BlockStatus {
  blockId: string;
  docType: string;
  prefix: string;
  rangeFrom: number;
  rangeTo: number;
  nextValue: number;
  expiresAt: string | null;
  status: string;
  quotaLimit: number;
  quotaUsed: number;
  issued: number;
  voided: number;
  abandoned: number;
  consumed: number;
}

export type ClaimResult =
  | { status: "paired"; deviceId: string; token: string; hub: string; endpoints?: unknown; tlsFingerprint?: string | null }
  | { status: "awaiting_approval"; pairingId: string };

export interface BridgeEventInput {
  type: string;
  payload?: unknown;
  meta?: Record<string, unknown>;
  data?: unknown;
  captureId?: string;
  occurredAt?: string;
  userId?: string;
  schemaVersion?: number;
}

export interface BridgeConfig {
  hubUrl: string;
  companyId?: string;
  deviceId?: string;
  deviceToken?: string;
  ledgerStreamId: string;
  userId?: string;
  dbName?: string;
  numberBlockSize?: number;
  fetchImpl?: typeof fetch;
}

export interface TokenStore {
  get(): Promise<string | null>;
  set(token: string): Promise<void>;
  clear(): Promise<void>;
}

export interface AppendResult {
  eventId: string;
  bundleId: string;
  bundleHash: string;
  duplicate?: boolean;
  ingestResult: null;
}

export interface Projector {
  reset?(): Promise<void> | void;
  apply(event: LedgerEvent, context?: { bundle?: PulledBundle }): Promise<void> | void;
  snapshot?(): Promise<unknown> | unknown;
}
