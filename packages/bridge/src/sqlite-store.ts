// SQLite implementation of the BridgeStore contract.
//
// The adapter depends only on the SqliteDriver interface (./sqlite-driver.ts),
// never on a concrete driver, so the same core runs on Node's built-in SQLite
// module, on browser SQLite (wa-sqlite) and on React Native SQLite.
//
// Schema is additive and idempotent: every statement is CREATE ... IF NOT
// EXISTS, and the schema version is recorded in SQLite's own `user_version`
// pragma. Re-opening an existing database never drops or rewrites data.
//
// JSON columns (bundle payload, raw bundle, event data) are plain JSON text,
// written with JSON.stringify and read with JSON.parse. The stored JSON is
// byte-identical to what the wire format carries, so hashing inputs are
// unchanged.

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
import type { SqliteDriver, SqliteValue } from "./sqlite-driver";

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS bundles (
  bundleId TEXT PRIMARY KEY,
  companyId TEXT,
  ledgerStreamId TEXT,
  deviceId TEXT,
  userId TEXT,
  period TEXT,
  devicePrevHash TEXT,
  payloadHash TEXT,
  bundleHash TEXT,
  eventCount INTEGER,
  schemaVersion INTEGER,
  bundleFormatVersion INTEGER,
  createdAt TEXT,
  status TEXT,
  acceptedSeq INTEGER,
  hubSeq INTEGER,
  chainHash TEXT,
  payload TEXT,
  rawBundle TEXT
);

CREATE TABLE IF NOT EXISTS outbox (
  bundleId TEXT PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  lastError TEXT,
  nextAttemptAt INTEGER NOT NULL DEFAULT 0,
  localSeq INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS captures (
  captureId TEXT PRIMARY KEY,
  eventId TEXT,
  bundleId TEXT
);

CREATE TABLE IF NOT EXISTS events (
  eventId TEXT PRIMARY KEY,
  bundleId TEXT,
  type TEXT,
  schemaVersion INTEGER,
  occurredAt TEXT,
  data TEXT,
  acceptedSeq INTEGER
);

CREATE TABLE IF NOT EXISTS number_blocks (
  blockId TEXT PRIMARY KEY,
  docType TEXT,
  prefix TEXT,
  rangeFrom INTEGER,
  rangeTo INTEGER,
  nextValue INTEGER,
  consumedCount INTEGER,
  status TEXT
);

CREATE TABLE IF NOT EXISTS consumed_numbers (
  idempotencyKey TEXT PRIMARY KEY,
  blockId TEXT,
  number INTEGER
);

CREATE INDEX IF NOT EXISTS idx_bundles_bundleId ON bundles(bundleId);
CREATE INDEX IF NOT EXISTS idx_bundles_deviceId ON bundles(deviceId);
CREATE INDEX IF NOT EXISTS idx_bundles_acceptedSeq ON bundles(acceptedSeq);
CREATE INDEX IF NOT EXISTS idx_bundles_status ON bundles(status);
CREATE INDEX IF NOT EXISTS idx_outbox_bundleId ON outbox(bundleId);
CREATE INDEX IF NOT EXISTS idx_outbox_status ON outbox(status);
CREATE INDEX IF NOT EXISTS idx_outbox_localSeq ON outbox(localSeq);
CREATE INDEX IF NOT EXISTS idx_captures_captureId ON captures(captureId);
CREATE INDEX IF NOT EXISTS idx_captures_bundleId ON captures(bundleId);
CREATE INDEX IF NOT EXISTS idx_events_eventId ON events(eventId);
CREATE INDEX IF NOT EXISTS idx_events_bundleId ON events(bundleId);
CREATE INDEX IF NOT EXISTS idx_events_acceptedSeq ON events(acceptedSeq);
CREATE INDEX IF NOT EXISTS idx_number_blocks_blockId ON number_blocks(blockId);
CREATE INDEX IF NOT EXISTS idx_number_blocks_status ON number_blocks(status);
CREATE INDEX IF NOT EXISTS idx_consumed_numbers_idempotencyKey ON consumed_numbers(idempotencyKey);
CREATE INDEX IF NOT EXISTS idx_consumed_numbers_blockId ON consumed_numbers(blockId);
`;

const SCHEMA_VERSION = 1;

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

function jsonParam(value: unknown): SqliteValue {
  if (value === undefined) return null;
  return JSON.stringify(value) ?? null;
}

function parseJson(text: unknown): unknown {
  if (text === null || text === undefined) return undefined;
  if (typeof text !== "string") return text;
  if (text.length === 0) return undefined;
  return JSON.parse(text);
}

function scalarParam(value: unknown): SqliteValue {
  if (value === undefined || value === null) return null;
  if (typeof value === "string" || typeof value === "number" || typeof value === "bigint") return value;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (value instanceof Uint8Array) return value;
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

export class SqliteStore implements BridgeStore {
  readonly driver: SqliteDriver;
  private opened = false;
  private txDepth = 0;

  constructor(driver: SqliteDriver) {
    this.driver = driver;
  }

  async open(): Promise<void> {
    if (this.opened) return;
    await this.driver.exec(SCHEMA_SQL);
    const current = await this.readUserVersion();
    if (current < SCHEMA_VERSION) {
      await this.driver.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    }
    this.opened = true;
  }

  private async readUserVersion(): Promise<number> {
    const row = await this.driver.prepare("PRAGMA user_version").get();
    return num(rowValue(row, "user_version"), 0);
  }

  meta = {
    get: async (key: string): Promise<string | null> => {
      const row = await this.driver.prepare("SELECT value FROM meta WHERE key = ?").get(key);
      if (!row) return null;
      return nullableStr(rowValue(row, "value"));
    },
    set: async (key: string, value: string): Promise<void> => {
      await this.driver
        .prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)")
        .run(key, value);
    },
    delete: async (key: string): Promise<void> => {
      await this.driver.prepare("DELETE FROM meta WHERE key = ?").run(key);
    },
  };

  bundles = {
    put: async (row: StoredBundleRow): Promise<void> => {
      await this.driver
        .prepare(
          `INSERT OR REPLACE INTO bundles (${BUNDLE_COLUMNS.join(", ")}) VALUES (${BUNDLE_COLUMNS.map(() => "?").join(", ")})`,
        )
        .run(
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
        );
    },
    get: async (id: string): Promise<StoredBundleRow | undefined> => {
      const row = await this.driver.prepare("SELECT * FROM bundles WHERE bundleId = ?").get(id);
      if (!row) return undefined;
      return this.mapBundle(row);
    },
    delete: async (id: string): Promise<void> => {
      await this.driver.prepare("DELETE FROM bundles WHERE bundleId = ?").run(id);
    },
    update: async (id: string, patch: Partial<StoredBundleRow>): Promise<void> => {
      await this.updateRow("bundles", "bundleId", id, patch, BUNDLE_COLUMNS, ["payload", "rawBundle"]);
    },
    toArray: async (): Promise<StoredBundleRow[]> => {
      const rows = await this.driver.prepare("SELECT * FROM bundles").all();
      return rows.map((row) => this.mapBundle(row));
    },
    byDevice: async (deviceId: string): Promise<StoredBundleRow[]> => {
      const rows = await this.driver
        .prepare("SELECT * FROM bundles WHERE deviceId = ? ORDER BY rowid ASC")
        .all(deviceId);
      return rows.map((row) => this.mapBundle(row));
    },
  };

  outbox = {
    put: async (row: OutboxRow): Promise<void> => {
      await this.driver
        .prepare(
          `INSERT OR REPLACE INTO outbox (${OUTBOX_COLUMNS.join(", ")}) VALUES (${OUTBOX_COLUMNS.map(() => "?").join(", ")})`,
        )
        .run(
          row.bundleId,
          row.status,
          row.attempts ?? 0,
          row.lastError ?? null,
          row.nextAttemptAt ?? 0,
          row.localSeq ?? 0,
        );
    },
    get: async (id: string): Promise<OutboxRow | undefined> => {
      const row = await this.driver.prepare("SELECT * FROM outbox WHERE bundleId = ?").get(id);
      return row ? this.mapOutbox(row) : undefined;
    },
    update: async (id: string, patch: Partial<OutboxRow>): Promise<void> => {
      await this.updateRow("outbox", "bundleId", id, patch, OUTBOX_COLUMNS, []);
    },
    delete: async (id: string): Promise<void> => {
      await this.driver.prepare("DELETE FROM outbox WHERE bundleId = ?").run(id);
    },
    toArray: async (): Promise<OutboxRow[]> => {
      const rows = await this.driver.prepare("SELECT * FROM outbox ORDER BY rowid ASC").all();
      return rows.map((row) => this.mapOutbox(row));
    },
    byStatus: async (statuses: string[]): Promise<OutboxRow[]> => {
      if (statuses.length === 0) return [];
      const placeholders = statuses.map(() => "?").join(", ");
      const rows = await this.driver
        .prepare(`SELECT * FROM outbox WHERE status IN (${placeholders}) ORDER BY rowid ASC`)
        .all(...statuses);
      return rows.map((row) => this.mapOutbox(row));
    },
    byDevice: async (deviceId: string): Promise<OutboxRow[]> => {
      // JOIN instead of an IN (...) list: no bound on the number of bundles.
      const rows = await this.driver
        .prepare(
          "SELECT o.* FROM outbox o JOIN bundles b ON b.bundleId = o.bundleId WHERE b.deviceId = ? ORDER BY o.rowid ASC",
        )
        .all(deviceId);
      return rows.map((row) => this.mapOutbox(row));
    },
  };

  captures = {
    get: async (captureId: string): Promise<CaptureRow | undefined> => {
      const row = await this.driver.prepare("SELECT * FROM captures WHERE captureId = ?").get(captureId);
      if (!row) return undefined;
      return {
        captureId: str(rowValue(row, "captureId")),
        eventId: str(rowValue(row, "eventId")),
        bundleId: str(rowValue(row, "bundleId")),
      };
    },
    put: async (row: CaptureRow): Promise<void> => {
      await this.driver
        .prepare("INSERT OR REPLACE INTO captures (captureId, eventId, bundleId) VALUES (?, ?, ?)")
        .run(row.captureId, row.eventId ?? null, row.bundleId ?? null);
    },
    byBundleId: async (bundleId: string): Promise<CaptureRow[]> => {
      const rows = await this.driver
        .prepare("SELECT * FROM captures WHERE bundleId = ? ORDER BY rowid ASC")
        .all(bundleId);
      return rows.map((row) => ({
        captureId: str(rowValue(row, "captureId")),
        eventId: str(rowValue(row, "eventId")),
        bundleId: str(rowValue(row, "bundleId")),
      }));
    },
  };

  events = {
    put: async (row: StoredEventRow): Promise<void> => {
      await this.driver
        .prepare(
          "INSERT OR REPLACE INTO events (eventId, bundleId, type, schemaVersion, occurredAt, data, acceptedSeq) VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          row.eventId,
          row.bundleId ?? null,
          row.type ?? null,
          row.schemaVersion ?? 1,
          row.occurredAt ?? null,
          jsonParam(row.data),
          row.acceptedSeq ?? 0,
        );
    },
  };

  numberBlocks = {
    put: async (row: NumberBlockRow): Promise<void> => {
      await this.driver
        .prepare(
          `INSERT OR REPLACE INTO number_blocks (${NUMBER_BLOCK_COLUMNS.join(", ")}) VALUES (${NUMBER_BLOCK_COLUMNS.map(() => "?").join(", ")})`,
        )
        .run(
          row.blockId,
          row.docType ?? null,
          row.prefix ?? null,
          row.rangeFrom ?? 0,
          row.rangeTo ?? 0,
          row.nextValue ?? 0,
          row.consumedCount ?? 0,
          row.status ?? null,
        );
    },
    update: async (id: string, patch: Partial<NumberBlockRow>): Promise<void> => {
      await this.updateRow("number_blocks", "blockId", id, patch, NUMBER_BLOCK_COLUMNS, []);
    },
    toArray: async (): Promise<NumberBlockRow[]> => {
      const rows = await this.driver.prepare("SELECT * FROM number_blocks ORDER BY rowid ASC").all();
      return rows.map((row) => this.mapNumberBlock(row));
    },
    byStatus: async (status: string): Promise<NumberBlockRow[]> => {
      const rows = await this.driver
        .prepare("SELECT * FROM number_blocks WHERE status = ? ORDER BY rowid ASC")
        .all(status);
      return rows.map((row) => this.mapNumberBlock(row));
    },
  };

  consumedNumbers = {
    get: async (id: string): Promise<ConsumedNumberRow | undefined> => {
      const row = await this.driver
        .prepare("SELECT * FROM consumed_numbers WHERE idempotencyKey = ?")
        .get(id);
      if (!row) return undefined;
      return {
        idempotencyKey: str(rowValue(row, "idempotencyKey")),
        blockId: str(rowValue(row, "blockId")),
        number: num(rowValue(row, "number")),
      };
    },
    put: async (row: ConsumedNumberRow): Promise<void> => {
      await this.driver
        .prepare("INSERT OR REPLACE INTO consumed_numbers (idempotencyKey, blockId, number) VALUES (?, ?, ?)")
        .run(row.idempotencyKey, row.blockId ?? null, row.number ?? 0);
    },
    byBlockId: async (blockId: string): Promise<ConsumedNumberRow[]> => {
      const rows = await this.driver
        .prepare("SELECT * FROM consumed_numbers WHERE blockId = ? ORDER BY rowid ASC")
        .all(blockId);
      return rows.map((row) => ({
        idempotencyKey: str(rowValue(row, "idempotencyKey")),
        blockId: str(rowValue(row, "blockId")),
        number: num(rowValue(row, "number")),
      }));
    },
  };

  async transaction(_tableNames: string[], fn: () => Promise<void>): Promise<void> {
    if (this.txDepth > 0) {
      throw new Error("SQLITE-TX-001: nested transactions are not supported");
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
    const params: SqliteValue[] = [];
    for (const [key, value] of Object.entries(patch as Record<string, unknown>)) {
      if (!allowed.includes(key)) continue;
      sets.push(`${key} = ?`);
      params.push(jsonColumns.includes(key) ? jsonParam(value) : scalarParam(value));
    }
    if (sets.length === 0) return;

    const existing = await this.driver.prepare(`SELECT 1 AS present FROM ${table} WHERE ${idColumn} = ?`).get(id);
    if (!existing) throw new Error(`${table} not found: ${id}`);

    params.push(id);
    await this.driver.prepare(`UPDATE ${table} SET ${sets.join(", ")} WHERE ${idColumn} = ?`).run(...params);
  }

  private mapBundle(row: unknown): StoredBundleRow {
    const payload = parseJson(rowValue(row, "payload"));
    const rawBundle = parseJson(rowValue(row, "rawBundle"));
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
    if (rawBundle !== undefined) {
      mapped.rawBundle = rawBundle as BundleV1;
    }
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
}
