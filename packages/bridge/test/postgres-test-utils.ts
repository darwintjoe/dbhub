import { NodePgDriver } from "../src/postgres-node";
import type { PgDriver } from "../src/postgres-driver";

/** Tables owned by the Bridge store schema. */
export const PG_TABLES = [
  "meta",
  "bundles",
  "outbox",
  "captures",
  "events",
  "number_blocks",
  "consumed_numbers",
] as const;

/**
 * Each test file gets its own Postgres schema so parallel vitest workers do not
 * truncate each other's tables. The schema is chosen by the test, not by the
 * adapter: the SDK never applies a tenant/app schema prefix.
 */
export function realPgConfig(schema: string): Record<string, unknown> {
  return {
    connectionString: process.env.DATABASE_URL,
    options: `-c search_path=${schema}`,
  };
}

export async function ensureRealSchema(schema: string): Promise<void> {
  const driver = new NodePgDriver(process.env.DATABASE_URL!);
  try {
    await driver.query(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
  } finally {
    await driver.close();
  }
}

export async function truncateAll(driver: PgDriver): Promise<void> {
  await driver.query(
    `TRUNCATE TABLE ${PG_TABLES.map((t) => `"${t}"`).join(", ")} RESTART IDENTITY CASCADE`,
  );
}
