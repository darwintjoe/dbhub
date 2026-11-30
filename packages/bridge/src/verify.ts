import { chainHashAsync, sha256Hex } from "./hashing";
import { canonicalJson } from "./canonical";
import type { PulledBundle, Manifest } from "./types";

export interface VerifyResult {
  ok: boolean;
  errors: string[];
}

export async function verifyPayloadHashes(bundles: PulledBundle[]): Promise<string[]> {
  const errors: string[] = [];
  for (const b of bundles) {
    const recomputed = await sha256Hex(canonicalJson(b.payload));
    if (recomputed !== b.payloadHash) {
      errors.push(`payload hash mismatch for bundle ${b.bundleId}`);
    }
  }
  return errors;
}

export async function verifyChainHashes(bundles: PulledBundle[]): Promise<string[]> {
  const errors: string[] = [];
  const sorted = [...bundles].sort((a, b) => a.acceptedSeq - b.acceptedSeq);
  let prev: string | null = null;
  for (const b of sorted) {
    if (b.chainPrevHash !== prev) {
      errors.push(`chainPrevHash mismatch for bundle ${b.bundleId}`);
    }
    const expected = await chainHashAsync(prev, b.bundleHash);
    if (expected !== b.chainHash) {
      errors.push(`chainHash mismatch for bundle ${b.bundleId}`);
    }
    prev = b.chainHash;
  }
  return errors;
}

export function verifyDeviceContinuity(bundles: PulledBundle[]): string[] {
  const errors: string[] = [];
  const byDevice = new Map<string, PulledBundle[]>();
  for (const b of bundles) {
    const list = byDevice.get(b.deviceId) ?? [];
    list.push(b);
    byDevice.set(b.deviceId, list);
  }
  for (const [deviceId, list] of byDevice) {
    const sorted = [...list].sort((a, b) => a.acceptedSeq - b.acceptedSeq);
    let head: string | null = null;
    for (const b of sorted) {
      if (head === null) {
        if (b.devicePrevHash !== null) errors.push(`first bundle for device ${deviceId} must have null devicePrevHash`);
      } else if (b.devicePrevHash !== head) {
        errors.push(`device chain break for device ${deviceId} at bundle ${b.bundleId}`);
      }
      head = b.bundleHash;
    }
  }
  return errors;
}

export function verifyManifest(manifest: Manifest, bundles: PulledBundle[]): string[] {
  const errors: string[] = [];
  const maxAccepted = bundles.reduce((m, b) => Math.max(m, b.acceptedSeq), 0);
  if (manifest.latestAcceptedSeq !== maxAccepted) {
    errors.push(`manifest latestAcceptedSeq ${manifest.latestAcceptedSeq} !== ${maxAccepted}`);
  }
  if (bundles.length > 0) {
    const last = [...bundles].sort((a, b) => a.acceptedSeq - b.acceptedSeq).at(-1)!;
    if (manifest.latestBundleId !== last.bundleId) errors.push("manifest latestBundleId mismatch");
    if (manifest.latestChainHash !== last.chainHash) errors.push("manifest latestChainHash mismatch");
  }
  return errors;
}

export async function verifyAll(bundles: PulledBundle[], manifest: Manifest): Promise<VerifyResult> {
  const errors = [
    ...(await verifyPayloadHashes(bundles)),
    ...(await verifyChainHashes(bundles)),
    ...verifyDeviceContinuity(bundles),
    ...verifyManifest(manifest, bundles),
  ];
  return { ok: errors.length === 0, errors };
}
