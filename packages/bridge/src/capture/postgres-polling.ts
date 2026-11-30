// DB-tail capture plug: polls an app-configured outbox / change table and
// appends opaque events to the Bridge. The SDK invents no app semantics: the
// caller supplies the table, cursor column and a mapper from row -> event.
//
// A monotonically increasing cursor is persisted in the Bridge store's meta
// table. The captureId is stable (mapper-supplied, caller-supplied or derived
// from the cursor), so bridge.append deduplicates any row replayed after a
// restart. Batching and backoff keep polling bounded.

import type { Bridge } from "../bridge";
import type { BridgeEventInput } from "../types";
import type { PgDriver } from "../postgres-driver";

export type PgRow = Record<string, unknown>;

export interface PostgresPollingCaptureOptions {
  bridge: Bridge;
  driver: PgDriver;
  /** App-owned outbox / change table. May be schema-qualified. */
  table: string;
  /** Monotonically increasing column used as the cursor. */
  cursorColumn: string;
  /** Meta key used to persist the cursor. Default: `captureCursor:<table>`. */
  cursorKey?: string;
  /** Rows per poll. Default 100. */
  batchSize?: number;
  /** Delay between idle polls, in ms. Default 250. */
  pollIntervalMs?: number;
  /** Maximum backoff after an error, in ms. Default 30000. */
  maxBackoffMs?: number;
  /** Maps one app row to an opaque Bridge event input, or null to skip. */
  mapper: (row: PgRow) => BridgeEventInput | null | undefined;
  /** Optional stable captureId override. */
  captureId?: (row: PgRow, cursor: number) => string;
}

function quoteIdentifier(name: string): string {
  return name
    .split(".")
    .map((part) => `"${part.replace(/"/g, '""')}"`)
    .join(".");
}

export class PostgresPollingCapture {
  readonly mode = "polling" as const;

  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private inFlight = false;
  private failures = 0;

  constructor(private readonly opts: PostgresPollingCaptureOptions) {}

  private get cursorKey(): string {
    return this.opts.cursorKey ?? `captureCursor:${this.opts.table}`;
  }

  /** Last committed cursor, or 0 on a fresh store. */
  async cursor(): Promise<number> {
    const raw = await this.opts.bridge.store.meta.get(this.cursorKey);
    if (raw === null || raw === undefined) return 0;
    const value = Number(raw);
    return Number.isFinite(value) ? value : 0;
  }

  /** Drains up to batchSize rows. Returns the number of events appended. */
  async pollOnce(): Promise<number> {
    if (this.inFlight) return 0;
    this.inFlight = true;
    try {
      const { bridge, driver, table, cursorColumn, batchSize = 100, mapper } = this.opts;
      const start = await this.cursor();
      const result = await driver.query<PgRow>(
        `SELECT * FROM ${quoteIdentifier(table)} WHERE ${quoteIdentifier(cursorColumn)} > $1 ORDER BY ${quoteIdentifier(cursorColumn)} ASC LIMIT $2`,
        [start, batchSize],
      );

      let maxCursor = start;
      let appended = 0;
      for (const row of result.rows) {
        const rawCursor = Number(row[cursorColumn]);
        const rowCursor = Number.isFinite(rawCursor) ? rawCursor : start;
        if (rowCursor > maxCursor) maxCursor = rowCursor;

        const input = mapper(row);
        if (!input) continue;
        const captureId =
          this.opts.captureId?.(row, rowCursor) ??
          input.captureId ??
          `${table}:${cursorColumn}:${rowCursor}`;
        await bridge.append({ ...input, captureId });
        appended += 1;
      }

      // Advance only after every append in the batch succeeded. Skipped rows
      // still advance the cursor so a null mapper result cannot stall polling.
      if (maxCursor > start) {
        await bridge.store.meta.set(this.cursorKey, String(maxCursor));
      }
      return appended;
    } finally {
      this.inFlight = false;
    }
  }

  /** Starts the polling loop. Safe to call twice. */
  start(): void {
    if (this.running) return;
    this.running = true;
    this.schedule(0);
  }

  /** Stops the polling loop. Safe to call when not started. */
  stop(): void {
    this.running = false;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  private schedule(delay: number): void {
    if (!this.running) return;
    this.timer = setTimeout(async () => {
      if (!this.running) return;
      try {
        await this.pollOnce();
        this.failures = 0;
      } catch {
        this.failures += 1;
      }
      const base = this.opts.pollIntervalMs ?? 250;
      const max = this.opts.maxBackoffMs ?? 30_000;
      const next = this.failures > 0 ? Math.min(max, base * Math.pow(2, this.failures)) : base;
      this.schedule(next);
    }, delay);
  }
}
