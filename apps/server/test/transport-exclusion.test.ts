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
/**
 * Names Windows resolves to an excluded one: it drops trailing dots and spaces from every path
 * component, and `name:stream` opens a stream of `name` (NTFS), so `.git.` or `.git::$INDEX_ALLOCATION`
 * is the `.git` directory on a Windows receiver.
 */
const WINDOWS_SPELLINGS = [
  ".git./config",
  "src/.git /HEAD",
  "a/.GIT. ./b",
  ".git::$INDEX_ALLOCATION/config",
  ".env.",
  "src/.env.local ",
  "node_modules./x.js",
];
const WINDOWS_NEAR = ["notes.", "src/.gitx/a", "a:b.ts", "src/dist.md"];
/**
 * Decided 2026-09-24 (review-32 policy questions): the `.env` rule follows SECURITY.md's `.env*`
 * (every name that starts `.env`, `.envrc` included) except `.env.example`, and a file named HEAD
 * in any letter case is never carried, because Git treats a directory holding HEAD as a repository.
 */
const DECIDED_EXCLUDED = [
  ".envrc",
  "src/.envrc",
  ".env-local",
  "src/.ENVRC",
  "HEAD",
  "a/b/head",
  "refs/Head.",
  "logs/HEAD ",
  ".env.example.",
  ".env.example:prod",
  "src/.env.example ",
  ".ENV.EXAMPLE.",
];
const DECIDED_NEAR = [
  ".env.example",
  "src/.env.example",
  "HEADER.md",
  "src/head.ts",
  "ahead",
  "env.ts",
  ".ENV.Example",
];

describe("isTransportExcludedPath", () => {
  test("agrees with the companion's capture exclusion on every sample, letter case included", () => {
    for (const path of [
      ...SAMPLES,
      ...CASE_VARIANTS,
      ...NEAR_NAMES,
      ...WINDOWS_SPELLINGS,
      ...WINDOWS_NEAR,
      ...DECIDED_EXCLUDED,
      ...DECIDED_NEAR,
    ]) {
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

  test("refuses the names Windows resolves to .git, the .env family or a dependency directory", () => {
    for (const path of WINDOWS_SPELLINGS) {
      expect([path, isTransportExcludedPath(path)]).toEqual([path, true]);
    }
    for (const path of WINDOWS_NEAR) {
      expect([path, isTransportExcludedPath(path)]).toEqual([path, false]);
    }
  });

  test("refuses every .env* name except .env.example, and any file named HEAD (decided 2026-09-24)", () => {
    for (const path of DECIDED_EXCLUDED) {
      expect([path, isTransportExcludedPath(path)]).toEqual([path, true]);
    }
    for (const path of DECIDED_NEAR) {
      expect([path, isTransportExcludedPath(path)]).toEqual([path, false]);
    }
  });
});
