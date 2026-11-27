import type Database from "better-sqlite3";
import { chainHash } from "../domain/hashing";

interface Migration {
  version: number;
  sql?: string;
  up?: (db: Database.Database) => void;
}

const MIGRATIONS: Migration[] = [
  {
    version: 1,
    sql: `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS devices (
  id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL,
  prefix TEXT NOT NULL,
  label TEXT NOT NULL,
  token_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'approved',
  created_at TEXT NOT NULL,
  last_seen_at TEXT,
  UNIQUE(company_id, prefix)
);

CREATE TABLE IF NOT EXISTS bundles (
  hub_seq INTEGER PRIMARY KEY AUTOINCREMENT,
  bundle_id TEXT NOT NULL UNIQUE,
  company_id TEXT NOT NULL,
  device_id TEXT NOT NULL REFERENCES devices(id),
  user_id TEXT,
  period TEXT,
  client_prev_hash TEXT,
  payload_hash TEXT NOT NULL,
  bundle_hash TEXT NOT NULL UNIQUE,
  chain_prev_hash TEXT,
  chain_hash TEXT NOT NULL,
  event_count INTEGER NOT NULL,
  schema_version INTEGER NOT NULL,
  bundle_format_version INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  received_at TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL,
  quarantine_reason TEXT,
  pending_since TEXT,
  global_bundle_id INTEGER,
  replica_target TEXT,
  replica_uri TEXT
);
CREATE INDEX IF NOT EXISTS idx_bundles_status_seq ON bundles(status, hub_seq);
CREATE INDEX IF NOT EXISTS idx_bundles_device ON bundles(device_id, hub_seq);
CREATE INDEX IF NOT EXISTS idx_bundles_hash ON bundles(bundle_hash);

CREATE TABLE IF NOT EXISTS events (
  event_id TEXT PRIMARY KEY,
  bundle_id TEXT NOT NULL REFERENCES bundles(bundle_id),
  type TEXT NOT NULL,
  occurred_at TEXT,
  device_id TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS manifests (
  replica_id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL,
  replica_type TEXT NOT NULL,
  latest_bundle_id TEXT,
  latest_bundle_hash TEXT,
  latest_hub_seq INTEGER NOT NULL DEFAULT 0,
  latest_chain_hash TEXT,
  latest_snapshot_id TEXT,
  latest_closed_period TEXT,
  schema_version INTEGER,
  bundle_format_version INTEGER,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bundle_id TEXT NOT NULL,
  target TEXT NOT NULL,
  status TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  next_retry_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(bundle_id, target)
);

CREATE TABLE IF NOT EXISTS number_blocks (
  id TEXT PRIMARY KEY,
  doc_type TEXT NOT NULL,
  prefix TEXT NOT NULL,
  range_from INTEGER NOT NULL,
  range_to INTEGER NOT NULL,
  next_value INTEGER NOT NULL,
  expires_at TEXT,
  status TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  detail TEXT
);
`,
  },
  {
    version: 2,
    // Additive only. v1 rows are backfilled once; old chain values are
    // recomputed in accepted order so every later write is immutable.
    sql: `
ALTER TABLE bundles ADD COLUMN accepted_seq INTEGER;
CREATE UNIQUE INDEX IF NOT EXISTS idx_bundles_accepted_seq ON bundles(accepted_seq) WHERE accepted_seq IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_bundles_device_status ON bundles(device_id, status, hub_seq);
ALTER TABLE manifests ADD COLUMN latest_accepted_seq INTEGER;
ALTER TABLE outbox ADD COLUMN lease_expires_at TEXT;
CREATE TABLE IF NOT EXISTS pending_event_ids (
  event_id TEXT PRIMARY KEY,
  bundle_id TEXT NOT NULL,
  device_id TEXT NOT NULL
);
`,
    up: (db) => {
      const rows = db
        .prepare("SELECT hub_seq, bundle_hash FROM bundles WHERE status='accepted' ORDER BY hub_seq ASC")
        .all() as { hub_seq: number; bundle_hash: string }[];
      const update = db.prepare(
        "UPDATE bundles SET accepted_seq=?, chain_prev_hash=?, chain_hash=? WHERE hub_seq=?",
      );
      let prev: string | null = null;
      let seq = 0;
      for (const row of rows) {
        seq++;
        const h = chainHash(prev, row.bundle_hash);
        update.run(seq, prev, h, row.hub_seq);
        prev = h;
      }
      db.prepare("UPDATE manifests SET latest_accepted_seq=?").run(seq);
    },
  },
  {
    version: 3,
    // No schema change. v0.1.0 wrote events for pending bundles and never
    // removed them on timeout, so those ids blocked legitimate later bundles.
    up: (db) => {
      db.prepare(
        "DELETE FROM pending_event_ids WHERE bundle_id NOT IN (SELECT bundle_id FROM bundles WHERE status='pending_parent')",
      ).run();
      db.prepare(
        "DELETE FROM events WHERE bundle_id IN (SELECT bundle_id FROM bundles WHERE status <> 'accepted')",
      ).run();

      const pending = db
        .prepare("SELECT bundle_id, device_id, payload_json FROM bundles WHERE status='pending_parent'")
        .all() as { bundle_id: string; device_id: string; payload_json: string }[];
      const reserve = db.prepare(
        "INSERT OR IGNORE INTO pending_event_ids (event_id, bundle_id, device_id) VALUES (?,?,?)",
      );
      const quarantine = db.prepare(
        "UPDATE bundles SET status='quarantined', quarantine_reason=?, pending_since=NULL WHERE bundle_id=?",
      );
      const release = db.prepare("DELETE FROM pending_event_ids WHERE bundle_id=?");

      for (const row of pending) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(row.payload_json);
        } catch {
          quarantine.run("migration_invalid_payload", row.bundle_id);
          release.run(row.bundle_id);
          continue;
        }
        if (!Array.isArray(parsed)) {
          quarantine.run("migration_invalid_payload", row.bundle_id);
          release.run(row.bundle_id);
          continue;
        }
        const seen = new Set<string>();
        let duplicate = false;
        let malformed = false;
        for (const value of parsed) {
          const id = (value as { id?: unknown } | null)?.id;
          if (typeof id !== "string") {
            malformed = true;
            continue;
          }
          if (seen.has(id)) {
            duplicate = true;
            continue;
          }
          seen.add(id);
          reserve.run(id, row.bundle_id, row.device_id);
        }
        if (malformed || duplicate) {
          quarantine.run(malformed ? "migration_invalid_payload" : "duplicate_event", row.bundle_id);
          release.run(row.bundle_id);
        }
      }
    },
  },
  {
    version: 4,
    sql: `
CREATE TABLE IF NOT EXISTS app_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS admin_credentials (
  id INTEGER PRIMARY KEY CHECK(id=1),
  password_hash TEXT NOT NULL,
  recovery_hash TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS admin_sessions (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL,
  csrf_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  last_seen_at TEXT,
  ip TEXT,
  user_agent TEXT
);

CREATE TABLE IF NOT EXISTS pairing_sessions (
  id TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL,
  qr_secret_hash TEXT,
  label TEXT NOT NULL,
  role TEXT NOT NULL,
  scopes_json TEXT NOT NULL,
  status TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  require_approval INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  claimed_at TEXT,
  approved_at TEXT,
  device_id TEXT
);
`,
    up: (db) => {
      const cols = (db.pragma("table_info(devices)") as { name: string }[]).map((c) => c.name);
      const add = (name: string, ddl: string) => {
        if (!cols.includes(name)) db.exec(`ALTER TABLE devices ADD COLUMN ${name} ${ddl}`);
      };
      add("scopes_json", "TEXT");
      add("platform", "TEXT");
      add("app_version", "TEXT");
      add("paired_at", "TEXT");
      add("token_expires_at", "TEXT");
      add("public_key", "TEXT");
      db.prepare("UPDATE devices SET scopes_json = ? WHERE scopes_json IS NULL OR scopes_json = ''").run(
        JSON.stringify(["relay:write", "pull:read", "manifest:read"]),
      );
    },
  },
  {
    version: 5,
    up: (db) => {
      const cols = (db.pragma("table_info(pairing_sessions)") as { name: string }[]).map((c) => c.name);
      if (!cols.includes("qr_payload_enc")) {
        db.exec("ALTER TABLE pairing_sessions ADD COLUMN qr_payload_enc TEXT");
      }
      db.prepare("DELETE FROM app_state WHERE key LIKE 'pairing.%.qrPayload'").run();
    },
  },
  {
    version: 6,
    // Hub-side number relay state. The v1 number_blocks table holds delegated
    // ranges; this adds the per-number ledger and quota columns.
    sql: `
CREATE TABLE IF NOT EXISTS issued_numbers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  doc_type TEXT NOT NULL,
  prefix TEXT NOT NULL,
  number INTEGER NOT NULL,
  idempotency_key TEXT NOT NULL,
  block_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'issued',
  issued_at TEXT NOT NULL,
  reconciled_at TEXT,
  UNIQUE(doc_type, prefix, number),
  UNIQUE(idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_issued_numbers_block ON issued_numbers(block_id);
`,
    up: (db) => {
      const cols = (db.pragma("table_info(number_blocks)") as { name: string }[]).map((c) => c.name);
      if (!cols.includes("quota_limit")) {
        db.exec("ALTER TABLE number_blocks ADD COLUMN quota_limit INTEGER NOT NULL DEFAULT 0");
      }
      if (!cols.includes("quota_used")) {
        db.exec("ALTER TABLE number_blocks ADD COLUMN quota_used INTEGER NOT NULL DEFAULT 0");
      }
    },
  },
  {
    version: 7,
    // Replace password-based admin auth with email OTP. Add email to
    // admin_credentials, add admin_otps table. Existing rows without an email
    // are cleared (along with admin_sessions) so setup is redone.
    sql: `
CREATE TABLE IF NOT EXISTS admin_otps (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  consumed_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_admin_otps_email ON admin_otps(email);
`,
    up: (db) => {
      const cols = (db.pragma("table_info(admin_credentials)") as { name: string }[]).map((c) => c.name);
      let incompleteBefore = false;
      if (!cols.includes("email")) {
        const count = (db.prepare("SELECT COUNT(*) AS n FROM admin_credentials").get() as { n: number }).n;
        incompleteBefore = count > 0;
        db.exec(`CREATE TABLE admin_credentials_new (
          id INTEGER PRIMARY KEY CHECK(id=1),
          email TEXT,
          password_hash TEXT,
          recovery_hash TEXT,
          updated_at TEXT NOT NULL
        )`);
        db.exec(`INSERT INTO admin_credentials_new (id, email, password_hash, recovery_hash, updated_at)
                 SELECT id, NULL, password_hash, recovery_hash, updated_at FROM admin_credentials`);
        db.exec("DROP TABLE admin_credentials");
        db.exec("ALTER TABLE admin_credentials_new RENAME TO admin_credentials");
      }
      db.prepare("UPDATE admin_credentials SET email = LOWER(TRIM(email)) WHERE email IS NOT NULL").run();
      const del = db.prepare("DELETE FROM admin_credentials WHERE email IS NULL OR TRIM(email) = ''").run();
      if (incompleteBefore || del.changes > 0) {
        db.prepare("DELETE FROM admin_sessions").run();
      }
    },
  },
  {
    version: 8,
    up: (db) => {
      db.prepare("DELETE FROM app_state WHERE key='timezone'").run();
    },
  },
];

export function runMigrations(db: Database.Database): void {
  const current = (db.pragma("user_version", { simple: true }) as number) || 0;
  for (const m of MIGRATIONS) {
    if (m.version <= current) continue;
    const tx = db.transaction(() => {
      if (m.sql) db.exec(m.sql);
      if (m.up) m.up(db);
      db.pragma(`user_version = ${m.version}`);
    });
    tx();
  }
}

export function latestMigrationVersion(): number {
  return MIGRATIONS[MIGRATIONS.length - 1]?.version ?? 0;
}
