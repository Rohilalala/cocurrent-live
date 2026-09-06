import { describe, expect, it } from "vitest";
import {
  CanonicalJsonError,
  canonicalHash,
  canonicalJson,
  requestBodyHash,
  sha256Hex,
  sortById,
} from "../src/canonical.js";

describe("canonicalJson", () => {
  it("sorts object keys recursively and preserves array order", () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: [3, 1, 2] } })).toBe(
      '{"a":{"c":[3,1,2],"d":2},"b":1}',
    );
  });

  it("emits no whitespace", () => {
    expect(canonicalJson({ a: [1, 2], b: "x" })).not.toMatch(/\s/);
  });

  it("produces the same text regardless of insertion order", () => {
    const one = { epochId: "e1", projectId: "p1", sequence: 3 };
    const two = { sequence: 3, projectId: "p1", epochId: "e1" };
    expect(canonicalJson(one)).toBe(canonicalJson(two));
    expect(canonicalHash(one)).toBe(canonicalHash(two));
  });

  it("sorts keys by code point, not UTF-16 code unit", () => {
    // U+1F600 (astral, code point 0x1F600) must sort AFTER U+FF21 (0xFF21),
    // but its leading surrogate 0xD83D sorts before it in UTF-16 order.
    const encoded = canonicalJson({ "\u{1F600}": 1, Ａ: 2 });
    expect(encoded).toBe('{"Ａ":2,"\u{1F600}":1}');
  });

  it("rejects non-integer numbers", () => {
    expect(() => canonicalJson({ ratio: 0.5 })).toThrow(CanonicalJsonError);
    expect(() => canonicalJson({ n: Number.NaN })).toThrow(CanonicalJsonError);
    expect(() => canonicalJson({ n: Number.POSITIVE_INFINITY })).toThrow(CanonicalJsonError);
    expect(() => canonicalJson({ n: 2 ** 53 })).toThrow(/safe range/);
  });

  it("names the failing path", () => {
    expect(() => canonicalJson({ a: { b: [1, 1.5] } })).toThrow(/at \.a\.b\[1\]/);
  });

  it("normalises negative zero", () => {
    expect(canonicalJson({ n: -0 })).toBe('{"n":0}');
  });

  it("rejects unpaired surrogates, which have no UTF-8 encoding", () => {
    expect(() => canonicalJson({ s: "\uD800" })).toThrow(/unpaired surrogate/);
  });

  it("rejects undefined properties and non-plain objects", () => {
    expect(() => canonicalJson({ a: undefined })).toThrow(/undefined property/);
    expect(() => canonicalJson({ d: new Date(0) })).toThrow(/only plain objects/);
  });

  it("rejects circular structures", () => {
    const a: Record<string, unknown> = {};
    a.self = a;
    expect(() => canonicalJson(a)).toThrow(/circular/);
  });

  it("hashes a known value to a stable digest", () => {
    expect(sha256Hex("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(canonicalHash({})).toBe(sha256Hex("{}"));
    expect(requestBodyHash({ b: 1, a: 2 })).toBe(sha256Hex('{"a":2,"b":1}'));
  });
});

describe("sortById", () => {
  it("orders set-like arrays before hashing so member discovery order cannot matter", () => {
    const forward = [{ id: "b" }, { id: "a" }, { id: "c" }];
    const reverse = [{ id: "c" }, { id: "b" }, { id: "a" }];
    expect(canonicalHash(sortById(forward))).toBe(canonicalHash(sortById(reverse)));
  });

  it("does not mutate its input", () => {
    const items = [{ id: "b" }, { id: "a" }];
    sortById(items);
    expect(items[0]?.id).toBe("b");
  });
});
