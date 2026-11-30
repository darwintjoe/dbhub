# DBHub Bridge SDK v1

Browser/PWA library that captures app events, bundles them with canonical hashing,
stores them locally, and relays them to a DBHub Hub.

- Hub is the only backend. The SDK holds **no** Drive credentials.
- One-way, append-only flow: app DB -> chain.
- One chain per Hub company. `ledgerStreamId` is the app namespace.
- Device identity is scoped to `(company, stream, device)`.

## Seams

### Storage seam

Core never talks to Dexie directly. It talks to the `BridgeStore` interface
(`src/store-interface.ts`).

```ts
const bridge = new Bridge(config, { store: new MemoryBridgeStore() });
```

Built-in adapters:

| Adapter | Module | Use |
| --- | --- | --- |
| `DexieBridgeStore` | `src/store.ts` | Default. IndexedDB via Dexie. |
| `MemoryBridgeStore` | `src/memory-store.ts` | Tests. Write-lock transactions with rollback. |
| `SqliteStore` | `src/sqlite-store.ts` | SQLite. Works with any `SqliteDriver`. |
| `PostgresStore` | `src/postgres-store.ts` | Postgres / Supabase. Works with any `PgDriver`. |

Two SQLite drivers ship: `NodeSqliteDriver` (Node's built-in SQLite module) and
`BrowserSqliteDriver` (sql.js / WASM, for PWAs). Dexie stays the default store
path.

Writing a new adapter means implementing `BridgeStore`: `meta`, `bundles`,
`outbox`, `captures`, `events`, `numberBlocks`, `consumedNumbers`, plus
`transaction(tableNames, fn)` with real transaction semantics. All four
built-in adapters pass the same conformance suite
(`test/store-conformance.test.ts`).

See the adapter author guide: [docs/ADAPTERS.md](docs/ADAPTERS.md).

`bridge.db` remains as a deprecated Dexie-only alias for existing callers. Core
does not use it.

### SQLite adapter

`SqliteStore` is a `BridgeStore` adapter backed by SQLite. It depends only on a
tiny driver interface (`src/sqlite-driver.ts`):

```ts
export interface SqliteDriver {
  exec(sql: string): Promise<void>;
  prepare(sql: string): SqliteStatement; // { get, all, run }
  transaction<T>(fn: () => Promise<T> | T): Promise<T>;
  close?(): void;
}
```

Two implementations ship today:

- `NodeSqliteDriver` (`src/sqlite-node.ts`) — Node's built-in SQLite module
  (`node:sqlite`, `DatabaseSync`). **Requires Node.js >= 22**; the builtin
  landed in 22.5 and is unflagged from 22.13. On older Node the driver throws
  `SQLITE-UNAVAILABLE` with an explicit message. There is **no native npm
  dependency**: nothing to compile, nothing to rebuild. Node prints an
  `ExperimentalWarning` for `node:sqlite` on first use.
- Any third-party driver that implements `SqliteDriver` — browser SQLite
  (wa-sqlite) and React Native SQLite can implement this interface later; the
  store adapter needs no changes for that.

Usage:

```ts
import { Bridge, SqliteStore, NodeSqliteDriver } from "dbhub-bridge";

const driver = new NodeSqliteDriver(":memory:"); // or a file path
const bridge = new Bridge(config, { store: new SqliteStore(driver) });
```

The path is always supplied by the caller — pass `":memory:"` for an ephemeral
database or a file path for a persistent one. No path is hardcoded.

Schema notes:

- Tables: `meta`, `bundles`, `outbox`, `captures`, `events`, `number_blocks`,
  `consumed_numbers`, with indexes on `bundleId`, `deviceId`, `acceptedSeq`,
  `status`, `localSeq`, `captureId`, `blockId` and `idempotencyKey`.
- DDL is additive and idempotent (`CREATE TABLE IF NOT EXISTS` /
  `CREATE INDEX IF NOT EXISTS`); the schema version is recorded in SQLite's own
  `user_version` pragma (currently `1`). Re-opening an existing database never
  drops or rewrites data.
- `transaction(tableNames, fn)` runs a real `BEGIN` / `COMMIT` / `ROLLBACK`.
  Nested transactions are rejected (`SQLITE-TX-001`).
- `payload`, `rawBundle` and `events.data` are plain JSON text written with
  `JSON.stringify` and read with `JSON.parse`. The stored JSON is byte-identical
  to the wire format, so hash inputs are unchanged.

Dexie remains the default store; nothing in the core changed to add SQLite.

### Browser SQLite (WASM) adapter

`BrowserSqliteDriver` (`src/sqlite-browser.ts`) runs the **same** `SqliteStore`
core in a browser PWA — no Dexie, no native code, no server. It uses
[sql.js](https://sql.js.org) (SQLite compiled to WebAssembly), which is an
**optional dependency** loaded through a dynamic import: a bundle that never
constructs the driver does not pull in the WASM. This file contains no Node
builtins.

```ts
import { Bridge, SqliteStore, BrowserSqliteDriver } from "dbhub-bridge";

const driver = await BrowserSqliteDriver.create(); // lazy WASM init
const bridge = new Bridge(config, { store: new SqliteStore(driver) });
```

Options:

- `initConfig` — passed straight to sql.js. Use it to point at your own WASM
  asset: `{ locateFile: (file) => `/assets/${file}` }`. Note that sql.js caches
  its initialization per module instance, so the first init config in a page
  wins; inject a module if you need full control.
- `module` — an already-initialized sql.js module. Use it when the host bundles
  the WASM itself (custom bundler pipeline, CDN pinning, tests).
- `initialBytes` — an existing database, e.g. restored from IndexedDB or OPFS.

Persistence policy belongs to the **host app**. The driver can be seeded with
bytes and can hand the database back:

```ts
const bytes = driver.export();          // Uint8Array
await idb.put("dbhub-bridge", bytes);    // your storage, your key
```

The driver never chooses a storage path, key or backend.

Other behaviour:

- `exec`, `prepare` -> `{ get, all, run }` and `transaction` match the
  `SqliteDriver` seam. Rows come back as plain objects with column names
  preserved; positional `?` parameters are bound for strings, numbers, null and
  JSON text.
- `transaction(fn)` runs a real `BEGIN` / `COMMIT` / `ROLLBACK`; nested
  transactions are rejected (`SQLITE-TX-001`).
- If the WASM cannot be loaded or started, the driver throws
  `SQLITE-WASM-UNAVAILABLE`.

`@sqlite.org/sqlite-wasm` (with its OPFS VFS) can implement the same
`SqliteDriver` seam later, which would give the browser path real OPFS
persistence. **That backend is not implemented here** — the current browser
driver is sql.js, and OPFS persistence is whatever the host app writes.

### React Native / Expo SQLite adapter

`ReactNativeSqliteDriver` (`src/sqlite-react-native.ts`) runs the **same**
`SqliteStore` core on iOS/Android via [expo-sqlite](https://docs.expo.dev/versions/latest/sdk/sqlite/).
It is an **optional dependency** loaded through a dynamic import: a bundle that
never constructs the driver does not pull in expo-sqlite. This file contains no
Node builtins and no browser-only globals.

```ts
import { Bridge, SqliteStore, ReactNativeSqliteDriver } from "dbhub-bridge";

const driver = new ReactNativeSqliteDriver("my-app.db"); // caller-owned name
const bridge = new Bridge(config, { store: new SqliteStore(driver) });
```

An already-opened database may be injected instead (tests, custom open flags,
or an op-sqlite-backed implementation):

```ts
const driver = new ReactNativeSqliteDriver(existingDatabase);
```

The database name is always caller-owned. The driver never chooses a name, file
path or storage location, and never hardcodes one.

Expo SDK compatibility: targets the expo-sqlite **async API**
(`execAsync`, `runAsync`, `getAllAsync`, `getFirstAsync`,
`withTransactionAsync`). The driver binds positional `?` parameters and maps
values to expo-sqlite's supported set (null, number, string, Uint8Array),
converting bigint safely. Rows come back as plain objects.

Other behaviour:

- `exec`, `prepare` -> `{ get, all, run }` and `transaction` match the
  `SqliteDriver` seam.
- `transaction(fn)` runs through `withTransactionAsync` (real
  `BEGIN` / `COMMIT` / `ROLLBACK`); nested transactions are rejected
  (`SQLITE-TX-001`).
- If expo-sqlite cannot be loaded or opened, the driver throws
  `SQLITE-RN-UNAVAILABLE`.

op-sqlite (or any other engine exposing the same async methods) can implement
the `RnSqliteDatabase` interface later without changing the store core.

**No real device or emulator run is performed by CI.** The React Native driver
is exercised in Node through a sql.js-backed test double
(`test/fixtures/rn-sqlite-double.ts`) that implements the `RnSqliteDatabase`
interface with real transaction semantics. A real-device run is gated behind the
`RN_DEVICE_TEST=1` environment flag plus `RN_DEVICE_DB_NAME` and an installed
`expo-sqlite`; without them the relevant tests are skipped, not faked. No
real-device verification is claimed.

### Postgres / Supabase adapter

`PostgresStore` is a `BridgeStore` adapter over a small `PgDriver` interface
(`src/postgres-driver.ts`). Supabase is Postgres, so the same adapter and driver
work against a Supabase database endpoint.

```ts
export interface PgDriver {
  query<T>(text: string, params?: readonly unknown[]): Promise<PgQueryResult<T>>;
  connect(): Promise<PgClient>; // { query, release }
  transaction<T>(fn: () => Promise<T> | T): Promise<T>;
  close?(): Promise<void>;
}
```

`NodePgDriver` (`src/postgres-node.ts`) uses the pure-JS `pg` package, which is
an **optional dependency** loaded lazily — browser builds that never construct
the driver do not need it. Missing module produces `PG-UNAVAILABLE`. Connection
configuration (string or pg config object) is always supplied by the caller;
no connection string or credential is hardcoded, stored or logged. Pure JS
means the same code runs on Windows and Linux.

```ts
import { Bridge, PostgresStore, NodePgDriver } from "dbhub-bridge";

const driver = new NodePgDriver(process.env.DATABASE_URL!);
const bridge = new Bridge(config, { store: new PostgresStore(driver) });
```

Schema notes:

- Tables mirror the row types: `meta`, `bundles`, `outbox`, `captures`,
  `events`, `number_blocks`, `consumed_numbers`. Columns are quoted camelCase
  (`"bundleId"`, `"deviceId"`, …); table names are snake_case. There is no
  per-company schema prefix — `companyId` stays an ordinary column.
- Indexes on `bundleId`, `deviceId`, `acceptedSeq`, `status`, `localSeq`,
  `captureId`, `blockId` and `idempotencyKey`.
- DDL is additive and idempotent; `schema_migrations` records version 1.
- All queries are parameterized (`$1`, `$2`, …).
- `transaction(tableNames, fn)` runs a real `BEGIN` / `COMMIT` / `ROLLBACK` on a
  dedicated client, and routes every store write in the callback to that same
  client (via async context). Nested transactions are rejected (`PG-TX-001`).
- `payload`, `rawBundle` and `events.data` are JSONB, written with
  `JSON.stringify` and parsed on read. Hash inputs are unchanged.

### Capture seam

`CaptureSource.mode` is `"explicit" | "polling" | "supabase-realtime"`.
**Explicit append remains the only default** — the Bridge constructor always
starts with it:

```ts
await bridge.append({ type: "my.event", payload: { ... }, captureId: "local-id" });
```

Two opt-in DB-tail plugs are provided. Both call the same `bridge.append()` and
carry an opaque event envelope; the SDK invents no app semantics.

- `PostgresPollingCapture` (`src/capture/postgres-polling.ts`) reads an
  app-configured change/outbox table by a monotonically increasing cursor.
  The caller supplies the table, cursor column and a row → event mapper. The
  cursor is persisted in the Bridge store's meta table, batches are bounded,
  errors back off exponentially, and a stable `captureId` makes restarts
  duplicate-safe.

  ```ts
  const capture = new PostgresPollingCapture({
    bridge,
    driver,
    table: "public.app_changes",
    cursorColumn: "id",
    mapper: (row) => ({ type: "sale.created", payload: row.payload }),
    captureId: (row) => `change:${row.id}`,
  });
  capture.start(); // or await capture.pollOnce() for deterministic batches
  ```

- `SupabaseRealtimeCapture` (`src/capture/supabase-realtime.ts`) subscribes to
  INSERT / UPDATE changes on a caller-supplied table via
  `@supabase/supabase-js` (optional dependency, lazy-loaded). Missing module
  produces `SUPABASE-UNAVAILABLE`; `start()` needs caller-supplied URL/key or
  an injected client. No credentials live in code.

  ```ts
  const capture = new SupabaseRealtimeCapture({
    bridge,
    table: "app_changes",
    url: process.env.SUPABASE_URL!,
    anonKey: process.env.SUPABASE_ANON_KEY!,
    mapper: (row) => ({ type: "sale.created", payload: row }),
  });
  await capture.start();
  ```

The envelope is opaque: `type` is any non-empty string, `data` is
`{ meta: {...}, payload: unknown }`. The SDK core never validates or interprets
payload contents.

### Other seams (unchanged)

- `Transport` fetch injection: `config.fetchImpl`.
- `TokenStore`: `opts.tokenStore`, or browser `localStorage` by default.
- `Projector`: `bridge.rebuild(projector)` replays the chain into the app DB.

## Rebuild

1. Pull since `0`.
2. Verify payload hashes, chain hashes, per-device continuity, and the manifest.
3. Replay events in `acceptedSeq` order through the app projector.
4. Compare the app's golden snapshot.

## Canonical hashing

`canonicalJson` sorts object keys recursively and preserves array order. It also
honors `toJSON()` exactly as `JSON.stringify` does, so a value hashes identically
before and after a JSON round-trip. This matters for `Date` fields: without it the
client would hash a `Date` as `{}` while the Hub hashes its ISO string, and every
bundle would be quarantined for hash mismatch.

Hashing uses WebCrypto `crypto.subtle.digest` (SHA-256). No Node-only crypto.

## Tests

```bash
npm run build
npm test
```

The real-Hub test is gated on `HUB_URL`, `HUB_DEVICE_TOKEN`, `HUB_DEVICE_ID`, and
`HUB_COMPANY_ID`. Without them it is skipped, not faked.

```bash
HUB_URL=... HUB_DEVICE_TOKEN=... HUB_DEVICE_ID=... HUB_COMPANY_ID=... npm test
```

The SQLite tests need Node.js >= 22 (built-in SQLite module). On an older
runtime the SQLite conformance block is skipped and the rest of the suite still
runs.

The browser SQLite tests run sql.js under Node, so they need no browser and no
WASM hosting setup.

Postgres tests use `pg-mem` in memory by default. `pg-mem` accepts the SQL but
**ignores `ROLLBACK`**, so the conformance rollback case is explicitly skipped
for that adapter (visible in the test name). Set `DATABASE_URL` to run that case
and the real-database e2e / capture suites against real Postgres:

```bash
DATABASE_URL=postgres://... npm test
```

`SUPABASE_URL` and `SUPABASE_ANON_KEY` gate a real Realtime connection smoke
test. Without them it is skipped; no Realtime end-to-end result is claimed.
