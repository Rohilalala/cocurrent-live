/**
 * One comparison, on a thread of the compare process. The originals of the changed files are
 * written to the request's folder with a configuration of our own (the repository's is never read)
 * and analysed; compare-service.ts owns the folder and removes it. `analyzePair` only: it starts `git merge-file` and nothing else, unlike
 * the checker pass (pyright, go), which is for the local command only.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { parentPort } from "node:worker_threads";
import { analyzePair, loadLanguages, mergeText, Workspace, type Overlay } from "@cocurrent/conflicts";
import { MAX_FINDINGS, MAX_NAME, type CompareInput, type CompareResult, type Side } from "./collab/compare-client.js";

const TSCONFIG = JSON.stringify({
  // nodenext: the one setting under which `module.exports` in a .js file has export names.
  compilerOptions: { target: "es2022", module: "nodenext", moduleResolution: "nodenext", allowJs: true, jsx: "preserve", noEmit: true },
  include: ["**/*.ts", "**/*.tsx", "**/*.mts", "**/*.cts", "**/*.js", "**/*.jsx", "**/*.mjs", "**/*.cjs"],
});

/** A repository path that stays inside the folder it is written to. */
const inside = (path: string): boolean =>
  !path.startsWith("/") && !/[\0\\]/.test(path) && path.split("/").every((p) => p !== "" && p !== "." && p !== "..");

const overlay = (session: Side, files: CompareInput["a"]): Overlay => ({ session, snapshot: session, files: new Map(Object.entries(files)) });

function compare({ originals, a: sentA, b: sentB, rebase = [] }: CompareInput, folder: string): CompareResult {
  const [a, b] = [{ ...sentA }, { ...sentB }];
  const paths = [...[originals, a, b].flatMap(Object.keys), ...rebase.map((r) => r.path)];
  if (!paths.every(inside)) throw new Error("a path leaves the folder");
  // An older change is moved onto the newer version. Where it does not fit, it clashes with work
  // that has already landed, not with the teammate.
  const leftOut: string[] = [];
  for (const { path, side, from } of rebase) {
    const files = side === "a" ? a : b;
    const saved = files[path];
    const onto = originals[path];
    const moved = saved == null || onto === undefined ? undefined : mergeText(from, saved, onto).merged;
    if (moved !== undefined) files[path] = moved;
    else {
      delete a[path];
      delete b[path];
      leftOut.push(path);
    }
  }
  const dir = join(folder, "repo");
  mkdirSync(dir);
  for (const [path, text] of Object.entries(originals)) {
    // Project files are ours: a repository's own must not steer what is read.
    if (/^(tsconfig.*\.json|package\.json)$/.test(basename(path))) continue;
    mkdirSync(join(dir, dirname(path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  writeFileSync(join(dir, "tsconfig.json"), TSCONFIG);
  const result = analyzePair(new Workspace(dir), overlay("a", a), overlay("b", b), { types: false });
  // Cut by what matters: a changed function counts only beside overlapping lines of its file.
  const clashing = new Set(result.findings.filter((f) => f.kind === "text_conflict").map((f) => f.cause.file));
  const wanted = [
    ...result.findings.filter((f) => f.kind !== "same_symbol_edit"),
    ...result.findings.filter((f) => f.kind === "same_symbol_edit" && clashing.has(f.cause.file)),
  ];
  return {
    findings: wanted.slice(0, MAX_FINDINGS).map((f) => {
      const symbol = f.cause.symbol?.slice(0, MAX_NAME);
      const renamedTo = f.cause.renamedTo?.slice(0, MAX_NAME);
      return {
        kind: f.kind as CompareResult["findings"][number]["kind"],
        causeSide: f.cause.session as Side,
        causeFile: f.cause.file,
        effectFile: f.effect.file,
        ...(symbol === undefined ? {} : { symbol }),
        gone: f.cause.gone === true || f.cause.change === "deleted the file",
        ...(renamedTo === undefined ? {} : { renamedTo }),
      };
    }),
    unparsed: result.unparsed.slice(0, MAX_FINDINGS).map((u) => ({ side: u.session as Side, file: u.file })),
    leftOut: leftOut.slice(0, MAX_FINDINGS),
    truncated: wanted.length > MAX_FINDINGS || result.unparsed.length > MAX_FINDINGS || leftOut.length > MAX_FINDINGS,
  };
}

await loadLanguages();
parentPort!.on("message", ({ id, input, dir }: { id: number; input: CompareInput; dir: string }) => {
  try {
    // What the analysis and `git merge-file` write lands in the request's folder too.
    process.env["TMPDIR"] = dir;
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- worker_threads, not window.postMessage
    parentPort!.postMessage({ id, result: compare(input, dir) });
  } catch (error) {
    // The kind only: a message can quote the code.
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- worker_threads, not window.postMessage
    parentPort!.postMessage({ id, error: (error as Error).name });
  }
});
