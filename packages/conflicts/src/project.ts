import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import ts from "typescript";

/** Repository-relative POSIX path → file text; `null` means the session deleted the file. */
export type Files = ReadonlyMap<string, string | null>;

export interface Diagnostic {
  readonly file: string;
  readonly line: number;
  readonly code: number;
  readonly message: string;
  /** Text of the reported line, trimmed; matches a diagnostic across views whose line numbers differ. */
  readonly lineText: string;
}

export const diagnosticKey = (d: Diagnostic): string => `${d.file}\0${d.code}\0${d.message}\0${d.lineText}`;

const SOURCE = /\.(?:[cm]?tsx?|[cm]?jsx?)$/;
const toPosix = (p: string) => p.split(sep).join("/");

interface View {
  files: Files;
  readonly service: ts.LanguageService;
}

/**
 * A baseline checkout on disk plus in-memory session views over it. Each view keeps one
 * long-lived LanguageService; a new overlay only invalidates the files whose text changed.
 */
export class Workspace {
  private readonly parsed: ts.ParsedCommandLine;
  private readonly registry = ts.createDocumentRegistry();
  private readonly views = new Map<string, View>();
  private baseImports: Map<string, Set<string>> | undefined;

  readonly root: string;

  constructor(root: string, tsconfig = "tsconfig.json") {
    // Absolute real path: module resolution yields real absolute paths, and a second spelling
    // of the same file would load it twice (rootDir and file-list errors in every view).
    this.root = realpathSync(resolve(root));
    root = this.root;
    const parsed = ts.getParsedCommandLineOfConfigFile(join(root, tsconfig), {}, {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic: (d) => {
        throw new Error(ts.flattenDiagnosticMessageText(d.messageText, "\n"));
      },
    });
    if (!parsed) throw new Error(`cannot read ${tsconfig} in ${root}`);
    this.parsed = parsed;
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

  private view(key: string, files: Files): View {
    const existing = this.views.get(key);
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
      getCompilationSettings: () => this.parsed.options,
      getCurrentDirectory: () => this.root,
      getDefaultLibFileName: (o) => ts.getDefaultLibFilePath(o),
      getScriptFileNames: () => {
        const names = this.parsed.fileNames.filter((f) => overlay(f).hit === false || overlay(f).text !== null);
        for (const [r, text] of state.files) {
          const abs = this.abs(r);
          if (text !== null && SOURCE.test(r) && !r.includes("node_modules/") && !names.includes(abs)) names.push(abs);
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
        for (const [r, text] of state.files) if (text !== null && r.startsWith(prefix)) return true;
        return false;
      },
      getDirectories: (d) => ts.sys.getDirectories(d),
      readDirectory: (...args) => ts.sys.readDirectory(...args),
      realpath: (p) => (ts.sys.realpath ? ts.sys.realpath(p) : p),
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
    this.views.set(key, created);
    return created;
  }

  /** Syntactic + semantic diagnostics for the given files in a view. */
  diagnostics(key: string, files: Files, rels: Iterable<string>): Diagnostic[] {
    const { service } = this.view(key, files);
    const program = service.getProgram();
    const out: Diagnostic[] = [];
    for (const r of rels) {
      const abs = this.abs(r);
      const sf = program?.getSourceFile(abs);
      if (!sf) continue;
      for (const d of [...service.getSyntacticDiagnostics(abs), ...service.getSemanticDiagnostics(abs)]) {
        const start = d.start ?? 0;
        const { line } = sf.getLineAndCharacterOfPosition(start);
        const lineText = (sf.text.split("\n")[line] ?? "").trim();
        out.push({
          file: r,
          line: line + 1,
          code: d.code,
          message: ts.flattenDiagnosticMessageText(d.messageText, "\n"),
          lineText,
        });
      }
    }
    return out;
  }

  /** Exported name → kind and type text, read through the type checker of a view. */
  exportSurface(key: string, files: Files, rel: string): Map<string, string> {
    const out = new Map<string, string>();
    const program = this.view(key, files).service.getProgram();
    const sf = program?.getSourceFile(this.abs(rel));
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

  /** Repository files `rel` imports, resolved with the project's compiler options. */
  importsOf(rel: string, text: string): Set<string> {
    const found = new Set<string>();
    const containing = this.abs(rel);
    for (const ref of ts.preProcessFile(text, true, true).importedFiles) {
      const resolved = ts.resolveModuleName(ref.fileName, containing, this.parsed.options, ts.sys).resolvedModule;
      if (resolved && !resolved.isExternalLibraryImport) found.add(this.rel(resolved.resolvedFileName));
      else if (ref.fileName.startsWith(".")) {
        // Unresolved relative import (for example to a file the other session added): keep the
        // likely target so the pair still reaches the type check.
        const guess = toPosix(relative(this.root, join(dirname(containing), ref.fileName)));
        for (const ext of [".ts", ".tsx", "/index.ts"]) found.add(guess.replace(/\.[cm]?js$/, "") + ext);
      }
    }
    return found;
  }

  /** Files in the combined view that import any of `targets`. */
  importers(files: Files, targets: ReadonlySet<string>): Set<string> {
    if (!this.baseImports) {
      this.baseImports = new Map();
      for (const abs of this.parsed.fileNames) {
        const r = this.rel(abs);
        this.baseImports.set(r, this.importsOf(r, ts.sys.readFile(abs) ?? ""));
      }
    }
    const out = new Set<string>();
    const consider = (r: string, imports: Set<string>) => {
      for (const t of targets) if (imports.has(t)) return void out.add(r);
    };
    for (const [r, imports] of this.baseImports) if (!files.has(r)) consider(r, imports);
    for (const [r, text] of files) if (text !== null && SOURCE.test(r)) consider(r, this.importsOf(r, text));
    return out;
  }
}
