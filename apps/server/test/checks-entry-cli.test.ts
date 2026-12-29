import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import * as runner from "../../runner/src/demo-runner.ts";
import { main } from "../src/checks-entry-cli.js";
import { loadChecks } from "../src/checks-service.js";

const PROJECT = "11111111-1111-4111-8111-111111111111";
const IMAGE = `shop-check@sha256:${"a".repeat(64)}`;

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach((r) => rmSync(r, { recursive: true, force: true })));

/** The folders an operator has, and the command's arguments for them. */
function operator() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cc-entry-")));
  roots.push(root);
  const trusted = join(root, "trusted");
  const repository = join(root, "repo.git");
  mkdirSync(join(trusted, "protected/test"), { recursive: true });
  mkdirSync(repository);
  writeFileSync(join(trusted, "run-check.mjs"), "//\n");
  writeFileSync(
    join(trusted, "check.json"),
    JSON.stringify({
      candidate: ["src"],
      commands: [{ name: "test", run: ["node", "--test"], exitCodeIsEnough: true }],
    }),
  );
  writeFileSync(join(trusted, "protected/test/a.test.mjs"), "//\n");
  const args = [
    ["--project", PROJECT],
    ["--repository", repository],
    ["--work", join(root, "work")],
    ["--trusted", trusted],
    ["--image", IMAGE],
    ["--accept", "ac.cart"],
  ].flat();
  return { root, trusted, args };
}

async function printed(args: string[]) {
  let out = "";
  let err = "";
  const { write } = process.stdout;
  const errWrite = process.stderr.write;
  process.stdout.write = ((chunk: string) => ((out += chunk), true)) as never;
  process.stderr.write = ((chunk: string) => ((err += chunk), true)) as never;
  try {
    return { code: await main(args), out, err };
  } finally {
    process.stdout.write = write;
    process.stderr.write = errWrite;
  }
}

describe("the command that writes a checks.json entry", () => {
  test("what it prints is an entry the service takes as it is", async () => {
    const op = operator();
    const { code, out, err } = await printed(op.args);
    expect([code, err]).toEqual([0, ""]);
    const file = join(op.root, "checks.json");
    writeFileSync(file, `[${out}]`);
    const [entry] = loadChecks(file, runner);
    expect(entry?.trustedInventory.map((f) => f.path)).toEqual([
      "check.json",
      "protected/test/a.test.mjs",
      "run-check.mjs",
    ]);
    expect(entry?.profile.fixtureDigest).toBe(runner.demoFixtureDigest(entry!.trustedInventory));
    expect(entry?.imageRef).toBe(IMAGE);
  });

  test("what the service would refuse is said, and nothing is printed", async () => {
    const op = operator();
    const refused = async (args: string[], words: RegExp) => {
      const answer = await printed(args);
      expect([answer.code, answer.out]).toEqual([2, ""]);
      expect(answer.err).toMatch(words);
    };
    await refused(op.args.slice(2), /usage: .*--project/);
    await refused([...op.args, "--image", "shop-check:latest"], /pinned by digest/);
    await refused([...op.args, "--harness", "other.mjs"], /is not one of the trusted files/);
    symlinkSync("/etc/hosts", join(op.trusted, "hosts"));
    await refused(op.args, /hosts is not an ordinary file/);
  });
});
