import { describe, expect, test } from "vitest";
import { findCredentials } from "@cocurrent/contracts";
import {
  cleanOutput,
  HIDDEN,
  LEFT_OUT,
  OUTPUT_BYTES,
  START_BYTES,
} from "../src/collab/check-output.js";

/** What a check printed, before it is stored: the rules of docs/SECURITY.md "A check's output". */

// Built here, so that no file holds anything token-shaped.
const TOKEN = ["gh", "p_", "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8"].join("");
const KEY_BODY = Array.from({ length: 12 }, (_, i) =>
  Buffer.from(`not a real key, line ${String(i)} of this test's own text..`).toString("base64"),
);
const dashes = "-".repeat(5);
const BEGIN = `${dashes}BEGIN RSA PRIVATE KEY${dashes}`;
const END = `${dashes}END RSA PRIVATE KEY${dashes}`;
const clean = (text: string) => cleanOutput(Buffer.from(text), null);

test("the fixtures are what the detector blocks", () => {
  for (const text of [TOKEN, [BEGIN, ...KEY_BODY, END].join("\n")]) {
    expect(findCredentials(Buffer.from(text)).some((f) => f.block)).toBe(true);
  }
});

describe("a check's output, cleaned", () => {
  test("colours and other escapes go; other control and direction characters are written out", () => {
    expect(clean("\u001b[31mnot ok\u001b[0m 1\r\n\u001b]0;title\u0007\tdone\n")).toBe(
      "not ok 1\n\tdone\n",
    );
    expect(clean("a\u0000b\rc\u202ed\u2028e\u0085f")).toBe(
      "a\\u{0}b\\u{D}c\\u{202E}d\\u{2028}e\\u{85}f",
    );
  });

  test("bytes that are not UTF-8 are replaced", () => {
    expect(cleanOutput(Buffer.from([0x61, 0xff, 0x62, 0xc3]), null)).toBe("a\ufffdb\ufffd");
  });

  test("a line holding a credential is replaced; colours inside it do not hide it", () => {
    expect(clean(`before\nauthorization: ${TOKEN}\nafter`)).toBe(`before\n${HIDDEN}\nafter`);
    const coloured = `${TOKEN.slice(0, 8)}\u001b[1m${TOKEN.slice(8)}`;
    expect(clean(`x ${coloured} y`)).toBe(HIDDEN);
    // UTF-16 text: a NUL after each character.
    expect(clean(`one\n${[...TOKEN].join("\0")}\ntwo`)).toBe(`one\n${HIDDEN}\ntwo`);
  });

  test("a private key is hidden from its first line to its last", () => {
    expect(clean(["a", BEGIN, ...KEY_BODY, END, "b"].join("\n"))).toBe(`a\n${HIDDEN}\nb`);
    // Its end was never printed: everything after its start.
    expect(clean(["a", BEGIN, ...KEY_BODY].join("\n"))).toBe(`a\n${HIDDEN}`);
    // Its start was never printed: what can be its lines, back from the end.
    expect(clean(["tests: 3 failed", ...KEY_BODY, "c2hvcnQ=", END, "b"].join("\n"))).toBe(
      `tests: 3 failed\n${HIDDEN}\nb`,
    );
    const inBase64 = Buffer.from([BEGIN, ...KEY_BODY, END].join("\n")).toString("base64");
    const wrapped = inBase64.match(/.{1,64}/g) as string[];
    expect(clean(["data:", ...wrapped, "kind: Secret"].join("\n"))).toBe(
      `data:\n${HIDDEN}\nkind: Secret`,
    );
  });

  const line = (i: number) => `line ${String(i).padStart(6, "0")} ${"x".repeat(20)}\n`;
  const lines = (from: number, to: number) =>
    Array.from({ length: to - from }, (_, i) => line(from + i)).join("");

  test("at most 32 KB: the first 4 KB and, mostly, the end, with a mark between", () => {
    const short = lines(0, 500);
    expect(clean(short)).toBe(short);
    for (const output of [
      clean(lines(0, 5_000)),
      cleanOutput(Buffer.from(lines(0, 400)), Buffer.from(lines(4_000, 5_000))),
      // Writing a character out makes it longer: the bound is on what is stored.
      clean(`start\n${"\u0001".repeat(30_000)}\nthe end`),
      clean(`start ${"é€😀".repeat(20_000)} the end`),
    ]) {
      expect(Buffer.byteLength(output)).toBeLessThanOrEqual(OUTPUT_BYTES);
      expect(Buffer.byteLength(output)).toBeGreaterThan(OUTPUT_BYTES - 200);
      const [start = "", rest = ""] = output.split(`\n${LEFT_OUT}\n`);
      expect(Buffer.byteLength(start)).toBeLessThanOrEqual(START_BYTES);
      expect(Buffer.byteLength(start)).toBeGreaterThan(START_BYTES - 40);
      expect(Buffer.byteLength(rest)).toBeGreaterThan(OUTPUT_BYTES - START_BYTES - 100);
      expect(output).not.toContain("\ufffd");
    }
    expect(clean(lines(0, 5_000)).startsWith("line 000000")).toBe(true);
    expect(clean(lines(0, 5_000)).endsWith(line(4_999))).toBe(true);
  });

  test("where the runner cut, the partial line goes: a credential there may not show itself", () => {
    const margin = 8 << 10;
    // What the runner hands over: 12 KB from the start, 36 KB from the end, cut anywhere.
    const startCut = `${lines(0, 340)}the token is ${TOKEN.slice(0, 20)}`;
    const endCut = `${TOKEN.slice(12)} was the token\n${lines(4_000, 4_800)}`;
    const output = cleanOutput(Buffer.from(startCut), Buffer.from(endCut));
    expect(output).not.toContain(TOKEN.slice(12, 30));
    expect(output).not.toContain("the token");
    // One line longer than what is kept beyond the cut loses that much and no more.
    const long = cleanOutput(
      Buffer.from(`begin ${"a".repeat(3_000)}${TOKEN.slice(0, 20)}${"b".repeat(margin - 20)}`),
      Buffer.from(`${TOKEN.slice(12)}${"c".repeat(margin)}tail`),
    );
    expect(long).toBe(`begin ${"a".repeat(3_000)}\n${LEFT_OUT}\n${"c".repeat(TOKEN.length - 12)}tail`);
  });
});
