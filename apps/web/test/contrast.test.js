/**
 * Accessibility: token contrast.
 *
 * Every token that can carry text must clear WCAG AA (4.5:1) against the two
 * surfaces it is used on. Dot colours are exempt because status never depends
 * on colour alone in this interface — each dot is paired with a text label, and
 * that label uses a text token checked here.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";

const css = readFileSync(fileURLToPath(new URL("../styles/tokens.css", import.meta.url)), "utf8");

/** @type {Record<string,string>} */
const tokens = Object.fromEntries(
  [...css.matchAll(/--([\w-]+):\s*(#[0-9a-fA-F]{6});/g)].map((m) => [m[1], m[2]]),
);

/** @param {number} c */
function channel(c) {
  const v = c / 255;
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
}
/** @param {string} hex */
function luminance(hex) {
  const h = hex.replace("#", "");
  const [r, g, b] = [0, 2, 4].map((i) => Number.parseInt(h.slice(i, i + 2), 16));
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}
/** @param {string} a @param {string} b */
function contrast(a, b) {
  const [x, y] = [luminance(a), luminance(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

const CANVAS = "#ffffff";
const SIDEBAR = "#f7f6f4";

const TEXT_TOKENS = [
  "text-primary",
  "text-secondary",
  "text-tertiary",
  "text-link",
  "status-neutral-text",
  "status-running-text",
  "status-review-text",
  "status-ok-text",
  "status-error-text",
  "status-unknown-text",
];

/** Status text sits on its own tinted pill, so check that pairing too. */
const PILL_PAIRS = [
  ["status-review-text", "#fdf6e3"],
  ["status-ok-text", "#eefaf1"],
  ["status-error-text", "#fdeeee"],
  ["status-running-text", "#eff4ff"],
];

describe("token contrast", () => {
  test("the stylesheet actually parsed", () => {
    expect(Object.keys(tokens).length).toBeGreaterThan(20);
    expect(tokens["surface-canvas"]).toBe(CANVAS);
    expect(tokens["surface-sidebar"]).toBe(SIDEBAR);
  });

  test.each(TEXT_TOKENS)("%s clears AA on the canvas surface", (name) => {
    expect(contrast(tokens[name], CANVAS)).toBeGreaterThanOrEqual(4.5);
  });

  test.each(TEXT_TOKENS)("%s clears AA on the sidebar surface", (name) => {
    expect(contrast(tokens[name], SIDEBAR)).toBeGreaterThanOrEqual(4.5);
  });

  test.each(PILL_PAIRS)("%s clears AA on its own pill tint", (name, tint) => {
    expect(contrast(tokens[name], tint)).toBeGreaterThanOrEqual(4.5);
  });

  test("the focus ring is clearly visible against both surfaces", () => {
    // A focus indicator needs 3:1 as a non-text UI component.
    expect(contrast(tokens["focus-ring"], CANVAS)).toBeGreaterThanOrEqual(3);
    expect(contrast(tokens["focus-ring"], SIDEBAR)).toBeGreaterThanOrEqual(3);
  });

  test("the primary action reads against its own background", () => {
    expect(
      contrast(tokens["action-primary-fg"], tokens["action-primary-bg"]),
    ).toBeGreaterThanOrEqual(4.5);
  });

  test("dot colours exist for every status that has a text token", () => {
    for (const name of ["neutral", "running", "review", "ok", "error", "unknown"]) {
      expect(tokens[`status-${name}-dot`]).toBeDefined();
      expect(tokens[`status-${name}-text`]).toBeDefined();
    }
  });
});
