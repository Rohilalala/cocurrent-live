import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { CheckWhy } from "../src/pages/Room.js";
import type { CheckReport } from "../src/types.js";

const report = (over: Partial<CheckReport> = {}): CheckReport => ({
  reason: "the check ended with exit code 1",
  files: [],
  moreFiles: 0,
  output: null,
  outputExpired: false,
  ...over,
});
const shown = (over: Partial<CheckReport> = {}) =>
  renderToStaticMarkup(createElement(CheckWhy, { report: report(over) }));

describe("why the last finished check did not pass, on the room page", () => {
  test("the output is behind a closed disclosure, as text, in a box the keyboard reaches", () => {
    const html = shown({ output: "not ok <img src=x>\nfail 1" });
    expect(html).toContain("Why it didn&#x27;t pass: the check ended with exit code 1.");
    expect(html).toContain("<details><summary>Output of the check</summary>");
    expect(html).toContain("Printed by the project&#x27;s code");
    expect(html).toMatch(/<pre class="check-output"[^>]*tabindex="0"[^>]*role="region"/i);
    expect(html).toContain("not ok &lt;img src=x&gt;\nfail 1</pre>");
    expect(html).not.toContain("expired");
  });

  test("the files that clash with whose they are, and how many more", () => {
    const html = shown({
      files: [
        { path: "app/cart.ts", who: ["Maya", "Ben"] },
        { path: "moved.ts", who: [] },
      ],
      moreFiles: 2,
    });
    expect(html).toContain("app/cart.ts</bdi>, saved by Maya and Ben</li>");
    expect(html).toContain("moved.ts</bdi></li>");
    expect(html).toContain("and 2 more files");
    expect(html).not.toContain("<details");
  });

  test("an expired output is said to be", () => {
    expect(shown({ outputExpired: true })).toContain("The output of this check has expired.");
    expect(shown({ outputExpired: true })).not.toContain("<details");
  });
});
