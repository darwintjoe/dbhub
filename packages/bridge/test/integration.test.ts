import { describe, it, expect } from "vitest";
import { Bridge } from "../src/bridge";
import { MemoryTokenStore } from "../src/token-store";
import { payloadHash, bundleHashFromBundle } from "../src/hashing";
import { setMeta } from "../src/store";
import type { BundleV1 } from "../src/types";

const HUB_URL = process.env.HUB_URL;
const HUB_DEVICE_TOKEN = process.env.HUB_DEVICE_TOKEN;
const HUB_DEVICE_ID = process.env.HUB_DEVICE_ID;
const HUB_COMPANY_ID = process.env.HUB_COMPANY_ID;

describe.skipIf(!HUB_URL || !HUB_DEVICE_TOKEN || !HUB_DEVICE_ID || !HUB_COMPANY_ID)(
  "integration: real Hub",
  () => {
    it("append -> sync -> pull -> verify hashes -> rebuild", async () => {
      const streamId = `sdk-integration-${Date.now()}`;
      const dbName = `sdk-integration-${Date.now()}`;
      const bridge = new Bridge(
        {
          hubUrl: HUB_URL!,
          ledgerStreamId: streamId,
          companyId: HUB_COMPANY_ID!,
          deviceId: HUB_DEVICE_ID!,
          deviceToken: HUB_DEVICE_TOKEN!,
          dbName,
        },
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

      const captureId = `cap-${Date.now()}`;
      const appended = await bridge.append({
        type: "sdk.integration",
        payload: { n: Date.now() },
        captureId,
      });
      expect(appended.bundleId).toMatch(/^bdl_/);
      expect(appended.ingestResult).toBeNull();

      await bridge.sync();

      const pulled = await bridge.pull(0);
      const found = pulled.find((b) => b.bundleId === appended.bundleId);
      expect(found).toBeTruthy();
      expect(found!.bundleId).toBe(appended.bundleId);

      const reconstructed: BundleV1 = {
        bundleId: found!.bundleId,
        companyId: HUB_COMPANY_ID!,
        ledgerStreamId: streamId,
        deviceId: found!.deviceId,
        userId: found!.deviceId,
        period: found!.createdAt.slice(0, 7),
        devicePrevHash: found!.devicePrevHash,
        payloadHash: found!.payloadHash,
        bundleHash: found!.bundleHash,
        eventCount: found!.payload.length,
        schemaVersion: 1,
        bundleFormatVersion: 1,
        createdAt: found!.createdAt,
        payload: found!.payload,
      };
      expect(await payloadHash(found!.payload)).toBe(found!.payloadHash);
      expect(await bundleHashFromBundle(reconstructed)).toBe(found!.bundleHash);

      const rebuilt = await bridge.rebuild();
      expect(rebuilt.ok).toBe(true);
      expect(rebuilt.errors).toEqual([]);
      expect(rebuilt.manifest).toBeTruthy();

      const sorted = [...pulled].sort((a, b) => a.acceptedSeq - b.acceptedSeq);
      const head = sorted[sorted.length - 1];
      expect(rebuilt.manifest!.latestAcceptedSeq).toBe(head.acceptedSeq);
      expect(rebuilt.manifest!.latestBundleId).toBe(head.bundleId);
      expect(rebuilt.manifest!.latestChainHash).toBe(head.chainHash);
    });
  },
);