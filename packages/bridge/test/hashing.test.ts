import { describe, it, expect } from "vitest";
import { payloadHash, sha256Hex } from "../src/hashing";

describe("hashing", () => {
  it("sha256 known", async () => {
    expect(await sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });
  it("payload hash", async () => {
    expect(await payloadHash({ a: 1 })).toBeTruthy();
  });
});