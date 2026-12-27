import { describe, expect, test } from "vitest";
import { cleanDeviceName, deviceNameProblem, tidyDeviceName } from "../src/pilot.js";

const cp = (...points: number[]) => String.fromCodePoint(...points);
const [ZWNJ, ZWJ] = ["\u200c", "\u200d"];
/** Tag characters spelling `word`, closed by the cancel tag. */
const flag = (word: string) =>
  `\u{1f3f4}${[...word].map((c) => cp(0xe0000 + (c.codePointAt(0) as number))).join("")}\u{e007f}`;

/** Real names that must pair as typed. */
const ORDINARY = [
  "حاسوب أحمد",
  "\u0600١٢ مكتب", // Arabic number sign
  "המחשב של דנה",
  `علی${ZWNJ}رضا`,
  `لپ${ZWNJ}تاپ می${ZWNJ}شود`,
  `पद्${ZWNJ}मा`,
  `क्${ZWJ}षितिज`,
  `दर्${ZWJ}यापूरकर`, // Marathi eyelash ra
  `র${ZWJ}্যাবের ল্যাপটপ`,
  `হঠাত্${ZWJ}`, // the older spelling of khanda ta, at the end
  `ශ්${ZWJ}රී ලංකා`,
  "โน้ตบุ๊กของสมชาย",
  `dev-👨${ZWJ}👩${ZWJ}👧${ZWJ}👦`,
  `👩🏽${ZWJ}💻 laptop`,
  `🏳\ufe0f${ZWJ}🌈 🏴${ZWJ}☠\ufe0f`,
  `🏃${ZWJ}♀\ufe0f ❤\ufe0f ✈\ufe0f 1\ufe0f\u20e3`,
  `${flag("gbeng")} ${flag("gbsct")} ${flag("gbwls")}`,
  "葛\u{e0100}城のPC",
  "Zoë's MacBook",
];

const HOSTILE = [
  // controls, separators, surrogates
  "a\u0000b",
  "a\tb",
  "a\nb",
  "a\u2028b",
  "a\u2029b",
  "a\ud800b",
  // bidirectional embeddings, overrides and isolates
  ..."\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069".split("").map((c) => `a${c}b`),
  // invisible or blank
  "zero\u200bwidth",
  "soft\u00adhyphen",
  "a\u2060b",
  "a\u2065b",
  "a\ufeffb",
  "a\ufff0b",
  "a\ufff8b",
  "a\ufff9b",
  "a\u034fb",
  "filler\u3164",
  `a${cp(0xe0000)}`,
  `a${cp(0xe0002)}`,
  `a${cp(0xe0080)}`,
  `a${cp(0xe0fff)}`,
  // joiners where they do nothing
  `la${ZWJ}ptop`,
  `la${ZWNJ}ptop`,
  `${ZWNJ}علی`,
  `علی${ZWNJ}`,
  `علی${ZWJ}`,
  `می${ZWNJ}${ZWNJ}شود`,
  `علی${ZWNJ} رضا`,
  `علی${ZWNJ}a`,
  `क${ZWJ}ष`, // no virama
  `क्${ZWNJ}`,
  `क्${ZWNJ}a`,
  `क्${ZWJ}${ZWJ}ष`,
  `a${ZWJ}्`,
  `👨${ZWJ}`,
  `${ZWJ}👨`,
  `👨${ZWJ}${ZWJ}👩`,
  `👨${ZWNJ}👩`,
  `a${ZWJ}👩`,
  "ก\u200dข",
  // tags and variation selectors where they do nothing
  "a\u{e0067}b",
  "🏴\u{e0067}",
  flag("usca"),
  `a${flag("gbeng").slice(2)}`,
  "a\ufe0f",
  "a\ufe00",
  "🌈\ufe0f",
  "✈\ufe0f\ufe0f",
  "1\ufe0f",
  `a${cp(0xe0100)}`,
  "a\u180b",
];

describe("device names", () => {
  test.each(ORDINARY)("%j is accepted as typed", (name) => {
    expect(deviceNameProblem(tidyDeviceName(name))).toBeNull();
    expect(tidyDeviceName(name)).toBe(name);
    expect(cleanDeviceName(name)).toBe(name);
  });

  test.each(HOSTILE)("%j is refused, and cleaned into something that is not", (name) => {
    expect(deviceNameProblem(tidyDeviceName(name))).not.toBeNull();
    expect(deviceNameProblem(cleanDeviceName(name))).toBeNull();
  });

  test("what typed text often carries is mended, not refused", () => {
    expect(tidyDeviceName("\u200elaptop\u200f \u061cx")).toBe("laptop x");
    // A half-space after a letter or digit that never joins the next draws nothing.
    expect(tidyDeviceName(`دا${ZWNJ}ر ۵${ZWNJ}شنبه`)).toBe("دار ۵شنبه");
    expect(tidyDeviceName(`دا${ZWNJ}${ZWNJ}ر`)).toBe("دار");
    // Wide and no-break spaces cannot wrap a name into what looks like another row.
    const wide = `laptop${"\u3000".repeat(30)}\u00a0\u2800\u2003approved`;
    expect(tidyDeviceName(wide)).toBe("laptop approved");
    expect(cleanDeviceName(wide)).toBe("laptop approved");
  });

  /** The connector builds its default name from a user and a folder name: it must never be refused. */
  test("a cleaned default always passes, whatever the folder was called", () => {
    for (const raw of [
      ...ORDINARY,
      ...HOSTILE,
      "-",
      "\u200b\u202e",
      "",
      `u-${"é".repeat(200)}`,
      `u-${"𝒜".repeat(100)}`,
      // The cut at 120 falls just after a joiner, and inside a flag.
      `${"a".repeat(116)}می${ZWNJ}شود`,
      `${"a".repeat(117)}م${ZWNJ}م`,
      `${"a".repeat(110)}${flag("gbeng")}`,
    ]) {
      const name = cleanDeviceName(raw);
      expect([raw, deviceNameProblem(name)]).toEqual([raw, null]);
      expect(name.length).toBeLessThanOrEqual(120);
      expect(name.isWellFormed()).toBe(true);
    }
  });

  test("it drops only what cannot be shown", () => {
    expect(cleanDeviceName("a\u202eb\u0000c")).toBe("abc");
    expect(cleanDeviceName("\u200b")).toBe("device");
  });
});
