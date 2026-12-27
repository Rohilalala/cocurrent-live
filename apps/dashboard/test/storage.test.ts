import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { StorageUsed } from "../src/pages/CompanySettings.js";

const GB = 1024 ** 3;
const render = (usedBytes: number) =>
  renderToStaticMarkup(createElement(StorageUsed, { usedBytes, limitBytes: 5 * GB }));

describe("company settings say how much storage is used (CC-027)", () => {
  test("used of the limit, and no warning with room to spare", () => {
    const html = render(1.2 * GB);
    expect(html).toContain("Storage: 1.2 GB of 5 GB used");
    expect(html).not.toContain("error-text");
  });

  test("a warning near the limit and another at it", () => {
    expect(render(4 * GB)).toContain("Storage is getting full");
    expect(render(5 * GB - 4096)).toContain("Storage is full or almost full");
  });
});
