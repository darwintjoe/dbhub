// Node driver for the Postgres store adapter, over the pure-JS `pg` package.
//
// `pg` is an optional dependency and is loaded lazily, so browser builds that
// never construct this driver do not require it. Connection configuration is
// always supplied by the caller (connection string or pg config object). No
// connection string or credential is hardcoded, stored or logged here.
//
// Cross-platform: `pg` is pure JS, so the same code runs on Windows and Linux.

import { AsyncLocalStorage } from "node:async_hooks";
import { createRequire } from "node:module";
import type { PgClient, PgDriver, PgQueryResult } from "./postgres-driver";
import { PgDriverError } from "./postgres-driver";

interface RawPgClient {
  query(text: string, values?: readonly unknown[]): Promise<any>;
  release(): void;
}

interface PgPoolLike {
  connect(): Promise<RawPgClient>;
  end(): Promise<void>;
}

/** Structural subset of the `pg` module. Tests may inject pg-mem's adapter. */
export interface PgModuleLike {
  Pool: new (config?: unknown) => PgPoolLike;
}

function loadPg(provided?: PgModuleLike): PgModuleLike {
  if (provided) return provided;
  try {
    const require = createRequire(import.meta.url);
    const loaded = require("pg");
    const candidate = loaded?.default?.Pool ? loaded.default : loaded;
    if (typeof candidate?.Pool !== "function") throw new Error("module has no Pool constructor");
    return candidate as PgModuleLike;
  } catch {
    throw new PgDriverError(
      "PG-UNAVAILABLE: the optional 'pg' package is not installed. " +
        "Install it (npm install pg) or supply another PgDriver implementation.",
      "PG-UNAVAILABLE",
    );
  }
}

export interface NodePgDriverOptions {
  /** Inject a pg-compatible module (e.g. pg-mem's adapter) instead of loading `pg`. */
  pgModule?: PgModuleLike;
}

/**
 * Postgres driver over `pg`.
 *
 * `config` is a connection string or a pg config object, always caller-supplied.
 */
export class NodePgDriver implements PgDriver {
  private readonly pool: PgPoolLike;
  private readonly context = new AsyncLocalStorage<PgClient>();

  constructor(config: string | Record<string, unknown>, options?: NodePgDriverOptions) {
    // An injected pg-compatible module (e.g. pg-mem) may legitimately need no
    // connection configuration. Real connections are always caller-supplied.
    if (!options?.pgModule) {
      const validString = typeof config === "string" && config.trim() !== "";
      const validObject = !!config && typeof config === "object" && Object.keys(config).length > 0;
      if (!validString && !validObject) {
        throw new Error("NodePgDriver requires connection configuration from the caller");
      }
    }
    const mod = loadPg(options?.pgModule);
    // pg's Pool takes an options object; a connection string goes in
    // connectionString. pg-mem's injected Pool ignores this shape.
    const poolConfig = typeof config === "string" ? { connectionString: config } : config;
    this.pool = new mod.Pool(poolConfig);
  }

  async query<T = unknown>(text: string, params?: readonly unknown[]): Promise<PgQueryResult<T>> {
    const ambient = this.context.getStore();
    if (ambient) return ambient.query<T>(text, params);
    const client = await this.connect();
    try {
      return await client.query<T>(text, params);
    } finally {
      client.release();
    }
  }

  async connect(): Promise<PgClient> {
    const raw = await this.pool.connect();
    return {
      query: <T>(text: string, params?: readonly unknown[]) =>
        raw.query(text, params) as Promise<PgQueryResult<T>>,
      release: () => raw.release(),
    };
  }

  async transaction<T>(fn: () => Promise<T> | T): Promise<T> {
    if (this.context.getStore()) {
      throw new PgDriverError("PG-TX-001: nested transactions are not supported", "PG-TX-001");
    }
    const client = await this.connect();
    let open = false;
    try {
      await client.query("BEGIN");
      open = true;
      const result = await this.context.run(client, async () => await fn());
      await client.query("COMMIT");
      open = false;
      return result;
    } catch (error) {
      if (open) {
        try {
          await client.query("ROLLBACK");
        } catch {
          // Keep the original error; the server may already have aborted.
        }
      }
      throw error;
    } finally {
      client.release();
    }
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}
