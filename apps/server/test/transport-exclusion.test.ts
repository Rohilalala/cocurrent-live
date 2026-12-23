import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { isTransportExcludedPath } from "@cocurrent/contracts";
import { isExcludedPath } from "../../companion/proof/lib/capture.mjs";
import { growth } from "../../../packages/contracts/test/growth.js";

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

/**
 * CC-004 (review CR-01): credential locations, one policy in specs/sensitive-paths.json shared by
 * the companion and the server. Native-client credentials and histories, cloud and SSH
 * credentials, package-manager auth files and key material, in any letter case, at any depth,
 * through `./`, backslash and Windows spellings. A filename rule, not a scan for embedded secrets.
 */
const SENSITIVE = [
  ".npmrc",
  "packages/app/.npmrc",
  ".NPMRC",
  ".npmrc.",
  "./.npmrc",
  ".yarnrc",
  ".yarnrc.yml",
  ".pypirc",
  ".netrc",
  "_netrc",
  ".pgpass",
  ".git-credentials",
  ".docker/config.json",
  ".cargo/credentials.toml",
  ".gem/credentials",
  ".aws/credentials",
  ".aws/config",
  "deploy/.AWS/credentials",
  ".aws:x/credentials",
  ".azure/accessTokens.json",
  ".gcloud/creds.json",
  ".config/gcloud/application_default_credentials.json",
  "home/.Config/GCloud/credentials.db",
  ".kube/config",
  ".ssh/id_rsa",
  ".ssh/config",
  "src\\.ssh\\id_rsa",
  ".ssh /known_hosts",
  ".gnupg/private-keys-v1.d/a.key",
  "id_rsa",
  "keys/id_ed25519",
  "ID_ECDSA",
  ".codex/auth.json",
  ".CODEX/Auth.json",
  ".codex/history.jsonl",
  ".codex/sessions/2026/10/06/rollout.jsonl",
  ".claude/.credentials.json",
  ".claude/projects/x/session.jsonl",
  ".claude/history.jsonl",
  ".claude/settings.local.json",
  ".claude.json",
  "certs/server.pem",
  "tls/server.KEY",
  "a.p12",
  "b.pfx",
  "c.ppk",
  "store.jks",
  "android/release.keystore",
];
const SENSITIVE_NEAR = [
  ".env.example",
  ".npmrc.example",
  "src/npmrc.ts",
  "docs/ssh.md",
  "src/aws/client.ts",
  "src/.awsome/x.ts",
  "config/aws.json",
  ".claude/settings.json",
  ".claude/agents/reviewer.md",
  ".claude-plugin/plugin.json",
  ".codex/config.toml",
  "CLAUDE.md",
  "AGENTS.md",
  "id_rsa.pub",
  "src/identity.ts",
  "src/id_utils.ts",
  "src/keys.ts",
  "src/monkey.ts",
  "docs/pem-format.md",
  "src/credentials.ts",
];

const read = (rel: string) => readFileSync(new URL(`../../../${rel}`, import.meta.url), "utf8");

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
      ...SENSITIVE,
      ...SENSITIVE_NEAR,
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

  test("refuses credential locations, keeps .env.example and ordinary source (CC-004)", () => {
    for (const path of SENSITIVE) {
      expect([path, isTransportExcludedPath(path)]).toEqual([path, true]);
    }
    for (const path of SENSITIVE_NEAR) {
      expect([path, isTransportExcludedPath(path)]).toEqual([path, false]);
    }
  });

  test("takes time in proportion to the path, runs of dots and spaces included, in both copies", () => {
    for (const rule of [isTransportExcludedPath, isExcludedPath]) {
      for (const fill of [" ", ".", ". "]) {
        const path = (n: number) => `src/${fill.repeat(n / fill.length)}x`;
        expect([rule.name, fill, growth(path, rule, 4096) < 8]).toEqual([rule.name, fill, true]);
      }
    }
  });

  test("docs/SECURITY.md names every entry of specs/sensitive-paths.json (CC-004)", () => {
    const policy = JSON.parse(read("specs/sensitive-paths.json")) as Record<string, string[]>;
    const doc = read("docs/SECURITY.md");
    for (const entry of [...(policy["paths"] ?? []), ...(policy["extensions"] ?? [])]) {
      expect([entry, doc.includes(`\`${entry}\``)]).toEqual([entry, true]);
    }
  });
});
