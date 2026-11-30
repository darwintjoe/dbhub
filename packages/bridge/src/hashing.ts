import { canonicalJson } from "./canonical";
import type { BundleV1 } from "./types";

export async function sha256Hex(input: string): Promise<string> {
  const data = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export async function payloadHash(payload: unknown): Promise<string> {
  return sha256Hex(canonicalJson(payload));
}

export async function bundleHashFromBundle(bundle: BundleV1 | Omit<BundleV1, "bundleHash">): Promise<string> {
  const copy: Record<string, unknown> = { ...bundle };
  delete copy.bundleHash;
  return sha256Hex(canonicalJson(copy));
}

export async function chainHashAsync(prevChainHash: string | null, bundleHash: string): Promise<string> {
  const input = prevChainHash === null ? bundleHash : `${prevChainHash}:${bundleHash}`;
  return sha256Hex(input);
}