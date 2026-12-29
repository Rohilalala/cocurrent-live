import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import ts from "typescript";

/** Repository-relative POSIX path → file text; `null` means the session deleted the file. */
export type Files = ReadonlyMap<string, string | null>;

export interface Diagnostic {
  readonly file: string;
  readonly line: number;
  readonly code: number | string;
  readonly message: string;
  /** Text of the reported line, trimmed; matches a diagnostic across views whose line numbers differ. */
  readonly lineText: string;
}

export const diagnosticKey = (d: Diagnostic): string => `${d.file}\0${d.code}\0${d.message}\0${d.lineText}`;

export const SOURCE = /\.(?:[cm]?tsx?|[cm]?jsx?)$/;
/** The specifier of a `require("…")` call. */
const requireOf = (n: ts.Node | undefined): ts.Node | undefined =>
  n && ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "require" ? n.arguments[0] : undefined;

/** Whether a TypeScript or JavaScript file parses; anything else is taken as fine. */
export function parses(rel: string, text: string): boolean {
  if (!SOURCE.test(rel)) return true;
  // parseDiagnostics is not in the public type, but is what the compiler itself reports from.
  const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest) as ts.SourceFile & { parseDiagnostics?: unknown[] };
  return (sf.parseDiagnostics?.length ?? 0) === 0;
}

const toPosix = (p: string) => p.split(sep).join("/");
const EMPTY: Files = new Map();

/** One TypeScript project (a tsconfig) inside the repository. */
interface Unit {
  readonly dir: string;
  readonly sourceRoot: string;
  readonly outDir: string | undefined;
  readonly options: ts.CompilerOptions;
  readonly fileNames: readonly string[];
  readonly members: ReadonlySet<string>;
}

interface View {
  files: Files;
  readonly service: ts.LanguageService;
}

function parseConfig(path: string): ts.ParsedCommandLine {
  const parsed = ts.getParsedCommandLineOfConfigFile(path, {}, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: (d) => {
      throw new Error(ts.flattenDiagnosticMessageText(d.messageText, "\n"));
    },
  });
  if (!parsed) throw new Error(`cannot read ${path}`);
  return parsed;
}

/**
 * A baseline checkout on disk plus in-memory session views over it. A repository is a set of
 * TypeScript project units (tsconfig references, or every tsconfig.json when the root has none);
 * each view keeps one long-lived LanguageService per unit, and a new overlay only invalidates the
 * files whose text changed. Imports of the repository's own workspace packages resolve to their
 * source in the view, not to built output, so a change in one package reaches its consumers.
 */
export class Workspace {
  readonly root: string;
  private readonly units: Unit[] = [];
  private readonly packages = new Map<string, { dir: string; unit: Unit }>();
  private readonly registry = ts.createDocumentRegistry();
  // ponytail: views live until the process exits; 5 sessions on this repository (10 pairs) hold
  // ~780 MB RSS. Evict pair views of departed sessions (or least recently used) if rooms grow.
  private readonly views = new Map<string, View>();
  private baseImports: Map<string, Set<string>> | undefined;
  private baseReverseIndex: Map<string, Set<string>> | undefined;

  constructor(root: string, tsconfig = "tsconfig.json") {
    // Absolute real path: module resolution yields real absolute paths, and a second spelling
    // of the same file would load it twice (rootDir and file-list errors in every view).
    this.root = realpathSync(resolve(root));
    const start = join(this.root, tsconfig);
    const configs = existsSync(start)
      ? [start]
      : ts.sys.readDirectory(this.root, [".json"], ["**/node_modules", "**/dist"], ["**/tsconfig.json"]);
    const seen = new Set<string>();
    while (configs.length > 0) {
      const path = configs.shift()!;
      if (seen.has(path)) continue;
      seen.add(path);
      const parsed = parseConfig(path);
      for (const ref of parsed.projectReferences ?? []) configs.push(ts.resolveProjectReferencePath(ref));
      if (parsed.fileNames.length > 0) this.addUnit(dirname(path), parsed);
    }
    // No units is fine: a repository without TypeScript still gets text and tree-sitter analysis.
  }

  private addUnit(dir: string, parsed: ts.ParsedCommandLine) {
    // Analysis never emits, and sources of other units are deliberately part of each program.
    const { rootDir, outDir, composite: _c, incremental: _i, tsBuildInfoFile: _t, ...rest } = parsed.options;
    const options: ts.CompilerOptions = { ...rest, noEmit: true, declaration: false, declarationMap: false };
    const unit: Unit = {
      dir,
      sourceRoot: rootDir ?? dir,
      outDir,
      options,
      fileNames: parsed.fileNames,
      members: new Set(parsed.fileNames),
    };
    this.units.push(unit);
    for (let d = dir; d.startsWith(this.root); d = dirname(d)) {
      const pkg = join(d, "package.json");
      if (!existsSync(pkg)) continue;
      const name = (JSON.parse(ts.sys.readFile(pkg) ?? "{}") as { name?: string }).name;
      if (name && !this.packages.has(name)) this.packages.set(name, { dir: d, unit });
      break;
    }
  }

  rel(abs: string): string {
    return toPosix(relative(this.root, abs));
  }

  private abs(rel: string): string {
    return join(this.root, rel);
  }

  readBase(rel: string): string | null {
    return ts.sys.readFile(this.abs(rel)) ?? null;
  }

  /** Text of a file as a view sees it, or null when absent. */
  read(files: Files, rel: string): string | null {
    return files.has(rel) ? files.get(rel)! : this.readBase(rel);
  }

  private unitOf(abs: string): Unit | undefined {
    const member = this.units.find((u) => u.members.has(abs));
    if (member) return member;
    let best: Unit | undefined;
    for (const u of this.units) {
      if (abs.startsWith(u.sourceRoot + sep) && (!best || u.sourceRoot.length > best.sourceRoot.length)) best = u;
    }
    return best;
  }

  private moduleHost(files: Files): ts.ModuleResolutionHost {
    const overlay = (abs: string) => {
      const r = this.rel(abs);
      return files.has(r) ? { hit: true as const, text: files.get(r)! } : { hit: false as const };
    };
    return {
      fileExists: (f) => {
        const o = overlay(f);
        return o.hit ? o.text !== null : ts.sys.fileExists(f);
      },
      readFile: (f) => {
        const o = overlay(f);
        return o.hit ? (o.text ?? undefined) : ts.sys.readFile(f);
      },
      directoryExists: (d) => {
        if (ts.sys.directoryExists(d)) return true;
        const prefix = `${this.rel(d)}/`;
        for (const [r, text] of files) if (text !== null && r.startsWith(prefix)) return true;
        return false;
      },
      getDirectories: (d) => ts.sys.getDirectories(d),
      realpath: (p) => (ts.sys.realpath ? ts.sys.realpath(p) : p),
    };
  }

  /** Source file in the view for a built file of a unit (`dist/x.d.ts` → `src/x.ts`). */
  private toSource(built: string, unit: Unit, host: ts.ModuleResolutionHost): string | undefined {
    if (!unit.outDir || !built.startsWith(unit.outDir + sep)) return undefined;
    const stem = join(unit.sourceRoot, relative(unit.outDir, built).replace(/\.d\.[cm]?ts$|\.[cm]?js$/, ""));
    return [`${stem}.ts`, `${stem}.tsx`, join(stem, "index.ts")].find((c) => host.fileExists(c));
  }

  /** Resolve an import, sending the repository's own packages and built outputs to their source. */
  private resolve(name: string, containing: string, options: ts.CompilerOptions, host: ts.ModuleResolutionHost, mode?: ts.ResolutionMode): string | undefined {
    const pkgName = [...this.packages.keys()].find((n) => name === n || name.startsWith(`${n}/`));
    if (pkgName) {
      const { dir, unit } = this.packages.get(pkgName)!;
      const sub = name.slice(pkgName.length + 1);
      const manifest = JSON.parse(ts.sys.readFile(join(dir, "package.json")) ?? "{}") as {
        types?: string;
        exports?: Record<string, string | { types?: string; import?: string; default?: string }>;
      };
      const entry = manifest.exports?.[sub ? `./${sub}` : "."];
      const declared = typeof entry === "string" ? entry : (entry?.types ?? entry?.import ?? entry?.default);
      const target = declared ?? (sub ? undefined : manifest.types);
      const fromBuilt = target ? this.toSource(join(dir, target), unit, host) : undefined;
      const fallback = join(unit.sourceRoot, sub || "index");
      const found = fromBuilt ?? [`${fallback}.ts`, `${fallback}.tsx`, join(fallback, "index.ts")].find((c) => host.fileExists(c));
      if (found) return found;
    }
    const resolved = ts.resolveModuleName(name, containing, options, host, undefined, undefined, mode).resolvedModule;
    if (!resolved) return undefined;
    for (const u of this.units) {
      const source = this.toSource(resolved.resolvedFileName, u, host);
      if (source) return source;
    }
    return resolved.isExternalLibraryImport ? undefined : resolved.resolvedFileName;
  }

  private view(key: string, unit: Unit, files: Files): View {
    const id = `${key}\0${unit.dir}`;
    const existing = this.views.get(id);
    if (existing) {
      existing.files = files;
      return existing;
    }
    const state = { files } as { files: Files };
    const overlay = (abs: string) => {
      const r = this.rel(abs);
      return state.files.has(r) ? { hit: true as const, text: state.files.get(r)! } : { hit: false as const };
    };
    const host: ts.LanguageServiceHost = {
      getCompilationSettings: () => unit.options,
      getCurrentDirectory: () => unit.dir,
      getDefaultLibFileName: (o) => ts.getDefaultLibFilePath(o),
      getScriptFileNames: () => {
        const names = unit.fileNames.filter((f) => overlay(f).hit === false || overlay(f).text !== null);
        for (const [r, text] of state.files) {
          const abs = this.abs(r);
          if (text !== null && SOURCE.test(r) && !r.includes("node_modules/") && !unit.members.has(abs) && this.unitOf(abs) === unit) names.push(abs);
        }
        return names;
      },
      getScriptVersion: (f) => {
        const o = overlay(f);
        return o.hit && o.text !== null ? createHash("sha1").update(o.text).digest("hex") : "base";
      },
      getScriptSnapshot: (f) => {
        const o = overlay(f);
        const text = o.hit ? o.text : ts.sys.readFile(f);
        return text == null ? undefined : ts.ScriptSnapshot.fromString(text);
      },
      // Each call reads the current overlay: the view's files are replaced on every save.
      fileExists: (f) => this.moduleHost(state.files).fileExists(f),
      readFile: (f) => this.moduleHost(state.files).readFile(f),
      directoryExists: (d) => this.moduleHost(state.files).directoryExists!(d),
      getDirectories: (d) => ts.sys.getDirectories(d),
      realpath: (p) => (ts.sys.realpath ? ts.sys.realpath(p) : p),
      readDirectory: (...args) => ts.sys.readDirectory(...args),
      resolveModuleNameLiterals: (literals, containingFile, _ref, options, sourceFile) => {
        const mhost = this.moduleHost(state.files);
        return literals.map((lit) => {
          const mode = ts.getModeForUsageLocation(sourceFile, lit, options);
          const found = this.resolve(lit.text, containingFile, options, mhost, mode);
          if (found) {
            const extension = found.endsWith(".d.ts") ? ts.Extension.Dts : found.endsWith(".tsx") ? ts.Extension.Tsx : found.endsWith(".js") ? ts.Extension.Js : ts.Extension.Ts;
            return { resolvedModule: { resolvedFileName: found, extension, isExternalLibraryImport: false } };
          }
          return ts.resolveModuleName(lit.text, containingFile, options, mhost, undefined, undefined, mode);
        });
      },
    };
    const created: View = {
      get files() {
        return state.files;
      },
      set files(f: Files) {
        state.files = f;
      },
      service: ts.createLanguageService(host, this.registry),
    };
    this.views.set(id, created);
    return created;
  }

  /** Syntactic + semantic diagnostics for the given files in a view. */
  diagnostics(key: string, files: Files, rels: Iterable<string>): Diagnostic[] {
    const out: Diagnostic[] = [];
    for (const r of rels) {
      const abs = this.abs(r);
      const unit = this.unitOf(abs);
      if (!unit) continue;
      const { service } = this.view(key, unit, files);
      const sf = service.getProgram()?.getSourceFile(abs);
      if (!sf) continue;
      for (const d of [...service.getSyntacticDiagnostics(abs), ...service.getSemanticDiagnostics(abs)]) {
        const { line } = sf.getLineAndCharacterOfPosition(d.start ?? 0);
        out.push({
          file: r,
          line: line + 1,
          code: d.code,
          message: ts.flattenDiagnosticMessageText(d.messageText, "\n"),
          lineText: (sf.text.split("\n")[line] ?? "").trim(),
        });
      }
    }
    return out;
  }

  /** Exported name → kind and type text, read through the type checker of a view. */
  exportSurface(key: string, files: Files, rel: string): Map<string, string> {
    const out = new Map<string, string>();
    const abs = this.abs(rel);
    const unit = this.unitOf(abs);
    if (!unit) return out;
    const program = this.view(key, unit, files).service.getProgram();
    const sf = program?.getSourceFile(abs);
    if (!program || !sf) return out;
    const checker = program.getTypeChecker();
    const moduleSymbol = checker.getSymbolAtLocation(sf);
    if (!moduleSymbol) return out;
    const flags = ts.TypeFormatFlags.NoTruncation | ts.TypeFormatFlags.WriteArrowStyleSignature;
    for (const exported of checker.getExportsOfModule(moduleSymbol)) {
      const s = exported.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exported) : exported;
      const parts: string[] = [];
      if (s.flags & ts.SymbolFlags.Value) parts.push(checker.typeToString(checker.getTypeOfSymbolAtLocation(s, sf), sf, flags));
      if (s.flags & ts.SymbolFlags.Type) parts.push(`type ${checker.typeToString(checker.getDeclaredTypeOfSymbol(s), sf, flags)}`);
      out.set(exported.name, parts.join(" | "));
    }
    return out;
  }

  /** Repository files `rel` imports, resolved like the view's compiler resolves them. */
  importsOf(rel: string, text: string, files: Files = EMPTY): Set<string> {
    const found = new Set<string>();
    const containing = this.abs(rel);
    const options = this.unitOf(containing)?.options ?? this.units[0]?.options ?? {};
    const host = this.moduleHost(files);
    for (const ref of ts.preProcessFile(text, true, true).importedFiles) {
      const resolved = this.resolve(ref.fileName, containing, options, host);
      if (resolved) found.add(this.rel(resolved));
      else if (ref.fileName.startsWith(".")) {
        // Unresolved relative import (for example to a file the other session added): keep the
        // likely target so the pair still reaches the type check.
        const guess = toPosix(relative(this.root, join(dirname(containing), ref.fileName)));
        for (const ext of [".ts", ".tsx", "/index.ts", ".js", ".jsx", ".mjs", ".cjs", "/index.js"]) found.add(guess.replace(/\.[cm]?js$/, "") + ext);
      }
    }
    return found;
  }

  /** The repository file a specifier names, seen from `containing`, or a guess for a relative one. */
  private target(containing: string, specifier: string, files: Files): string | undefined {
    const from = this.abs(containing);
    const host = this.moduleHost(files);
    const found = this.resolve(specifier, from, this.unitOf(from)?.options ?? this.units[0]?.options ?? {}, host);
    if (found) return this.rel(found);
    if (!specifier.startsWith(".")) return undefined;
    const path = join(dirname(from), specifier);
    const stem = path.replace(/\.[cm]?js$/, "");
    const guesses = [path, ...[".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", "/index.ts", "/index.js"].map((e) => stem + e)];
    const hit = guesses.find((g) => SOURCE.test(g) && host.fileExists(g));
    return hit === undefined ? undefined : this.rel(hit);
  }

  /** Whether `rel` passes on names (`export * from`) from somewhere that cannot be read. */
  hidesNames(files: Files, rel: string, seen: Set<string> = new Set()): boolean {
    if (!SOURCE.test(rel) || seen.has(rel)) return false;
    seen.add(rel);
    const sf = ts.createSourceFile(rel, this.read(files, rel) ?? "", ts.ScriptTarget.Latest);
    return sf.statements.some((s) => {
      if (!ts.isExportDeclaration(s) || s.exportClause || !s.moduleSpecifier || !ts.isStringLiteral(s.moduleSpecifier)) return false;
      const from = this.target(rel, s.moduleSpecifier.text, files);
      return from === undefined || this.read(files, from) === null || this.hidesNames(files, from, seen);
    });
  }

  /**
   * Whether `user` takes `name` from `module`: a named, default or namespace import, a require, or a
   * re-export, directly or through files that pass the name on. A mention in a comment, a property
   * of the same name or the same name from another module is not a use.
   */
  usesExport(files: Files, user: string, module: string, name: string): boolean {
    const seen = new Set<string>();
    const gives = (file: string | undefined): boolean => {
      if (file === undefined) return false;
      if (file === module) return true;
      if (seen.has(file)) return false;
      seen.add(file);
      const sf = ts.createSourceFile(file, this.read(files, file) ?? "", ts.ScriptTarget.Latest, true);
      return sf.statements.some((s) => {
        if (!ts.isExportDeclaration(s) || !s.moduleSpecifier || !ts.isStringLiteral(s.moduleSpecifier)) return false;
        const clause = s.exportClause;
        const passes = !clause || (ts.isNamedExports(clause) && clause.elements.some((e) => e.name.text === name));
        return passes && gives(this.target(file, s.moduleSpecifier.text, files));
      });
    };
    const from = (specifier: ts.Node | undefined) => specifier !== undefined && ts.isStringLiteralLike(specifier) && gives(this.target(user, specifier.text, files));
    const sf = ts.createSourceFile(user, this.read(files, user) ?? "", ts.ScriptTarget.Latest, true);
    /** Local names that stand for the whole module. */
    const whole = new Set<string>();
    let used = false;
    const visit = (n: ts.Node) => {
      if (ts.isImportDeclaration(n) && from(n.moduleSpecifier)) {
        const clause = n.importClause;
        if (clause?.name && name === "default") used = true;
        const bound = clause?.namedBindings;
        if (bound && ts.isNamespaceImport(bound)) whole.add(bound.name.text);
        else if (bound?.elements.some((e) => (e.propertyName ?? e.name).text === name)) used = true;
      } else if (ts.isExportDeclaration(n) && from(n.moduleSpecifier)) {
        if (n.exportClause && ts.isNamedExports(n.exportClause) && n.exportClause.elements.some((e) => (e.propertyName ?? e.name).text === name)) used = true;
      } else if (ts.isVariableDeclaration(n) && from(requireOf(n.initializer))) {
        if (ts.isIdentifier(n.name)) whole.add(n.name.text);
        else if (ts.isObjectBindingPattern(n.name)) {
          used ||= n.name.elements.some((e) => (e.propertyName ?? e.name).getText(sf) === name);
        }
      } else if (ts.isPropertyAccessExpression(n) && n.name.text === name) {
        if (from(requireOf(n.expression)) || (ts.isIdentifier(n.expression) && whole.has(n.expression.text))) used = true;
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
    return used;
  }

  private baseReverse(): Map<string, Set<string>> {
    if (!this.baseImports) {
      this.baseImports = new Map();
      for (const unit of this.units) {
        for (const abs of unit.fileNames) {
          const r = this.rel(abs);
          if (!this.baseImports.has(r)) this.baseImports.set(r, this.importsOf(r, ts.sys.readFile(abs) ?? ""));
        }
      }
      this.baseReverseIndex = new Map();
      for (const [r, imports] of this.baseImports) {
        for (const t of imports) this.baseReverseIndex.set(t, (this.baseReverseIndex.get(t) ?? new Set()).add(r));
      }
    }
    return this.baseReverseIndex!;
  }

  /**
   * Files in a view that import any of `targets`, directly or through other files (re-exports,
   * barrels, packages), nearest first, up to `limit` files.
   */
  importers(files: Files, targets: ReadonlySet<string>, limit = Infinity): string[] {
    const base = this.baseReverse();
    const overlay = new Map<string, Set<string>>();
    for (const [r, text] of files) {
      if (text === null || !SOURCE.test(r)) continue;
      for (const t of this.importsOf(r, text, files)) overlay.set(t, (overlay.get(t) ?? new Set()).add(r));
    }
    const seen = new Set<string>(targets);
    const out: string[] = [];
    let frontier = [...targets];
    while (frontier.length > 0 && out.length < limit) {
      const next: string[] = [];
      for (const t of frontier) {
        const direct = [...(base.get(t) ?? [])].filter((r) => !files.has(r)).concat([...(overlay.get(t) ?? [])]);
        for (const r of direct.toSorted()) {
          if (seen.has(r)) continue;
          seen.add(r);
          out.push(r);
          next.push(r);
          if (out.length >= limit) break;
        }
      }
      frontier = next;
    }
    return out;
  }

  /** First file reachable through `rel`'s imports (nearest first) that satisfies `match`. */
  dependsOn(files: Files, rel: string, match: (r: string) => boolean, maxDepth = 25): string | undefined {
    const seen = new Set([rel]);
    let frontier = [rel];
    for (let depth = 0; depth < maxDepth && frontier.length > 0; depth++) {
      const next: string[] = [];
      for (const f of frontier) {
        for (const d of [...this.importsOf(f, this.read(files, f) ?? "", files)].toSorted()) {
          if (match(d)) return d;
          if (!seen.has(d)) {
            seen.add(d);
            next.push(d);
          }
        }
      }
      frontier = next;
    }
    return undefined;
  }
}
