// Optional Supabase Realtime capture plug.
//
// @supabase/supabase-js is an optional dependency, loaded lazily only when
// this plug is started without an injected client. Missing module produces a
// clear SUPABASE-UNAVAILABLE error. Credentials are always caller-supplied;
// none are hardcoded, stored or logged here.
//
// INSERT / UPDATE events on the caller's table are mapped through the same
// opaque mapper used by the polling plug and appended with a stable captureId.

import type { Bridge } from "../bridge";
import type { BridgeEventInput } from "../types";
import type { PgRow } from "./postgres-polling";

export interface SupabaseChangeContext {
  eventType: string;
}

export interface SupabaseRealtimeCaptureOptions {
  bridge: Bridge;
  table: string;
  schema?: string;
  channelName?: string;
  mapper: (row: PgRow, ctx: SupabaseChangeContext) => BridgeEventInput | null | undefined;
  captureId?: (row: PgRow, ctx: SupabaseChangeContext) => string;
  /** Caller-supplied connection details. Never stored in code. */
  url?: string;
  anonKey?: string;
  /** Pre-built client (useful for tests or custom auth). */
  client?: SupabaseClientLike;
  onError?: (error: unknown) => void;
}

export interface SupabaseChannelLike {
  on(
    type: "postgres_changes",
    filter: { event: string; schema: string; table: string },
    callback: (payload: any) => void,
  ): SupabaseChannelLike;
  subscribe(): SupabaseChannelLike;
}

export interface SupabaseClientLike {
  channel(name: string): SupabaseChannelLike;
  removeChannel(channel: SupabaseChannelLike): void;
}

export class SupabaseUnavailableError extends Error {
  readonly code = "SUPABASE-UNAVAILABLE";
  constructor(message: string) {
    super(message);
    this.name = "SupabaseUnavailableError";
  }
}

async function loadSupabase(): Promise<{
  createClient: (url: string, key: string) => SupabaseClientLike;
}> {
  try {
    const mod = await import("@supabase/supabase-js");
    if (typeof mod.createClient !== "function") throw new Error("module has no createClient");
    return mod as unknown as { createClient: (url: string, key: string) => SupabaseClientLike };
  } catch {
    throw new SupabaseUnavailableError(
      "SUPABASE-UNAVAILABLE: the optional '@supabase/supabase-js' package is not installed. " +
        "Install it (npm install @supabase/supabase-js) or inject a client.",
    );
  }
}

export class SupabaseRealtimeCapture {
  readonly mode = "supabase-realtime" as const;

  private channel: SupabaseChannelLike | null = null;
  private client: SupabaseClientLike | null = null;

  constructor(private readonly opts: SupabaseRealtimeCaptureOptions) {}

  /** Subscribes to INSERT / UPDATE changes on the configured table. */
  async start(): Promise<void> {
    if (this.channel) return;

    let client = this.opts.client ?? null;
    if (!client) {
      if (!this.opts.url || !this.opts.anonKey) {
        throw new Error("SupabaseRealtimeCapture requires url + anonKey, or an injected client");
      }
      const mod = await loadSupabase();
      client = mod.createClient(this.opts.url, this.opts.anonKey);
    }
    this.client = client;

    const channel = client
      .channel(this.opts.channelName ?? `dbhub:${this.opts.table}`)
      .on(
        "postgres_changes",
        { event: "*", schema: this.opts.schema ?? "public", table: this.opts.table },
        (payload: any) => {
          void this.handle(payload);
        },
      )
      .subscribe();
    this.channel = channel;
  }

  /** Unsubscribes. Safe to call when not started. */
  stop(): void {
    if (this.channel && this.client) this.client.removeChannel(this.channel);
    this.channel = null;
    this.client = null;
  }

  private async handle(payload: any): Promise<void> {
    const eventType = String(payload?.eventType ?? "");
    if (eventType !== "INSERT" && eventType !== "UPDATE") return;
    const row = (payload?.new ?? {}) as PgRow;
    const ctx: SupabaseChangeContext = { eventType };
    const input = this.opts.mapper(row, ctx);
    if (!input) return;

    const fallbackId = row.id !== undefined
      ? `${this.opts.table}:${String(row.id)}`
      : `${this.opts.table}:${JSON.stringify(row)}`;
    const captureId = this.opts.captureId?.(row, ctx) ?? input.captureId ?? fallbackId;
    try {
      await this.opts.bridge.append({ ...input, captureId });
    } catch (error) {
      this.opts.onError?.(error);
    }
  }
}
