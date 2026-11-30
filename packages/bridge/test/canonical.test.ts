import { describe, it, expect } from "vitest";
import { canonicalJson, canonicalize } from "../src/canonical";

describe("canonical", () => {
  it("sorts keys", () => {
    expect(canonicalJson({ b: 1, a: [{ y: 2, x: 1 }] })).toBe('{"a":[{"x":1,"y":2}],"b":1}');
  });
  it("unicode", () => {
    expect(canonicalJson({ z: "é" })).toBe('{"z":"é"}');
  });
  it("dates serialize like JSON round-trip", () => {
    const d = new Date("2026-04-01T00:00:00.000Z");
    const value = { date: d, nested: { at: d } };
    expect(canonicalJson(value)).toBe(canonicalJson(JSON.parse(JSON.stringify(value))));
  });
  it("custom toJSON objects serialize like JSON round-trip", () => {
    const value = { amount: { toJSON: () => ({ minor: 5, unit: "IDR" }) } };
    expect(canonicalJson(value)).toBe(canonicalJson(JSON.parse(JSON.stringify(value))));
  });
  it("nested dates inside arrays match JSON round-trip", () => {
    const value = { rows: [{ at: new Date("2026-04-01T00:00:00.000Z") }, { at: new Date("2026-05-02T03:04:05.678Z") }] };
    expect(canonicalJson(value)).toBe(canonicalJson(JSON.parse(JSON.stringify(value))));
  });
  it("toJSON receives the property key, like JSON.stringify", () => {
    const seen: string[] = [];
    const make = () => ({ a: { toJSON: (k: string) => { seen.push(k); return k; } } });
    const expected = JSON.stringify(make());
    seen.length = 0;
    expect(canonicalJson(make())).toBe(expected);
    expect(seen).toEqual(["a"]);
  });
});