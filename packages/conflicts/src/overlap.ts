import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ts from "typescript";

export interface MergeResult {
  /** Merged text when clean, otherwise undefined. */
  readonly merged: string | undefined;
  /** Number of conflicting regions; 0 when clean. */
  readonly conflicts: number;
}

/** Three-way merge of one file's text with `git merge-file`; nothing touches a repository. */
export function mergeText(base: string, a: string, b: string): MergeResult {
  if (a === b) return { merged: a, conflicts: 0 };
  const dir = mkdtempSync(join(tmpdir(), "cocurrent-merge-"));
  try {
    const paths = ["a", "base", "b"].map((n) => join(dir, n));
    writeFileSync(paths[0]!, a);
    writeFileSync(paths[1]!, base);
    writeFileSync(paths[2]!, b);
    try {
      const out = execFileSync("git", ["merge-file", "-p", ...paths], { encoding: "utf8" });
      return { merged: out, conflicts: 0 };
    } catch (error) {
      const status = (error as { status?: number }).status;
      // Exit status is the number of conflicts (capped at 127); anything else is a real failure.
      if (typeof status === "number" && status > 0 && status < 128) return { merged: undefined, conflicts: status };
      throw error;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const printer = ts.createPrinter({ removeComments: true });

const hash = (text: string): string => createHash("sha256").update(text).digest("hex");

function scriptKind(fileName: string): ts.ScriptKind {
  if (fileName.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (fileName.endsWith(".jsx")) return ts.ScriptKind.JSX;
  if (/\.[cm]?js$/.test(fileName)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

/**
 * Declaration name → its comment-free printed text. Class members are tracked individually.
 */
export function declarations(fileName: string, text: string): Map<string, string> {
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, scriptKind(fileName));
  const out = new Map<string, string>();
  const put = (name: string, node: ts.Node) => out.set(name, printer.printNode(ts.EmitHint.Unspecified, node, sf));
  for (const st of sf.statements) {
    if (ts.isFunctionDeclaration(st) && st.name) put(st.name.text, st);
    else if (ts.isClassDeclaration(st) && st.name) {
      const cls = st.name.text;
      for (const m of st.members) {
        if (ts.isConstructorDeclaration(m)) put(`${cls}.constructor`, m);
        else if (m.name && (ts.isIdentifier(m.name) || ts.isPrivateIdentifier(m.name) || ts.isStringLiteral(m.name))) {
          put(`${cls}.${m.name.text}`, m);
        }
      }
    } else if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) if (ts.isIdentifier(d.name)) put(d.name.text, d);
    } else if (
      (ts.isInterfaceDeclaration(st) || ts.isTypeAliasDeclaration(st) || ts.isEnumDeclaration(st)) &&
      st.name
    ) {
      put(st.name.text, st);
    } else if (ts.isExportAssignment(st)) put("default", st);
  }
  return out;
}

/** Declaration name → hash of that text: formatting and comments do not change it, any code does. */
export function symbolHashes(fileName: string, text: string): Map<string, string> {
  return new Map([...declarations(fileName, text)].map(([name, printed]) => [name, hash(printed)]));
}

/** Symbols both sessions changed (or both added) differently relative to base. */
export function sameSymbolEdits(
  fileName: string,
  base: string | null,
  a: string,
  b: string,
  symbols: (fileName: string, text: string) => Map<string, string> = symbolHashes,
): string[] {
  const hb = base === null ? new Map<string, string>() : symbols(fileName, base);
  const ha = symbols(fileName, a);
  const hB = symbols(fileName, b);
  const both: string[] = [];
  for (const [name, va] of ha) {
    const vb = hB.get(name);
    if (vb === undefined || va === vb) continue;
    const v0 = hb.get(name);
    if (va !== v0 && vb !== v0) both.push(name);
  }
  return both.toSorted();
}
