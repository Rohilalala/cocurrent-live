import { describe, expect, test } from "vitest";
import { isTransportExcludedPath } from "@cocurrent/contracts";
import { isExcludedPath } from "../../companion/proof/lib/capture.mjs";

/**
 * Review 32: the paths source transport never carries (docs/PRODUCT-RULES.md R12,
 * docs/SECURITY.md "Source admission") are one rule, re-checked wherever a path crosses a trust
 * boundary. The server's copy must agree with the companion's own capture exclusion on every path,
 * letter case included, so a genuine companion never sends a path the server then refuses on every
 * later save. `.git` and the `.env` family match in any case, because a case-insensitive file
 * system (macOS) treats `.GIT` and `.ENV` as the same names.
 */

const SAMPLES = [
  ".git/HEAD",
  "src/.git/config",
  "a/b/.git/c",
  ".env",
  "src/.env",
  ".env.local",
  "src/.env.production",
  ".env.example",
  "node_modules/pkg/index.js",
  "src/node_modules/x",
  ".cocurrent-local/state.json",
  "dist/a.js",
  "coverage/lcov.info",
  ".gitignore",
  ".github/workflows/ci.yml",
  "src/git.ts",
  "a.git.md",
  ".git.bak/x",
  "src/.envrc",
  "README.md",
  "src/producer.ts",
];

const CASE_VARIANTS = [".GIT/HEAD", "src/.Git/config", "a/.gIT/b", ".ENV", "src/.Env.Local"];
const NEAR_NAMES = [".ENV.EXAMPLE", ".Gitignore", "src/GIT.ts", "Dist.md", "src/Dist/a.ts"];

describe("isTransportExcludedPath", () => {
  test("agrees with the companion's capture exclusion on every sample, letter case included", () => {
    for (const path of [...SAMPLES, ...CASE_VARIANTS, ...NEAR_NAMES]) {
      expect([path, isTransportExcludedPath(path)]).toEqual([path, isExcludedPath(path)]);
    }
  });

  test("refuses .git and the .env family in any letter case", () => {
    for (const path of CASE_VARIANTS) {
      expect([path, isTransportExcludedPath(path)]).toEqual([path, true]);
    }
    for (const path of NEAR_NAMES) {
      expect([path, isTransportExcludedPath(path)]).toEqual([path, false]);
    }
  });
});
