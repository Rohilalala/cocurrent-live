import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import { adapterFor } from "./languages.js";
import { declarations, mergeText, sameSymbolEdits } from "./overlap.js";
import { diagnosticKey, parses, SOURCE, type Files, type Workspace } from "./project.js";

export interface Overlay {
  readonly session: string;
  /** Identity of the captured snapshot (for example a content hash); carried into every finding. */
  readonly snapshot: string;
  readonly files: Files;
}

export type Kind = "text_conflict" | "same_symbol_edit" | "api_break" | "combined_type_error";

export interface Finding {
  /** Identity of the problem, independent of snapshots: the same break keeps its id across saves. */
  readonly id: string;
  readonly layer: "L0" | "L1" | "L2";
  readonly kind: Kind;
  readonly severity: "break" | "warning";
  readonly sessions: readonly { readonly session: string; readonly snapshot: string }[];
  readonly cause: {
    readonly session: string;
    readonly file: string;
    readonly symbol?: string;
    readonly change: string;
    /** The exported name is no longer there: removed, or renamed to `renamedTo`. */
    readonly gone?: boolean;
    readonly renamedTo?: string;
  };
  readonly effect: {
    readonly session: string;
    readonly file: string;
    readonly line?: number;
    readonly code?: number | string;
    readonly message: string;
  };
}

export interface PairResult {
  readonly findings: Finding[];
  readonly coverage: "full" | "partial";
  /** Changed files that do not parse (caught mid-save): nothing is concluded from their names. */
  readonly unparsed: { readonly session: string; readonly file: string }[];
  readonly ms: { readonly l0: number; readonly l1: number; readonly l2: number };
}

const TS_SOURCE = /\.(?:[cm]?tsx?)$/;
const EMPTY: Files = new Map();

export function finding(f: Omit<Finding, "id">): Finding {
  const identity = [f.kind, f.cause.session, f.cause.file, f.cause.symbol ?? "", f.effect.session, f.effect.file, f.effect.code ?? "", f.effect.message];
  return { id: `cf_${createHash("sha256").update(JSON.stringify(identity)).digest("hex").slice(0, 16)}`, ...f };
}

/**
 * Removed, renamed and changed exports between two surfaces (name → signature). Renamed only when
 * exactly one new name has the same body (`sameBody`, by default the same signature).
 */
function exportChanges(
  before: Map<string, string>,
  after: Map<string, string>,
  sameBody: (was: string, is: string) => boolean = (was, is) => before.get(was) === after.get(is),
): { name: string; change: string; gone?: boolean; renamedTo?: string }[] {
  const out: { name: string; change: string; gone?: boolean; renamedTo?: string }[] = [];
  for (const [name, sig] of before) {
    const now = after.get(name);
    if (now === sig) continue;
    const same = now === undefined ? [...after.keys()].filter((n) => !before.has(n) && sameBody(name, n)) : [];
    const renamedTo = same.length === 1 ? same[0] : undefined;
    if (now !== undefined) out.push({ name, change: `changed ${name}: ${sig} → ${now}` });
    else if (renamedTo) out.push({ name, change: `renamed ${name} to ${renamedTo}`, gone: true, renamedTo });
    else out.push({ name, change: `removed export ${name}`, gone: true });
  }
  return out;
}

const changed = (o: Overlay) => new Set(o.files.keys());
const liveSources = (o: Overlay) => [...o.files].filter(([r, t]) => t !== null && SOURCE.test(r)).map(([r]) => r);

/** Only a plain identifier can be told apart from the text around it (`$` alone needs escaping). */
const plain = (name: string): boolean => /^[\p{ID_Start}$_][\p{ID_Continue}$]*$/u.test(name);
const unnamed = (text: string | undefined, name: string): string | undefined =>
  text?.replace(new RegExp(`(?<![\\w$])${name.replace(/\$/g, "\\$&")}(?![\\w$])`, "g"), "_");

/** Whether two declarations differ in nothing but the name they declare (and call themselves by). */
export function sameDeclaration(rel: string, before: string, after: string): (was: string, is: string) => boolean {
  const old = declarations(rel, before);
  const now = declarations(rel, after);
  return (was, is) => plain(was) && plain(is) && old.has(was) && unnamed(old.get(was), was) === unnamed(now.get(is), is);
}

/**
 * Deterministic conflict analysis of two sessions' in-progress work against one baseline.
 * L0 text and same-symbol overlap; L1 exported API changes the other session imports;
 * L2 type errors that exist only when both sessions' work is combined (`types: false` skips it).
 */
export function analyzePair(ws: Workspace, a: Overlay, b: Overlay, opts: { affectedCap?: number; types?: boolean } = {}): PairResult {
  const cap = opts.affectedCap ?? 2000;
  const sessions = [
    { session: a.session, snapshot: a.snapshot },
    { session: b.session, snapshot: b.snapshot },
  ];
  const out: Finding[] = [];
  const t0 = performance.now();

  // L0: shared files.
  const combined = new Map<string, string | null>([...a.files, ...b.files]);
  const conflicted = new Set<string>();
  for (const rel of [...a.files.keys()].filter((r) => b.files.has(r)).toSorted()) {
    const ta = a.files.get(rel)!;
    const tb = b.files.get(rel)!;
    if (ta === tb) continue;
    const base = ws.readBase(rel);
    if (ta === null || tb === null) {
      const [deleter, editor] = ta === null ? [a, b] : [b, a];
      conflicted.add(rel);
      out.push(finding({ layer: "L0", kind: "text_conflict", severity: "break", sessions,
        cause: { session: deleter.session, file: rel, change: "deleted the file" },
        effect: { session: editor.session, file: rel, message: `${editor.session} edited a file ${deleter.session} deleted` } }));
      continue;
    }
    const merged = mergeText(base ?? "", ta, tb);
    if (merged.merged === undefined) {
      conflicted.add(rel);
      combined.set(rel, ta);
      out.push(finding({ layer: "L0", kind: "text_conflict", severity: "break", sessions,
        cause: { session: a.session, file: rel, change: "edited overlapping lines" },
        effect: { session: b.session, file: rel, message: `${merged.conflicts} conflicting region(s) between ${a.session} and ${b.session}` } }));
    } else combined.set(rel, merged.merged);
    const adapter = TS_SOURCE.test(rel) ? undefined : adapterFor(rel);
    if (TS_SOURCE.test(rel) || adapter) {
      for (const symbol of sameSymbolEdits(rel, base, ta, tb, adapter?.symbols)) {
        out.push(finding({ layer: "L0", kind: "same_symbol_edit", severity: "warning", sessions,
          cause: { session: a.session, file: rel, symbol, change: "edited" },
          effect: { session: b.session, file: rel, message: `both ${a.session} and ${b.session} changed ${symbol}` } }));
      }
    }
  }
  const t1 = performance.now();

  const unparsed = [a, b].flatMap((o) =>
    [...o.files].flatMap(([file, text]) => (text !== null && !(adapterFor(file)?.parses(text) ?? parses(file, text)) ? [{ session: o.session, file }] : [])),
  );
  const broken = (o: Overlay, file: string) => unparsed.some((u) => u.session === o.session && u.file === file);

  // L1: exported API changes in one session that the other session's changed files import.
  for (const [x, y] of [[a, b], [b, a]] as const) {
    const yChanged = new Set(liveSources(y));
    if (yChanged.size === 0) continue;
    for (const rel of [...x.files.keys()].filter((r) => SOURCE.test(r) && ws.readBase(r) !== null && !broken(x, r))) {
      const users = ws.importers(y.files, new Set([rel])).filter((r) => yChanged.has(r));
      if (users.length === 0) continue;
      const before = ws.exportSurface("base", EMPTY, rel);
      const after = x.files.get(rel) === null ? new Map<string, string>() : ws.exportSurface(`s:${x.session}`, x.files, rel);
      // Names passed on from somewhere that cannot be read may still be there.
      const hidden = ws.hidesNames(x.files, rel);
      const theirs = !y.files.has(rel) ? undefined : y.files.get(rel) === null ? new Map<string, string>() : ws.exportSurface(`s:${y.session}`, y.files, rel);
      const same = sameDeclaration(rel, ws.readBase(rel)!, x.files.get(rel) ?? "");
      for (const { name, ...change } of exportChanges(before, after, same)) {
        // Gone from their own copy too: not something one does to the other.
        if ((change.gone && hidden) || theirs?.has(name) === false || broken(y, rel)) continue;
        for (const user of users) {
          if (broken(y, user) || !ws.usesExport(y.files, user, rel, name)) continue;
          out.push(finding({ layer: "L1", kind: "api_break", severity: "warning", sessions,
            cause: { session: x.session, file: rel, symbol: name, ...change },
            effect: { session: y.session, file: user, message: `${user} uses ${name}` } }));
        }
      }
    }
  }
  // L1, tree-sitter languages: exported signatures changed in one session that a file the other
  // session changed imports (same language, direct import).
  for (const [x, y] of [[a, b], [b, a]] as const) {
    const view = { read: (r: string) => ws.read(y.files, r) };
    for (const [rel, after] of x.files) {
      const adapter = adapterFor(rel);
      const before = adapter && !broken(x, rel) ? ws.readBase(rel) : null;
      if (!adapter || before === null) continue;
      let changes = exportChanges(adapter.exports(rel, before), after === null ? new Map() : adapter.exports(rel, after));
      const own = y.files.get(rel);
      const theirs = own === undefined ? undefined : own === null ? new Map<string, string>() : adapter.exports(rel, own);
      changes = broken(y, rel) ? [] : changes.filter((c) => theirs?.has(c.name) !== false);
      if (changes.length === 0) continue;
      for (const [user, text] of y.files) {
        if (text === null || adapterFor(user) !== adapter || broken(y, user)) continue;
        for (const { name, ...change } of changes) {
          if (!adapter.uses(user, text, rel, name, view)) continue;
          out.push(finding({ layer: "L1", kind: "api_break", severity: "warning", sessions,
            cause: { session: x.session, file: rel, symbol: name, ...change },
            effect: { session: y.session, file: user, message: `${user} uses ${name}` } }));
        }
      }
    }
  }
  const t2 = performance.now();

  // L2: type errors present only in the combined view.
  const aSet = changed(a);
  const bSet = changed(b);
  let coverage: PairResult["coverage"] = "full";
  // A combined-only error can appear only in a file whose dependencies include both sessions' changes:
  // anywhere else the combined view is identical to one session's view, so subtraction removes it.
  // ponytail: global declarations (ambient types, module augmentation) reach files without an
  // import edge and are not followed; add a global-declaration index if that misses real breaks.
  const reach = (seed: Set<string>) => {
    const deps = ws.importers(combined, seed, cap + 1);
    if (deps.length > cap) coverage = "partial";
    return new Set([...seed, ...deps.slice(0, cap)]);
  };
  const reachB = opts.types === false ? new Set<string>() : reach(bSet);
  const affected = (opts.types === false ? [] : [...reach(aSet)])
    .filter((r) => reachB.has(r) && TS_SOURCE.test(r) && combined.get(r) !== null && !conflicted.has(r))
    .toSorted();
  if (opts.types !== false && affected.length > 0) {
    const alone = new Set([
      ...ws.diagnostics(`s:${a.session}`, a.files, affected).map(diagnosticKey),
      ...ws.diagnostics(`s:${b.session}`, b.files, affected).map(diagnosticKey),
    ]);
    const pairKey = `p:${[a.session, b.session].toSorted().join("|")}`;
    for (const d of ws.diagnostics(pairKey, combined, affected)) {
      if (alone.has(diagnosticKey(d))) continue;
      const inA = aSet.has(d.file);
      const inB = bSet.has(d.file);
      // The session whose change the broken file depends on (through any number of imports) is the cause.
      const fromA = ws.dependsOn(combined, d.file, (r) => aSet.has(r));
      const fromB = ws.dependsOn(combined, d.file, (r) => bSet.has(r));
      const [cause, causeFile, effect] =
        inB && !inA ? [a, fromA, b] : inA && !inB ? [b, fromB, a] : fromA ? [a, fromA, b] : [b, fromB, a];
      out.push(finding({ layer: "L2", kind: "combined_type_error", severity: "break", sessions,
        cause: { session: cause.session, file: causeFile ?? d.file, change: "changed code this file depends on" },
        effect: { session: effect.session, file: d.file, line: d.line, code: d.code, message: `TS${d.code}: ${d.message}` } }));
    }
  }
  const t3 = performance.now();

  return { findings: sortFindings(out), coverage, unparsed, ms: { l0: t1 - t0, l1: t2 - t1, l2: t3 - t2 } };
}

/** Deduplicated by id, ordered by layer, file, line, id. */
export function sortFindings(findings: readonly Finding[]): Finding[] {
  const order = { L0: 0, L1: 1, L2: 2 } as const;
  return [...new Map(findings.map((f) => [f.id, f])).values()].toSorted((x, y) => order[x.layer] - order[y.layer] || x.effect.file.localeCompare(y.effect.file) || (x.effect.line ?? 0) - (y.effect.line ?? 0) || x.id.localeCompare(y.id));
}
