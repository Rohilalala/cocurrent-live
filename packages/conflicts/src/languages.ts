import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { posix } from "node:path";
import { Language, Parser, type Node } from "web-tree-sitter";

/** What an adapter can read from the view it is analysing. */
export interface ViewReader {
  read(rel: string): string | null;
}

/**
 * A language analysed through tree-sitter (Tier 2): declarations, exported signatures and
 * imports, all syntactic. TypeScript is analysed with its compiler instead (Tier 3).
 */
export interface Adapter {
  readonly language: string;
  readonly extensions: readonly string[];
  /** Qualified declaration name → hash of its comment-free tokens. */
  symbols(rel: string, text: string): Map<string, string>;
  /** Exported name → normalised signature. */
  exports(rel: string, text: string): Map<string, string>;
  /** Repository files (or package directories ending in "/") this file imports. */
  imports(rel: string, text: string, view: ViewReader): Set<string>;
}

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const named = (n: Node, field: string) => n.childForFieldName(field)?.text;

/** Leaf tokens without comments, space-joined: formatting and comments never change it. */
function tokens(n: Node | null | undefined): string {
  if (!n) return "";
  if (n.type.includes("comment")) return "";
  if (n.childCount === 0) return n.text;
  return n.children
    .map((c) => tokens(c))
    .filter(Boolean)
    .join(" ")
    .replace(/\s+([)\],.:;])/g, "$1")
    .replace(/([([.])\s+/g, "$1");
}

/** Declarations of any grammar: a node with a `name` field whose type reads like a definition. */
const DEFINITION = /(?:definition|declaration|spec|item)$/;
const NOT_A_SYMBOL = /import|parameter|field|package|argument|short_var/;

function genericSymbols(root: Node, qualify: (n: Node, name: string) => string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (n: Node, scope: string) => {
    let inner = scope;
    const name = named(n, "name");
    if (name && DEFINITION.test(n.type) && !NOT_A_SYMBOL.test(n.type)) {
      inner = scope ? `${scope}.${qualify(n, name)}` : qualify(n, name);
      out.set(inner, hash(tokens(n)));
    }
    for (const c of n.children) walk(c, inner);
  };
  walk(root, "");
  return out;
}

// ---- Python -------------------------------------------------------------------------------

function pythonDefinitions(root: Node): Node[] {
  return root.children.map((c) => (c.type === "decorated_definition" ? c.childForFieldName("definition") : c)).filter((c): c is Node => c !== null);
}

const isPublicPy = (name: string) => !name.startsWith("_") || name === "__init__";

function pythonExports(root: Node): Map<string, string> {
  const out = new Map<string, string>();
  const fn = (n: Node, name: string) => `def ${name}${tokens(n.childForFieldName("parameters"))}${n.childForFieldName("return_type") ? ` -> ${tokens(n.childForFieldName("return_type"))}` : ""}`;
  for (const d of pythonDefinitions(root)) {
    const name = named(d, "name");
    if (!name || !isPublicPy(name)) continue;
    if (d.type === "function_definition") out.set(name, fn(d, name));
    if (d.type === "class_definition") {
      out.set(name, `class ${name}${tokens(d.childForFieldName("superclasses"))}`);
      for (const m of pythonDefinitions(d.childForFieldName("body")!)) {
        const mName = named(m, "name");
        if (m.type === "function_definition" && mName && isPublicPy(mName)) out.set(`${name}.${mName}`, fn(m, mName));
      }
    }
  }
  return out;
}

function pythonImports(rel: string, root: Node, view: ViewReader): Set<string> {
  const modules: string[] = [];
  const walk = (n: Node) => {
    if (n.type === "import_statement") {
      for (const c of n.namedChildren) modules.push((c?.type === "aliased_import" ? c.childForFieldName("name") : c)?.text ?? "");
    } else if (n.type === "import_from_statement") {
      const mod = n.childForFieldName("module_name")?.text ?? "";
      modules.push(mod);
      // `from pkg import mod` may name a submodule.
      for (const c of n.childrenForFieldName("name")) {
        const leaf = (c.type === "aliased_import" ? c.childForFieldName("name") : c)?.text;
        if (leaf) modules.push(mod.endsWith(".") ? `${mod}${leaf}` : `${mod}.${leaf}`);
      }
    } else for (const c of n.children) walk(c);
  };
  walk(root);
  const found = new Set<string>();
  for (const m of modules.filter(Boolean)) {
    const dots = /^\.*/.exec(m)![0].length;
    const path = m.slice(dots).split(".").filter(Boolean).join("/");
    const bases = dots > 0 ? [posix.join(posix.dirname(rel), ...Array<string>(dots - 1).fill(".."))] : ["", "src"];
    for (const b of bases) {
      for (const c of [`${posix.join(b, path)}.py`, posix.join(b, path, "__init__.py")]) {
        const candidate = posix.normalize(c);
        if (!candidate.startsWith("..") && view.read(candidate) !== null) found.add(candidate);
      }
    }
  }
  return found;
}

// ---- Go -----------------------------------------------------------------------------------

const isPublicGo = (name: string) => /^\p{Lu}/u.test(name);

function goReceiver(n: Node): string {
  const t = n.childForFieldName("receiver")?.descendantsOfType("type_identifier")[0]?.text;
  return t ?? "";
}

function goExports(root: Node): Map<string, string> {
  const out = new Map<string, string>();
  for (const d of root.children) {
    if (d.type === "function_declaration") {
      const name = named(d, "name")!;
      if (isPublicGo(name)) out.set(name, `func ${name}${tokens(d.childForFieldName("parameters"))} ${tokens(d.childForFieldName("result"))}`.trim());
    } else if (d.type === "method_declaration") {
      const name = named(d, "name")!;
      const recv = goReceiver(d);
      if (isPublicGo(name) && isPublicGo(recv)) out.set(`${recv}.${name}`, `func ${name}${tokens(d.childForFieldName("parameters"))} ${tokens(d.childForFieldName("result"))}`.trim());
    } else if (d.type === "type_declaration" || d.type === "const_declaration" || d.type === "var_declaration") {
      for (const spec of d.descendantsOfType(["type_spec", "const_spec", "var_spec"])) {
        for (const n of spec.childrenForFieldName("name")) if (isPublicGo(n.text)) out.set(n.text, tokens(spec));
      }
    }
  }
  return out;
}

function goImports(rel: string, root: Node, view: ViewReader): Set<string> {
  const found = new Set<string>();
  // The nearest go.mod gives the module path that repository-internal imports start with.
  let dir = posix.dirname(rel);
  let mod: { dir: string; path: string } | undefined;
  for (;;) {
    const gomod = view.read(dir === "." ? "go.mod" : `${dir}/go.mod`);
    const path = gomod ? /^module\s+(\S+)/m.exec(gomod)?.[1] : undefined;
    if (path) {
      mod = { dir: dir === "." ? "" : dir, path };
      break;
    }
    if (dir === ".") break;
    dir = posix.dirname(dir);
  }
  if (!mod) return found;
  for (const spec of root.descendantsOfType("import_spec")) {
    const path = spec.childForFieldName("path")?.text.slice(1, -1) ?? "";
    if (path === mod.path || path.startsWith(`${mod.path}/`)) {
      found.add(`${posix.join(mod.dir, path.slice(mod.path.length + 1))}/`.replace(/^\//, ""));
    }
  }
  return found;
}

// ---- registry -----------------------------------------------------------------------------

interface Grammar {
  readonly language: string;
  readonly extensions: readonly string[];
  readonly wasm: string;
  readonly exports: (root: Node) => Map<string, string>;
  readonly imports: (rel: string, root: Node, view: ViewReader) => Set<string>;
  readonly qualify?: (n: Node, name: string) => string;
}

const GRAMMARS: readonly Grammar[] = [
  { language: "python", extensions: [".py", ".pyi"], wasm: "tree-sitter-python/tree-sitter-python.wasm", exports: pythonExports, imports: pythonImports },
  {
    language: "go",
    extensions: [".go"],
    wasm: "tree-sitter-go/tree-sitter-go.wasm",
    exports: goExports,
    imports: goImports,
    qualify: (n, name) => (n.type === "method_declaration" && goReceiver(n) ? `${goReceiver(n)}.${name}` : name),
  },
];

const adapters = new Map<string, Adapter>();
let loading: Promise<void> | undefined;

/** Load every bundled grammar once; analysis is synchronous afterwards. */
export function loadLanguages(): Promise<void> {
  loading ??= (async () => {
    await Parser.init();
    const require = createRequire(import.meta.url);
    for (const g of GRAMMARS) {
      const parser = new Parser();
      parser.setLanguage(await Language.load(require.resolve(g.wasm)));
      const parse = (text: string) => {
        const tree = parser.parse(text);
        if (!tree) throw new Error(`${g.language}: parse failed`);
        return tree;
      };
      const withRoot = <T>(text: string, f: (root: Node) => T): T => {
        const tree = parse(text);
        try {
          return f(tree.rootNode);
        } finally {
          tree.delete();
        }
      };
      const adapter: Adapter = {
        language: g.language,
        extensions: g.extensions,
        symbols: (_rel, text) => withRoot(text, (root) => genericSymbols(root, g.qualify ?? ((_n, name) => name))),
        exports: (_rel, text) => withRoot(text, g.exports),
        imports: (rel, text, view) => withRoot(text, (root) => g.imports(rel, root, view)),
      };
      for (const ext of g.extensions) adapters.set(ext, adapter);
    }
  })();
  return loading;
}

/** The tree-sitter adapter for a file, once languages are loaded. */
export function adapterFor(rel: string): Adapter | undefined {
  const ext = posix.extname(rel);
  return adapters.get(ext);
}

/** Published coverage per language (ADR-CE-10 tiers); `checked` says whether its own checker is installed. */
export function coverage(checked: (language: string) => boolean = () => false): { language: string; extensions: string; tier: 1 | 2 | 3; checks: string }[] {
  return [
    { language: "typescript", extensions: ".ts .tsx .mts .cts", tier: 3, checks: "text, same symbol, exported API (type checker), combined type errors" },
    ...GRAMMARS.map((g) =>
      checked(g.language)
        ? { language: g.language, extensions: g.extensions.join(" "), tier: 3 as const, checks: "text, same symbol, exported signatures, combined errors from its own checker" }
        : { language: g.language, extensions: g.extensions.join(" "), tier: 2 as const, checks: "text, same symbol, exported signatures used by the other session (checker not installed)" },
    ),
    { language: "any other text file", extensions: "*", tier: 1, checks: "text conflicts" },
  ];
}
