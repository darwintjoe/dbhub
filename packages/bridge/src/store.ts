import Dexie, { type Table } from "dexie";
import type {
  BridgeStore,
  MetaRow,
  StoredBundleRow,
  StoredEventRow,
  OutboxRow,
  CaptureRow,
  NumberBlockRow,
  ConsumedNumberRow,
} from "./store-interface";

export * from "./store-interface";

export class BridgeDb extends Dexie {
  meta!: Table<MetaRow, string>;
  bundles!: Table<StoredBundleRow, string>;
  events!: Table<StoredEventRow, string>;
  outbox!: Table<OutboxRow, string>;
  captures!: Table<CaptureRow, string>;
  numberBlocks!: Table<NumberBlockRow, string>;
  consumedNumbers!: Table<ConsumedNumberRow, string>;

  constructor(name: string) {
    super(name);
    this.version(1).stores({
      meta: "key",
      bundles: "bundleId, deviceId, acceptedSeq, devicePrevHash, bundleHash, status",
      events: "eventId, bundleId, acceptedSeq, type",
      outbox: "bundleId, status, nextAttemptAt",
      captures: "captureId, eventId, bundleId",
      numberBlocks: "blockId, docType, prefix, status",
      consumedNumbers: "idempotencyKey, blockId",
    });
    this.version(2).stores({
      meta: "key",
      bundles: "bundleId, deviceId, acceptedSeq, devicePrevHash, bundleHash, status",
      events: "eventId, bundleId, acceptedSeq, type",
      outbox: "bundleId, status, nextAttemptAt, localSeq",
      captures: "captureId, eventId, bundleId",
      numberBlocks: "blockId, docType, prefix, status",
      consumedNumbers: "idempotencyKey, blockId",
    }).upgrade(async (tx) => {
      const outboxTable = tx.table("outbox");
      const bundlesTable = tx.table("bundles");
      const rows = (await outboxTable.toArray()) as OutboxRow[];
      const byDevice = new Map<string, { row: OutboxRow; bundle: any }[]>();
      for (const row of rows) {
        if (typeof row.localSeq === "number") continue;
        const bundle = await bundlesTable.get(row.bundleId);
        const device = bundle?.deviceId ?? "unknown";
        const list = byDevice.get(device) ?? [];
        list.push({ row, bundle });
        byDevice.set(device, list);
      }
      for (const list of byDevice.values()) {
        list.sort((a, b) => {
          const ta = Date.parse(a.bundle?.createdAt ?? "") || 0;
          const tb = Date.parse(b.bundle?.createdAt ?? "") || 0;
          return ta - tb;
        });
        let seq = 0;
        for (const item of list) {
          seq += 1;
          await outboxTable.put({ ...item.row, localSeq: seq });
        }
      }
    });
  }
}

const TABLES: Record<string, keyof BridgeDb> = {
  meta: "meta",
  bundles: "bundles",
  outbox: "outbox",
  captures: "captures",
  events: "events",
  numberBlocks: "numberBlocks",
  consumedNumbers: "consumedNumbers",
};

export class DexieBridgeStore implements BridgeStore {
  db: BridgeDb;

  constructor(name: string) {
    this.db = new BridgeDb(name);
  }

  async open(): Promise<void> {
    await this.db.open();
  }

  meta = {
    get: async (key: string) => {
      const row = await this.db.meta.get(key);
      return row?.value ?? null;
    },
    set: async (key: string, value: string) => {
      await this.db.meta.put({ key, value });
    },
    delete: async (key: string) => {
      await this.db.meta.delete(key);
    },
  };

  bundles = {
    put: async (row: StoredBundleRow) => {
      await this.db.bundles.put(row);
    },
    get: async (id: string) => this.db.bundles.get(id),
    delete: async (id: string) => {
      await this.db.bundles.delete(id);
    },
    update: async (id: string, patch: Partial<StoredBundleRow>) => {
      await this.db.bundles.update(id, patch);
    },
    toArray: async () => this.db.bundles.toArray(),
    byDevice: async (deviceId: string) => this.db.bundles.where("deviceId").equals(deviceId).toArray(),
  };

  outbox = {
    put: async (row: OutboxRow) => {
      await this.db.outbox.put(row);
    },
    get: async (id: string) => this.db.outbox.get(id),
    update: async (id: string, patch: Partial<OutboxRow>) => {
      await this.db.outbox.update(id, patch);
    },
    delete: async (id: string) => {
      await this.db.outbox.delete(id);
    },
    toArray: async () => this.db.outbox.toArray(),
    byStatus: async (statuses: string[]) => this.db.outbox.where("status").anyOf(statuses).toArray(),
    byDevice: async (deviceId: string) => {
      const bundles = await this.db.bundles.where("deviceId").equals(deviceId).toArray();
      const ids = new Set(bundles.map((b) => b.bundleId));
      const all = await this.db.outbox.toArray();
      return all.filter((o) => ids.has(o.bundleId));
    },
  };

  captures = {
    get: async (captureId: string) => this.db.captures.get(captureId),
    put: async (row: CaptureRow) => {
      await this.db.captures.put(row);
    },
    byBundleId: async (bundleId: string) => this.db.captures.where("bundleId").equals(bundleId).toArray(),
  };

  events = {
    put: async (row: StoredEventRow) => {
      await this.db.events.put(row);
    },
  };

  numberBlocks = {
    put: async (row: NumberBlockRow) => {
      await this.db.numberBlocks.put(row);
    },
    update: async (id: string, patch: Partial<NumberBlockRow>) => {
      await this.db.numberBlocks.update(id, patch);
    },
    toArray: async () => this.db.numberBlocks.toArray(),
    byStatus: async (status: string) => this.db.numberBlocks.where("status").equals(status).toArray(),
  };

  consumedNumbers = {
    get: async (id: string) => this.db.consumedNumbers.get(id),
    put: async (row: ConsumedNumberRow) => {
      await this.db.consumedNumbers.put(row);
    },
    byBlockId: async (blockId: string) => this.db.consumedNumbers.where("blockId").equals(blockId).toArray(),
  };

  async transaction(tableNames: string[], fn: () => Promise<void>): Promise<void> {
    const tables = tableNames
      .map((name) => this.db[TABLES[name] as keyof BridgeDb] as any)
      .filter(Boolean);
    await this.db.transaction("rw", tables, async () => {
      await fn();
    });
  }
}