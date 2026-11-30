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

export class MemoryBridgeStore implements BridgeStore {
  private metaMap = new Map<string, string>();
  private bundlesMap = new Map<string, StoredBundleRow>();
  private outboxMap = new Map<string, OutboxRow>();
  private capturesMap = new Map<string, CaptureRow>();
  private eventsMap = new Map<string, StoredEventRow>();
  private numberBlocksMap = new Map<string, NumberBlockRow>();
  private consumedNumbersMap = new Map<string, ConsumedNumberRow>();

  private txLock: Promise<void> = Promise.resolve();

  async open(): Promise<void> {}

  private clone<T>(value: T): T {
    return structuredClone(value);
  }

  private snapshot() {
    return {
      meta: new Map(this.metaMap),
      bundles: new Map(Array.from(this.bundlesMap.entries()).map(([k, v]) => [k, this.clone(v)])),
      outbox: new Map(Array.from(this.outboxMap.entries()).map(([k, v]) => [k, this.clone(v)])),
      captures: new Map(Array.from(this.capturesMap.entries()).map(([k, v]) => [k, this.clone(v)])),
      events: new Map(Array.from(this.eventsMap.entries()).map(([k, v]) => [k, this.clone(v)])),
      numberBlocks: new Map(Array.from(this.numberBlocksMap.entries()).map(([k, v]) => [k, this.clone(v)])),
      consumedNumbers: new Map(Array.from(this.consumedNumbersMap.entries()).map(([k, v]) => [k, this.clone(v)])),
    };
  }

  private restore(snapshot: ReturnType<MemoryBridgeStore["snapshot"]>) {
    this.metaMap = snapshot.meta;
    this.bundlesMap = snapshot.bundles;
    this.outboxMap = snapshot.outbox;
    this.capturesMap = snapshot.captures;
    this.eventsMap = snapshot.events;
    this.numberBlocksMap = snapshot.numberBlocks;
    this.consumedNumbersMap = snapshot.consumedNumbers;
  }

  meta = {
    get: async (key: string) => this.metaMap.get(key) ?? null,
    set: async (key: string, value: string) => {
      this.metaMap.set(key, value);
    },
    delete: async (key: string) => {
      this.metaMap.delete(key);
    },
  };

  bundles = {
    put: async (row: StoredBundleRow) => {
      this.bundlesMap.set(row.bundleId, this.clone(row));
    },
    get: async (id: string) => {
      const row = this.bundlesMap.get(id);
      return row ? this.clone(row) : undefined;
    },
    delete: async (id: string) => {
      this.bundlesMap.delete(id);
    },
    update: async (id: string, patch: Partial<StoredBundleRow>) => {
      const row = this.bundlesMap.get(id);
      if (!row) throw new Error(`bundle not found: ${id}`);
      this.bundlesMap.set(id, this.clone({ ...row, ...patch }));
    },
    toArray: async () => Array.from(this.bundlesMap.values()).map((r) => this.clone(r)),
    byDevice: async (deviceId: string) =>
      Array.from(this.bundlesMap.values())
        .filter((r) => r.deviceId === deviceId)
        .map((r) => this.clone(r)),
  };

  outbox = {
    put: async (row: OutboxRow) => {
      this.outboxMap.set(row.bundleId, this.clone(row));
    },
    get: async (id: string) => {
      const row = this.outboxMap.get(id);
      return row ? this.clone(row) : undefined;
    },
    update: async (id: string, patch: Partial<OutboxRow>) => {
      const row = this.outboxMap.get(id);
      if (!row) throw new Error(`outbox not found: ${id}`);
      this.outboxMap.set(id, this.clone({ ...row, ...patch }));
    },
    delete: async (id: string) => {
      this.outboxMap.delete(id);
    },
    toArray: async () => Array.from(this.outboxMap.values()).map((r) => this.clone(r)),
    byStatus: async (statuses: string[]) => {
      const set = new Set(statuses);
      return Array.from(this.outboxMap.values())
        .filter((r) => set.has(r.status))
        .map((r) => this.clone(r));
    },
    byDevice: async (deviceId: string) => {
      const bundleIds = new Set(
        Array.from(this.bundlesMap.values())
          .filter((b) => b.deviceId === deviceId)
          .map((b) => b.bundleId),
      );
      return Array.from(this.outboxMap.values())
        .filter((r) => bundleIds.has(r.bundleId))
        .map((r) => this.clone(r));
    },
  };

  captures = {
    get: async (captureId: string) => {
      const row = this.capturesMap.get(captureId);
      return row ? this.clone(row) : undefined;
    },
    put: async (row: CaptureRow) => {
      this.capturesMap.set(row.captureId, this.clone(row));
    },
    byBundleId: async (bundleId: string) =>
      Array.from(this.capturesMap.values())
        .filter((r) => r.bundleId === bundleId)
        .map((r) => this.clone(r)),
  };

  events = {
    put: async (row: StoredEventRow) => {
      this.eventsMap.set(row.eventId, this.clone(row));
    },
  };

  numberBlocks = {
    put: async (row: NumberBlockRow) => {
      this.numberBlocksMap.set(row.blockId, this.clone(row));
    },
    update: async (id: string, patch: Partial<NumberBlockRow>) => {
      const row = this.numberBlocksMap.get(id);
      if (!row) throw new Error(`number block not found: ${id}`);
      this.numberBlocksMap.set(id, this.clone({ ...row, ...patch }));
    },
    toArray: async () => Array.from(this.numberBlocksMap.values()).map((r) => this.clone(r)),
    byStatus: async (status: string) =>
      Array.from(this.numberBlocksMap.values())
        .filter((r) => r.status === status)
        .map((r) => this.clone(r)),
  };

  consumedNumbers = {
    get: async (id: string) => {
      const row = this.consumedNumbersMap.get(id);
      return row ? this.clone(row) : undefined;
    },
    put: async (row: ConsumedNumberRow) => {
      this.consumedNumbersMap.set(row.idempotencyKey, this.clone(row));
    },
    byBlockId: async (blockId: string) =>
      Array.from(this.consumedNumbersMap.values())
        .filter((r) => r.blockId === blockId)
        .map((r) => this.clone(r)),
  };

  async transaction(_tableNames: string[], fn: () => Promise<void>): Promise<void> {
    const previous = this.txLock;
    let release!: () => void;
    this.txLock = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    const snapshot = this.snapshot();
    try {
      await fn();
    } catch (error) {
      this.restore(snapshot);
      throw error;
    } finally {
      release();
    }
  }
}