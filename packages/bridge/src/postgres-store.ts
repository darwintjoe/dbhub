// Postgres implementation of the BridgeStore contract (also covers Supabase,
// which is Postgres). The adapter depends only on the PgDriver interface, never
// on a concrete driver.
//
// Naming: tables are snake_case; all columns are quoted camelCase so they map
// one-to-one onto the row types in store-interface.ts. No per-company schema
// prefix is ever applied: companyId stays an ordinary column.
//
// Schema is additive and idempotent: every DDL statement is CREATE ... IF NOT
// EXISTS, and the version is recorded in a schema_migrations table (v1).
//
// JSONB columns (payload, rawBundle, events.data) are written with
// JSON.stringify and parsed on read. Drivers may hand back JSONB already
// parsed (pg does), so parseJson accepts both forms. The JSON is byte-identical
// to the wire format, so hash inputs are unchanged.

import type {
  BridgeStore,
  StoredBundleRow,
  StoredEventRow,
  OutboxRow,
  CaptureRow,
  NumberBlockRow,
  ConsumedNumberRow,
} from "./store-interface";
import type { BundleV1 } from "./types";
import type { PgDriver } from "./postgres-driver";

const SCHEMA_VERSION = 1;

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  applied_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS meta (
  "key" TEXT PRIMARY KEY,
  "value" TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS bundles (
  "bundleId" TEXT PRIMARY KEY,
  "companyId" TEXT,
  "ledgerStreamId" TEXT,
  "deviceId" TEXT,
  "userId" TEXT,
  "period" TEXT,
  "devicePrevHash" TEXT,
  "payloadHash" TEXT,
  "bundleHash" TEXT,
  "eventCount" INTEGER,
  "schemaVersion" INTEGER,
  "bundleFormatVersion" INTEGER,
  "createdAt" TEXT,
  "status" TEXT,
  "acceptedSeq" BIGINT,
  "hubSeq" BIGINT,
  "chainHash" TEXT,
  "payload" JSONB,
  "rawBundle" JSONB
);
CREATE TABLE IF NOT EXISTS outbox (
  "bundleId" TEXT PRIMARY KEY,
  "status" TEXT NOT NULL DEFAULT 'pending',
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "lastError" TEXT,
  "nextAttemptAt" BIGINT NOT NULL DEFAULT 0,
  "localSeq" BIGINT NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS captures (
  "captureId" TEXT PRIMARY KEY,
  "eventId" TEXT,
  "bundleId" TEXT
);
CREATE TABLE IF NOT EXISTS events (
  "eventId" TEXT PRIMARY KEY,
  "bundleId" TEXT,
  "type" TEXT,
  "schemaVersion" INTEGER,
  "occurredAt" TEXT,
  "data" JSONB,
  "acceptedSeq" BIGINT
);
CREATE TABLE IF NOT EXISTS number_blocks (
  "blockId" TEXT PRIMARY KEY,
  "docType" TEXT,
  "prefix" TEXT,
  "rangeFrom" BIGINT,
  "rangeTo" BIGINT,
  "nextValue" BIGINT,
  "consumedCount" INTEGER,
  "status" TEXT
);
CREATE TABLE IF NOT EXISTS consumed_numbers (
  "idempotencyKey" TEXT PRIMARY KEY,
  "blockId" TEXT,
  "number" BIGINT
);
CREATE INDEX IF NOT EXISTS "idx_bundles_bundleId" ON "bundles" ("bundleId");
CREATE INDEX IF NOT EXISTS "idx_bundles_deviceId" ON "bundles" ("deviceId");
CREATE INDEX IF NOT EXISTS "idx_bundles_acceptedSeq" ON "bundles" ("acceptedSeq");
CREATE INDEX IF NOT EXISTS "idx_bundles_status" ON "bundles" ("status");
CREATE INDEX IF NOT EXISTS "idx_outbox_bundleId" ON "outbox" ("bundleId");
CREATE INDEX IF NOT EXISTS "idx_outbox_status" ON "outbox" ("status");
CREATE INDEX IF NOT EXISTS "idx_outbox_localSeq" ON "outbox" ("localSeq");
CREATE INDEX IF NOT EXISTS "idx_captures_captureId" ON "captures" ("captureId");
CREATE INDEX IF NOT EXISTS "idx_captures_bundleId" ON "captures" ("bundleId");
CREATE INDEX IF NOT EXISTS "idx_events_eventId" ON "events" ("eventId");
CREATE INDEX IF NOT EXISTS "idx_events_bundleId" ON "events" ("bundleId");
CREATE INDEX IF NOT EXISTS "idx_events_acceptedSeq" ON "events" ("acceptedSeq");
CREATE INDEX IF NOT EXISTS "idx_number_blocks_blockId" ON "number_blocks" ("blockId");
CREATE INDEX IF NOT EXISTS "idx_number_blocks_status" ON "number_blocks" ("status");
CREATE INDEX IF NOT EXISTS "idx_consumed_numbers_idempotencyKey" ON "consumed_numbers" ("idempotencyKey");
CREATE INDEX IF NOT EXISTS "idx_consumed_numbers_blockId" ON "consumed_numbers" ("blockId");
`;

const BUNDLE_COLUMNS = [
  "bundleId",
  "companyId",
  "ledgerStreamId",
  "deviceId",
  "userId",
  "period",
  "devicePrevHash",
  "payloadHash",
  "bundleHash",
  "eventCount",
  "schemaVersion",
  "bundleFormatVersion",
  "createdAt",
  "status",
  "acceptedSeq",
  "hubSeq",
  "chainHash",
  "payload",
  "rawBundle",
] as const;

const OUTBOX_COLUMNS = ["bundleId", "status", "attempts", "lastError", "nextAttemptAt", "localSeq"] as const;
const NUMBER_BLOCK_COLUMNS = [
  "blockId",
  "docType",
  "prefix",
  "rangeFrom",
  "rangeTo",
  "nextValue",
  "consumedCount",
  "status",
] as const;

function q(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function jsonParam(value: unknown): unknown {
  if (value === undefined) return null;
  return JSON.stringify(value) ?? null;
}

function parseJson<T = unknown>(value: unknown): T | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value === "string") {
    if (value.length === 0) return undefined;
    return JSON.parse(value) as T;
  }
  return value as T;
}

function scalarParam(value: unknown): unknown {
  if (value === undefined || value === null) return null;
  if (typeof value === "string" || typeof value === "number" || typeof value === "bigint") return value;
  if (typeof value === "boolean") return value;
  return JSON.stringify(value) ?? null;
}

function str(value: unknown, fallback = ""): string {
  if (value === null || value === undefined) return fallback;
  return typeof value === "string" ? value : String(value);
}

function num(value: unknown, fallback = 0): number {
  if (value === null || value === undefined) return fallback;
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function nullableNum(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

function nullableStr(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return typeof value === "string" ? value : String(value);
}

function rowValue(row: unknown, key: string): unknown {
  if (!row || typeof row !== "object") return undefined;
  return (row as Record<string, unknown>)[key];
}

function upsertSql(table: string, columns: readonly string[], pk: string): string {
  const names = columns.map(q).join(", ");
  const placeholders = columns.map((_, i) => `$${i + 1}`).join(", ");
  const updates = columns
    .filter((column) => column !== pk)
    .map((column) => `${q(column)} = EXCLUDED.${q(column)}`)
    .join(", ");
  const conflict = updates ? `DO UPDATE SET ${updates}` : "DO NOTHING";
  return `INSERT INTO ${q(table)} (${names}) VALUES (${placeholders}) ON CONFLICT (${q(pk)}) ${conflict}`;
}

export class PostgresStore implements BridgeStore {
  readonly driver: PgDriver;
  private opened = false;
  private txDepth = 0;

  constructor(driver: PgDriver) {
    this.driver = driver;
  }

  async open(): Promise<void> {
    if (this.opened) return;
    await this.driver.query(SCHEMA_SQL);
    await this.driver.query(
      "INSERT INTO schema_migrations (version, applied_at) VALUES ($1, $2) ON CONFLICT (version) DO NOTHING",
      [SCHEMA_VERSION, new Date().toISOString()],
    );
    this.opened = true;
  }

  meta = {
    get: async (key: string): Promise<string | null> => {
      const result = await this.driver.query(`SELECT "value" FROM "meta" WHERE "key" = $1`, [key]);
      if (result.rows.length === 0) return null;
      return nullableStr(rowValue(result.rows[0], "value"));
    },
    set: async (key: string, value: string): Promise<void> => {
      await this.driver.query(
        `INSERT INTO "meta" ("key", "value") VALUES ($1, $2) ON CONFLICT ("key") DO UPDATE SET "value" = EXCLUDED."value"`,
        [key, value],
      );
    },
    delete: async (key: string): Promise<void> => {
      await this.driver.query(`DELETE FROM "meta" WHERE "key" = $1`, [key]);
    },
  };

  bundles = {
    put: async (row: StoredBundleRow): Promise<void> => {
      await this.driver.query(upsertSql("bundles", BUNDLE_COLUMNS, "bundleId"), [
        row.bundleId,
        row.companyId ?? null,
        row.ledgerStreamId ?? null,
        row.deviceId ?? null,
        row.userId ?? null,
        row.period ?? null,
        row.devicePrevHash ?? null,
        row.payloadHash ?? null,
        row.bundleHash ?? null,
        row.eventCount ?? 0,
        row.schemaVersion ?? 1,
        row.bundleFormatVersion ?? 1,
        row.createdAt ?? null,
        row.status ?? "pending",
        row.acceptedSeq ?? null,
        row.hubSeq ?? null,
        row.chainHash ?? null,
        jsonParam(row.payload ?? []),
        jsonParam(row.rawBundle),
      ]);
    },
    get: async (id: string): Promise<StoredBundleRow | undefined> => {
      const result = await this.driver.query(`SELECT * FROM "bundles" WHERE "bundleId" = $1`, [id]);
      if (result.rows.length === 0) return undefined;
      return this.mapBundle(result.rows[0]);
    },
    delete: async (id: string): Promise<void> => {
      await this.driver.query(`DELETE FROM "bundles" WHERE "bundleId" = $1`, [id]);
    },
    update: async (id: string, patch: Partial<StoredBundleRow>): Promise<void> => {
      await this.updateRow("bundles", "bundleId", id, patch, BUNDLE_COLUMNS, ["payload", "rawBundle"]);
    },
    toArray: async (): Promise<StoredBundleRow[]> => {
      const result = await this.driver.query(`SELECT * FROM "bundles"`);
      return result.rows.map((row) => this.mapBundle(row));
    },
    byDevice: async (deviceId: string): Promise<StoredBundleRow[]> => {
      const result = await this.driver.query(`SELECT * FROM "bundles" WHERE "deviceId" = $1`, [deviceId]);
      return result.rows.map((row) => this.mapBundle(row));
    },
  };

  outbox = {
    put: async (row: OutboxRow): Promise<void> => {
      await this.driver.query(upsertSql("outbox", OUTBOX_COLUMNS, "bundleId"), [
        row.bundleId,
        row.status,
        row.attempts ?? 0,
        row.lastError ?? null,
        row.nextAttemptAt ?? 0,
        row.localSeq ?? 0,
      ]);
    },
    get: async (id: string): Promise<OutboxRow | undefined> => {
      const result = await this.driver.query(`SELECT * FROM "outbox" WHERE "bundleId" = $1`, [id]);
      if (result.rows.length === 0) return undefined;
      return this.mapOutbox(result.rows[0]);
    },
    update: async (id: string, patch: Partial<OutboxRow>): Promise<void> => {
      await this.updateRow("outbox", "bundleId", id, patch, OUTBOX_COLUMNS, []);
    },
    delete: async (id: string): Promise<void> => {
      await this.driver.query(`DELETE FROM "outbox" WHERE "bundleId" = $1`, [id]);
    },
    toArray: async (): Promise<OutboxRow[]> => {
      const result = await this.driver.query(`SELECT * FROM "outbox"`);
      return result.rows.map((row) => this.mapOutbox(row));
    },
    byStatus: async (statuses: string[]): Promise<OutboxRow[]> => {
      if (statuses.length === 0) return [];
      const placeholders = statuses.map((_, i) => `$${i + 1}`).join(", ");
      const result = await this.driver.query(
        `SELECT * FROM "outbox" WHERE "status" IN (${placeholders})`,
        statuses,
      );
      return result.rows.map((row) => this.mapOutbox(row));
    },
    byDevice: async (deviceId: string): Promise<OutboxRow[]> => {
      const result = await this.driver.query(
        `SELECT o.* FROM "outbox" o JOIN "bundles" b ON b."bundleId" = o."bundleId" WHERE b."deviceId" = $1`,
        [deviceId],
      );
      return result.rows.map((row) => this.mapOutbox(row));
    },
  };

  captures = {
    get: async (captureId: string): Promise<CaptureRow | undefined> => {
      const result = await this.driver.query(`SELECT * FROM "captures" WHERE "captureId" = $1`, [captureId]);
      if (result.rows.length === 0) return undefined;
      return this.mapCapture(result.rows[0]);
    },
    put: async (row: CaptureRow): Promise<void> => {
      await this.driver.query(
        `INSERT INTO "captures" ("captureId", "eventId", "bundleId") VALUES ($1, $2, $3) ON CONFLICT ("captureId") DO UPDATE SET "eventId" = EXCLUDED."eventId", "bundleId" = EXCLUDED."bundleId"`,
        [row.captureId, row.eventId ?? null, row.bundleId ?? null],
      );
    },
    byBundleId: async (bundleId: string): Promise<CaptureRow[]> => {
      const result = await this.driver.query(`SELECT * FROM "captures" WHERE "bundleId" = $1`, [bundleId]);
      return result.rows.map((row) => this.mapCapture(row));
    },
  };

  events = {
    put: async (row: StoredEventRow): Promise<void> => {
      await this.driver.query(
        `INSERT INTO "events" ("eventId", "bundleId", "type", "schemaVersion", "occurredAt", "data", "acceptedSeq") VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT ("eventId") DO UPDATE SET "bundleId" = EXCLUDED."bundleId", "type" = EXCLUDED."type", "schemaVersion" = EXCLUDED."schemaVersion", "occurredAt" = EXCLUDED."occurredAt", "data" = EXCLUDED."data", "acceptedSeq" = EXCLUDED."acceptedSeq"`,
        [
          row.eventId,
          row.bundleId ?? null,
          row.type ?? null,
          row.schemaVersion ?? 1,
          row.occurredAt ?? null,
          jsonParam(row.data),
          row.acceptedSeq ?? 0,
        ],
      );
    },
  };

  numberBlocks = {
    put: async (row: NumberBlockRow): Promise<void> => {
      await this.driver.query(upsertSql("number_blocks", NUMBER_BLOCK_COLUMNS, "blockId"), [
        row.blockId,
        row.docType ?? null,
        row.prefix ?? null,
        row.rangeFrom ?? 0,
        row.rangeTo ?? 0,
        row.nextValue ?? 0,
        row.consumedCount ?? 0,
        row.status ?? null,
      ]);
    },
    update: async (id: string, patch: Partial<NumberBlockRow>): Promise<void> => {
      await this.updateRow("number_blocks", "blockId", id, patch, NUMBER_BLOCK_COLUMNS, []);
    },
    toArray: async (): Promise<NumberBlockRow[]> => {
      const result = await this.driver.query(`SELECT * FROM "number_blocks"`);
      return result.rows.map((row) => this.mapNumberBlock(row));
    },
    byStatus: async (status: string): Promise<NumberBlockRow[]> => {
      const result = await this.driver.query(`SELECT * FROM "number_blocks" WHERE "status" = $1`, [status]);
      return result.rows.map((row) => this.mapNumberBlock(row));
    },
  };

  consumedNumbers = {
    get: async (id: string): Promise<ConsumedNumberRow | undefined> => {
      const result = await this.driver.query(
        `SELECT * FROM "consumed_numbers" WHERE "idempotencyKey" = $1`,
        [id],
      );
      if (result.rows.length === 0) return undefined;
      return this.mapConsumedNumber(result.rows[0]);
    },
    put: async (row: ConsumedNumberRow): Promise<void> => {
      await this.driver.query(
        `INSERT INTO "consumed_numbers" ("idempotencyKey", "blockId", "number") VALUES ($1, $2, $3) ON CONFLICT ("idempotencyKey") DO UPDATE SET "blockId" = EXCLUDED."blockId", "number" = EXCLUDED."number"`,
        [row.idempotencyKey, row.blockId ?? null, row.number ?? 0],
      );
    },
    byBlockId: async (blockId: string): Promise<ConsumedNumberRow[]> => {
      const result = await this.driver.query(
        `SELECT * FROM "consumed_numbers" WHERE "blockId" = $1`,
        [blockId],
      );
      return result.rows.map((row) => this.mapConsumedNumber(row));
    },
  };

  async transaction(_tableNames: string[], fn: () => Promise<void>): Promise<void> {
    if (this.txDepth > 0) {
      throw new Error("PG-TX-001: nested transactions are not supported");
    }
    this.txDepth += 1;
    try {
      await this.driver.transaction(fn);
    } finally {
      this.txDepth -= 1;
    }
  }

  private async updateRow(
    table: string,
    idColumn: string,
    id: string,
    patch: object,
    allowed: readonly string[],
    jsonColumns: readonly string[],
  ): Promise<void> {
    const sets: string[] = [];
    const params: unknown[] = [];
    for (const [key, value] of Object.entries(patch as Record<string, unknown>)) {
      if (!allowed.includes(key)) continue;
      params.push(jsonColumns.includes(key) ? jsonParam(value) : scalarParam(value));
      sets.push(`${q(key)} = $${params.length}`);
    }
    if (sets.length === 0) return;

    const existing = await this.driver.query(
      `SELECT 1 AS present FROM ${q(table)} WHERE ${q(idColumn)} = $1`,
      [id],
    );
    if (existing.rows.length === 0) throw new Error(`${table} not found: ${id}`);

    params.push(id);
    await this.driver.query(
      `UPDATE ${q(table)} SET ${sets.join(", ")} WHERE ${q(idColumn)} = $${params.length}`,
      params,
    );
  }

  private mapBundle(row: unknown): StoredBundleRow {
    const payload = parseJson(rowValue(row, "payload"));
    const rawBundle = parseJson<BundleV1>(rowValue(row, "rawBundle"));
    const mapped: StoredBundleRow = {
      bundleId: str(rowValue(row, "bundleId")),
      companyId: str(rowValue(row, "companyId")),
      ledgerStreamId: str(rowValue(row, "ledgerStreamId")),
      deviceId: str(rowValue(row, "deviceId")),
      userId: str(rowValue(row, "userId")),
      period: str(rowValue(row, "period")),
      devicePrevHash: nullableStr(rowValue(row, "devicePrevHash")),
      payloadHash: str(rowValue(row, "payloadHash")),
      bundleHash: str(rowValue(row, "bundleHash")),
      eventCount: num(rowValue(row, "eventCount")),
      schemaVersion: num(rowValue(row, "schemaVersion"), 1),
      bundleFormatVersion: num(rowValue(row, "bundleFormatVersion"), 1),
      createdAt: str(rowValue(row, "createdAt")),
      status: str(rowValue(row, "status"), "pending"),
      acceptedSeq: nullableNum(rowValue(row, "acceptedSeq")),
      hubSeq: nullableNum(rowValue(row, "hubSeq")),
      chainHash: nullableStr(rowValue(row, "chainHash")),
      payload: Array.isArray(payload) ? (payload as StoredBundleRow["payload"]) : [],
    };
    if (rawBundle !== undefined) mapped.rawBundle = rawBundle;
    return mapped;
  }

  private mapOutbox(row: unknown): OutboxRow {
    return {
      bundleId: str(rowValue(row, "bundleId")),
      status: str(rowValue(row, "status"), "pending") as OutboxRow["status"],
      attempts: num(rowValue(row, "attempts")),
      lastError: nullableStr(rowValue(row, "lastError")),
      nextAttemptAt: num(rowValue(row, "nextAttemptAt")),
      localSeq: num(rowValue(row, "localSeq")),
    };
  }

  private mapCapture(row: unknown): CaptureRow {
    return {
      captureId: str(rowValue(row, "captureId")),
      eventId: str(rowValue(row, "eventId")),
      bundleId: str(rowValue(row, "bundleId")),
    };
  }

  private mapNumberBlock(row: unknown): NumberBlockRow {
    return {
      blockId: str(rowValue(row, "blockId")),
      docType: str(rowValue(row, "docType")),
      prefix: str(rowValue(row, "prefix")),
      rangeFrom: num(rowValue(row, "rangeFrom")),
      rangeTo: num(rowValue(row, "rangeTo")),
      nextValue: num(rowValue(row, "nextValue")),
      consumedCount: num(rowValue(row, "consumedCount")),
      status: str(rowValue(row, "status")),
    };
  }

  private mapConsumedNumber(row: unknown): ConsumedNumberRow {
    return {
      idempotencyKey: str(rowValue(row, "idempotencyKey")),
      blockId: str(rowValue(row, "blockId")),
      number: num(rowValue(row, "number")),
    };
  }
}
