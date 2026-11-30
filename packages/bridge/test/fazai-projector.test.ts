import { describe, it, expect } from "vitest";
import { Bridge } from "../src/bridge";
import { DexieBridgeStore } from "../src/store";
import { MemoryBridgeStore } from "../src/memory-store";
import { MemoryTokenStore } from "../src/token-store";
import { Transport } from "../src/transport";
import { setMeta } from "../src/store";
import { chainHashAsync } from "../src/hashing";
import { SqliteStore } from "../src/sqlite-store";
import { NodeSqliteDriver } from "../src/sqlite-node";
import {
  FazaiFixtureDb,
  type FazaiAccount,
  type FazaiAccountMonthlySummary,
  type FazaiTransaction,
} from "./fixtures/fazai-fixture";

interface GoldenSnapshot {
  transactionCount: number;
  accountTotals: Record<string, { debit: number; credit: number }>;
  monthlySummaries: Array<{ accountId: string; year: number; month: number; totalDebit: number; totalCredit: number }>;
}

function toDate(value: unknown): Date {
  return value instanceof Date ? value : new Date(String(value));
}

/**
 * Golden snapshot derived from the app database itself, so the rebuilt app DB is
 * compared against the seeded app DB by the same function.
 */
async function snapshotFromDb(db: FazaiFixtureDb): Promise<GoldenSnapshot> {
  const accounts = await db.accounts.toArray();
  const transactions = await db.transactions.toArray();
  const summaries = await db.accountMonthlySummaries.toArray();

  const accountTotals: Record<string, { debit: number; credit: number }> = {};
  for (const account of accounts) accountTotals[account.id] = { debit: 0, credit: 0 };
  for (const tx of transactions) {
    if (tx.isDeleted) continue;
    for (const entry of tx.entries ?? []) {
      if (!accountTotals[entry.accountId]) accountTotals[entry.accountId] = { debit: 0, credit: 0 };
      accountTotals[entry.accountId].debit += entry.debit;
      accountTotals[entry.accountId].credit += entry.credit;
    }
  }

  return {
    transactionCount: transactions.filter((t) => !t.isDeleted).length,
    accountTotals,
    monthlySummaries: summaries
      .map((s) => ({
        accountId: s.accountId,
        year: s.year,
        month: s.month,
        totalDebit: s.totalDebit,
        totalCredit: s.totalCredit,
      }))
      .sort((a, b) =>
        `${a.accountId}-${a.year}-${a.month}`.localeCompare(`${b.accountId}-${b.year}-${b.month}`),
      ),
  };
}

const ACCOUNT_CATALOG: FazaiAccount[] = [
  { id: "acc-cash", code: "1-1100", name: "Cash", type: "cashBank", categoryId: "cat-cashbank", isSystem: true, isActive: true, createdAt: new Date() },
  { id: "acc-sales", code: "4-1000", name: "Sales", type: "income", categoryId: "cat-income", isSystem: true, isActive: true, createdAt: new Date() },
  { id: "acc-expense", code: "5-1000", name: "Expense", type: "expense", categoryId: "cat-expenses", isSystem: true, isActive: true, createdAt: new Date() },
];

async function seedFixture(db: FazaiFixtureDb) {
  await db.accounts.bulkPut(ACCOUNT_CATALOG);

  const transactions: FazaiTransaction[] = [];
  for (let i = 0; i < 10; i++) {
    const amount = 1000 + i * 100;
    const isIncome = i % 2 === 0;
    const date = new Date(2026, i < 5 ? 3 : 4, (i % 27) + 1);
    transactions.push({
      id: `tx-${i + 1}`,
      date,
      description: `seed ${i + 1}`,
      counterparty: i % 3 === 0 ? "Alice" : "",
      type: isIncome ? "income" : "expense",
      createdBy: "u1",
      createdAt: new Date(),
      entries: isIncome
        ? [
            { id: `e${i}a`, accountId: "acc-cash", debit: amount, credit: 0 },
            { id: `e${i}b`, accountId: "acc-sales", debit: 0, credit: amount },
          ]
        : [
            { id: `e${i}a`, accountId: "acc-expense", debit: amount, credit: 0 },
            { id: `e${i}b`, accountId: "acc-cash", debit: 0, credit: amount },
          ],
    });
  }
  await db.transactions.bulkPut(transactions);

  const summaries = new Map<string, FazaiAccountMonthlySummary>();
  for (const tx of transactions) {
    const date = toDate(tx.date);
    for (const entry of tx.entries) {
      const key = `${entry.accountId}-${date.getFullYear()}-${date.getMonth()}`;
      const existing = summaries.get(key);
      if (existing) {
        existing.totalDebit += entry.debit;
        existing.totalCredit += entry.credit;
      } else {
        summaries.set(key, {
          id: key,
          accountId: entry.accountId,
          year: date.getFullYear(),
          month: date.getMonth(),
          totalDebit: entry.debit,
          totalCredit: entry.credit,
          lastCalculated: new Date(),
        });
      }
    }
  }
  await db.accountMonthlySummaries.bulkPut(Array.from(summaries.values()));

  return { transactions, golden: await snapshotFromDb(db) };
}

/**
 * Fazai-shaped projector. It understands only this harness's opaque event type;
 * every other event type on the chain is ignored. Rows are written back into the
 * app tables so the rebuilt app DB can be compared with the seeded one.
 *
 * Monthly summaries are recomputed from the transaction table rather than
 * delta-accumulated, so replaying the chain is idempotent.
 */
function makeProjector(db: FazaiFixtureDb) {
  const recalcSummary = async (accountId: string, year: number, month: number) => {
    const all = await db.transactions.toArray();
    let totalDebit = 0;
    let totalCredit = 0;
    for (const tx of all) {
      if (tx.isDeleted) continue;
      const date = toDate(tx.date);
      if (date.getFullYear() !== year || date.getMonth() !== month) continue;
      for (const entry of tx.entries ?? []) {
        if (entry.accountId !== accountId) continue;
        totalDebit += entry.debit;
        totalCredit += entry.credit;
      }
    }
    const key = `${accountId}-${year}-${month}`;
    if (totalDebit === 0 && totalCredit === 0) {
      await db.accountMonthlySummaries.delete(key);
      return;
    }
    await db.accountMonthlySummaries.put({
      id: key,
      accountId,
      year,
      month,
      totalDebit,
      totalCredit,
      lastCalculated: new Date(),
    });
  };

  return {
    async reset() {
      await db.transactions.clear();
      await db.accounts.clear();
      await db.accountMonthlySummaries.clear();
    },
    async apply(event: any) {
      if (event?.type !== "fazai.journal.posted") return;
      const tx = event?.data?.payload?.transaction;
      if (!tx || typeof tx.id !== "string") return;

      // Reference accounts are re-established from the harness catalog.
      for (const account of ACCOUNT_CATALOG) {
        await db.accounts.put({ ...account, createdAt: new Date() });
      }

      await db.transactions.put({
        ...tx,
        date: toDate(tx.date),
        createdAt: toDate(tx.createdAt),
      });

      const date = toDate(tx.date);
      const touched = new Set<string>();
      for (const entry of tx.entries ?? []) touched.add(entry.accountId);
      for (const accountId of touched) {
        await recalcSummary(accountId, date.getFullYear(), date.getMonth());
      }
    },
    async snapshot() {
      return snapshotFromDb(db);
    },
  };
}

function makeFetch(handler: (url: string, init?: any) => any) {
  return async (url: string, init?: any) => {
    const result = await handler(url, init);
    return new Response(JSON.stringify(result.body ?? {}), {
      status: result.status ?? 200,
      headers: { "Content-Type": "application/json" },
    });
  };
}

/**
 * Bundles in per-device chain order. Dexie's toArray() returns primary-key order,
 * so chain order must be reconstructed from the outbox localSeq sequence.
 */
async function bundlesInChainOrder(store: any, deviceId: string) {
  const outbox = await store.outbox.byDevice(deviceId);
  outbox.sort((a: any, b: any) => (a.localSeq ?? 0) - (b.localSeq ?? 0));
  const ordered: any[] = [];
  for (const row of outbox) {
    const bundle = await store.bundles.get(row.bundleId);
    if (bundle) ordered.push(bundle);
  }
  return ordered;
}

async function runScenario(storeFactory: () => any, dbName: string, dispose?: () => void) {
  const fixtureDb = new FazaiFixtureDb(`${dbName}-fixture`);
  const seeded = await seedFixture(fixtureDb);
  const golden = seeded.golden;

  const store = storeFactory();
  await store.open?.();

  const bridge = new Bridge(
    { hubUrl: "http://hub", ledgerStreamId: "fazai", companyId: "cmp_1", deviceId: "dev_1", deviceToken: "tok", dbName },
    { tokenStore: new MemoryTokenStore(), store },
  );
  await bridge.init();

  for (const tx of seeded.transactions) {
    await bridge.append({
      type: "fazai.journal.posted",
      payload: { transaction: tx },
      captureId: tx.id,
      meta: { source: "fazai", storeId: "opaque-store" },
    });
  }

  const bundles = await bundlesInChainOrder(store, "dev_1");
  expect(bundles.length).toBe(10);
  expect(bundles[0].devicePrevHash).toBeNull();

  const pulledBundles: any[] = [];
  let prevChain: string | null = null;
  for (let i = 0; i < bundles.length; i++) {
    const b = bundles[i];
    const ch = await chainHashAsync(prevChain, b.bundleHash);
    pulledBundles.push({
      acceptedSeq: i + 1,
      hubSeq: i + 1,
      bundleId: b.bundleId,
      deviceId: b.deviceId,
      devicePrevHash: b.devicePrevHash,
      payloadHash: b.payloadHash,
      bundleHash: b.bundleHash,
      chainPrevHash: prevChain,
      chainHash: ch,
      createdAt: b.createdAt,
      payload: b.payload,
    });
    prevChain = ch;
  }

  const fetchImpl = makeFetch(async (url, init) => {
    if (url.endsWith("/api/v1/status")) return { body: { companyId: "cmp_1", chain: { latestAcceptedSeq: 0, latestHubSeq: 0, latestChainHash: null }, counts: {} } };
    if (url.endsWith("/api/v1/relay/bundles")) {
      const body = JSON.parse(String(init?.body ?? "{}"));
      return { body: { status: "accepted", hubSeq: 1, chainHash: `h-${body.bundleId}` } };
    }
    if (url.includes("/api/v1/pull")) return { body: { bundles: pulledBundles, nextSince: pulledBundles.length } };
    if (url.endsWith("/api/v1/manifest")) {
      return {
        body: {
          manifestId: "m",
          companyId: "cmp_1",
          ledgerStreamId: "fazai",
          replicaId: "hub",
          replicaType: "hub",
          latestBundleId: pulledBundles[pulledBundles.length - 1].bundleId,
          latestBundleHash: pulledBundles[pulledBundles.length - 1].bundleHash,
          latestHubSeq: pulledBundles.length,
          latestChainHash: prevChain,
          latestAcceptedSeq: pulledBundles.length,
          latestSnapshotId: null,
          latestClosedPeriod: null,
          schemaVersion: 1,
          bundleFormatVersion: 1,
          updatedAt: new Date().toISOString(),
        },
      };
    }
    return { status: 404, body: {} };
  });
  (bridge as any).transport = new Transport({ baseUrl: "http://hub", getToken: async () => "tok", fetchImpl });

  await bridge.sync();
  const pulled = await bridge.pull(0);
  expect(pulled.length).toBe(10);

  const rebuilt = await bridge.rebuild(makeProjector(fixtureDb));
  expect(rebuilt.errors).toEqual([]);
  expect(rebuilt.ok).toBe(true);
  expect(rebuilt.manifest).toBeTruthy();

  const snapshot = await makeProjector(fixtureDb).snapshot();
  expect(snapshot).toEqual(golden);
  dispose?.();
}

describe("Fazai-shaped SDK harness", () => {
  it("runs with DexieBridgeStore", async () => {
    const dbName = `fazai-dexie-${Date.now()}`;
    await runScenario(() => new DexieBridgeStore(dbName), dbName);
  });

  it("runs with MemoryBridgeStore", async () => {
    const dbName = `fazai-memory-${Date.now()}`;
    await runScenario(() => new MemoryBridgeStore(), dbName);
  });

  it("runs with SqliteStore", async () => {
    const dbName = `fazai-sqlite-${Date.now()}`;
    const driver = new NodeSqliteDriver(":memory:");
    await runScenario(() => new SqliteStore(driver), dbName, () => driver.close());
  });
});

const HUB_URL = process.env.HUB_URL;
const HUB_DEVICE_TOKEN = process.env.HUB_DEVICE_TOKEN;
const HUB_DEVICE_ID = process.env.HUB_DEVICE_ID;
const HUB_COMPANY_ID = process.env.HUB_COMPANY_ID;

describe.skipIf(!HUB_URL || !HUB_DEVICE_TOKEN || !HUB_DEVICE_ID || !HUB_COMPANY_ID)("Fazai harness: real Hub", () => {
  it("append -> sync -> pull -> rebuild", async () => {
    const dbName = `fazai-real-${Date.now()}`;
    const fixtureDb = new FazaiFixtureDb(`${dbName}-fixture`);
    const seeded = await seedFixture(fixtureDb);
    const golden = seeded.golden;

    const bridge = new Bridge(
      { hubUrl: HUB_URL!, ledgerStreamId: `fazai-${Date.now()}`, companyId: HUB_COMPANY_ID!, deviceId: HUB_DEVICE_ID!, deviceToken: HUB_DEVICE_TOKEN!, dbName },
      { tokenStore: new MemoryTokenStore() },
    );
    await bridge.init();

    // Recover this device's accepted head from the Hub before appending, so a
    // fresh local SDK store does not fork the per-device chain.
    const prior = await bridge.pull(0);
    const deviceHead =
      prior
        .filter((b) => b.deviceId === HUB_DEVICE_ID)
        .sort((a, b) => a.acceptedSeq - b.acceptedSeq)
        .at(-1)?.bundleHash ?? null;
    if (deviceHead) {
      await setMeta(bridge.db, `acceptedHead:${HUB_DEVICE_ID!}`, deviceHead);
    }

    for (const tx of seeded.transactions) {
      await bridge.append({
        type: "fazai.journal.posted",
        payload: { transaction: tx },
        captureId: tx.id,
        meta: { source: "fazai", storeId: "opaque-store" },
      });
    }

    await bridge.sync();
    const pulled = await bridge.pull(0);
    expect(pulled.length).toBeGreaterThanOrEqual(seeded.transactions.length);

    const rebuilt = await bridge.rebuild(makeProjector(fixtureDb));
    expect(rebuilt.ok).toBe(true);
    expect(rebuilt.errors).toEqual([]);
    expect(rebuilt.manifest).toBeTruthy();

    const snapshot = await makeProjector(fixtureDb).snapshot();
    expect(snapshot).toEqual(golden);
  });
});
