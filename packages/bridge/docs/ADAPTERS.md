# DBHub Bridge SDK v1 — Adapter Author Guide

This guide is for contributors adding a new storage, capture, transport, token-store,
or projector adapter to the Bridge SDK. It describes the seams, the contract that
must be preserved, and the honest test status of every adapter that ships today.

The SDK core (`src/bridge.ts`, `src/sqlite-store.ts`, `src/canonical.ts`,
`src/hashing.ts`, and friends) is adapter-agnostic. Adapters plug in through
small interfaces. **The core never imports Dexie, Fazai types, Node builtins in
browser/RN paths, or OS shell calls.**

## 1. Architecture map

One SDK core, five seams:

| Seam | Interface | Role |
| --- | --- | --- |
| `BridgeStore` | `src/store-interface.ts` | Local persistence: meta, bundles, outbox, captures, events, number blocks, consumed numbers, transactions. |
| `CaptureSource` | `src/capture/*` | Turns app-DB changes into `BridgeEventInput` appends. |
| `Transport` | `src/transport.ts` | HTTP to the Hub; `fetchImpl` is injectable for tests/offline. |
| `TokenStore` | `src/token-store.ts` | Device token at rest. |
| `Projector` / rebuild | `Bridge.rebuild()` | Replays accepted bundles into the app DB. |

Data flow: app DB → Capture → `Bridge.append` → local SQLite/Postgres/Dexie store
→ `Bridge.sync` → Hub → `Bridge.pull` → local store → `Bridge.rebuild`.

### What the SDK does NOT do

- Validate accounting semantics. The SDK carries opaque event payloads; the app
  owns meaning.
- Own the app database. It reads app rows through capture mappers and writes
  rebuilt state back through the app's own projector hooks.
- Run the Hub. The Hub is a separate service (`src/` at the repo root).
- Hold Drive credentials. Storage targets are Hub-side concerns.
- Mint numbers outside delegated blocks. Number blocks are issued by the Hub;
  the SDK only consumes from a held block.
- Schedule sync. The host app calls `bridge.sync()` / `bridge.pull()` on its own
  cadence (online event, timer, foreground, etc.).

## 2. Adapter inventory (honest status)

### Storage adapters

| Adapter | Driver / backend | Status | Notes |
| --- | --- | --- | --- |
| `DexieBridgeStore` | IndexedDB via Dexie | Unit + real-Hub tested; **default** | `src/store.ts`. Only file that may import Dexie or reference `BridgeDb`. |
| `MemoryBridgeStore` | In-memory | Unit tested | Tests only; write-lock transactions with rollback. |
| `SqliteStore` + `NodeSqliteDriver` | Node 22 `node:sqlite` | Unit + real-Hub tested | No native npm dependency. Requires Node >= 22. |
| `SqliteStore` + `BrowserSqliteDriver` | sql.js / WASM | Unit + real-Hub tested | OPFS persistence is **host-owned** via `export()` / `initialBytes`. `@sqlite.org/sqlite-wasm` with OPFS VFS is **not** implemented. |
| `SqliteStore` + `ReactNativeSqliteDriver` | expo-sqlite async seam | **Test-double only** | Exercised in Node through `test/fixtures/rn-sqlite-double.ts` (sql.js-backed, real BEGIN/COMMIT/ROLLBACK). **No real device or emulator run.** Gated path: `RN_DEVICE_TEST=1` + `RN_DEVICE_DB_NAME` + installed `expo-sqlite`. |
| `PostgresStore` + `NodePgDriver` | `pg` | Unit + real Postgres tested, incl. rollback | Supabase endpoint compatible (Postgres). |

### Capture adapters

| Adapter | Status | Notes |
| --- | --- | --- |
| `explicit` (default) | Tested | App calls `bridge.append` directly. |
| `postgres-polling` | Real-DB tested (pg-mem + `DATABASE_URL`) | Polls a Postgres table, maps rows to `BridgeEventInput`. |
| `supabase-realtime` | Code present, **not live-tested** | Gated on `SUPABASE_URL` + `SUPABASE_ANON_KEY`; no Realtime end-to-end result is claimed. |

### Known gaps (not yet implemented)

- No live SaaS control plane adapter.
- No device-side SAL / Drive integration (Hub-side concern).
- No client version gating.
- No Hub multi-company support in the SDK.
- One bundle per event; PRD batching is not implemented.

## 3. How to add a `BridgeStore` adapter

1. **Implement every method** in `src/store-interface.ts`: `meta`, `bundles`,
   `outbox`, `captures`, `events`, `numberBlocks`, `consumedNumbers`, plus
   `transaction(tableNames, fn)` and `open()` / `close()` where applicable.
2. **Real transaction semantics with rollback.** `transaction` must `BEGIN` /
   `COMMIT` on success and `ROLLBACK` on throw. Nested transactions must be
   rejected with `SQLITE-TX-001` (or the adapter's equivalent guard).
3. **Stable IDs and indexes.** Primary keys (`bundleId`, `captureId`,
   `eventId`, `blockId`, `idempotencyKey`) and the documented indexes must be
   honored so lookups and chain replay are stable.
4. **JSON columns round-trip identically.** `payload`, `rawBundle`, and `data`
   are written with `JSON.stringify` and read with `JSON.parse`. Do not
   re-canonicalize in storage; `canonicalJson` (sorted keys, compact, UTF-8,
   arrays ordered, `toJSON` honored once with key) is applied only when hashing.
   Hash inputs must stay byte-identical.
5. **Preserve dual-head chain data.** Store `acceptedHead`/`localHead` via
   `meta`, plus `acceptedSeq`, `localSeq`, `rawBundle`, `devicePrevHash`,
   `bundleHash`, `chainHash`. The SDK core owns chain and re-chain logic
   (`src/bridge.ts`); the adapter must not reimplement it.
6. **Driver seam (for SQL adapters).** Implement `SqliteDriver`
   (`src/sqlite-driver.ts`): `exec`, `prepare -> { get, all, run }`,
   `transaction`, optional `close`. Keep the driver free of Node builtins in
   browser/RN paths and of OS shell calls.
7. **Conformance suite.** Add the adapter to `test/store-conformance.test.ts`
   and make all 8 cases pass, including the rollback case (unless the backend
   genuinely ignores `ROLLBACK`, in which case skip it explicitly and visibly).
8. **Fake-Hub e2e.** Add an e2e test following `test/sqlite-browser-e2e.test.ts`
   (append 3 offline → sync → pull → rebuild with manifest, per-device chain
   order).
9. **Real-Hub gated test.** Add a test gated on the env vars in §6 and skip
   honestly when absent.
10. **Static-check rule.** Add a rule in `test/static-check.test.ts` so the new
    driver/adapter cannot leak into other modules (see the expo-sqlite and
    sql.js rules).
11. **README row.** Add a row to the adapter table in `README.md`.

## 4. How to add a Capture adapter

1. Implement a mapper that produces an opaque `BridgeEventInput` (or
   `Bridge.append` input). **No app semantics in SDK core** — the mapper is
   supplied by the host app.
2. **Stable `captureId` is mandatory** for dedupe. The store keys captures by
   `captureId`; replay must be idempotent.
3. **Stable cursor required for restart safety.** Persist progress in `meta`
   (`store.meta.set`) and resume from it after a restart.
4. **Advance the cursor only after successful appends.** If an append throws,
   leave the cursor where it was so the row is retried.
5. **Document skipped rows.** Rows that are intentionally skipped (filtered,
   already captured, out of scope) must be recorded in the adapter's own
   documentation and tests.
6. Register the new mode in the `CaptureSource` union. The default remains
   `explicit`.

## 5. Wire contract to preserve (SDK v1 freeze)

Do not change these without a version bump and a migration plan:

- **Canonical JSON:** sorted keys, compact, UTF-8, arrays ordered, `toJSON`
  honored once with key. `canonicalJson` lives in `src/canonical.ts`.
- **Hashes:** `payloadHash` over the payload; `bundleHash` over the bundle minus
  `bundleHash`; `devicePrevHash` chains bundles per device.
- **Hub assigns the chain hash.** The SDK sends `devicePrevHash`; the Hub assigns
  `chainPrevHash` and `chainHash` at acceptance. Never compute the chain hash client-side.
- **Pull cursor is `acceptedSeq`, not `hubSeq`.**
- **IDs:** `bdl_` (bundle), `dev_` (device), `evt_` (event). Period is
  `YYYY-MM`. `companyId` comes from Hub pairing only.
- **Replay in `acceptedSeq` order.** Projector contract: reset → apply →
  snapshot.

## 6. Cross-platform rules

- No `C:\` paths, UNC literals, backslash separators, `sc.exe`, `netsh`, or
  `powershell` in core.
- OS-specific code stays out of `src/` except the allowed locations listed in
  `AGENTS.md` (`src/platform/paths.ts`, `src/bin/service-*.cjs`,
  `src/services/metrics/host-windows.ts`, `scripts/install.ps1`,
  `scripts/uninstall.ps1`).
- New operational scripts must be Node `.mjs`, not PowerShell, unless truly
  Windows-only.
- Platform paths come from the host app; adapters receive paths/URLs from the
  caller and never hardcode them.
- Device tokens: mode `0600` on POSIX where a filesystem is available. Browser
  and React Native storage is best-effort and must be documented as such.

## 7. Test gating

Report skipped tests honestly. Never claim a gated path passed without a run.

| Gate | Env vars |
| --- | --- |
| Real Hub | `HUB_URL`, `HUB_DEVICE_TOKEN`, `HUB_DEVICE_ID`, `HUB_COMPANY_ID` |
| Real Postgres | `DATABASE_URL` |
| Realtime (Supabase) | `SUPABASE_URL`, `SUPABASE_ANON_KEY` |
| Real device (RN) | `RN_DEVICE_TEST=1` + `RN_DEVICE_DB_NAME` (+ installed `expo-sqlite`) |

Without these, the relevant suites are skipped, not faked. State the skip count
in any report.