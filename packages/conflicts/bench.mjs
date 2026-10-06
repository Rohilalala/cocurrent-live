// Latency benchmark (VERIFICATION.md B-CE-1/B-CE-2): node bench.mjs <projectDir> <file> <export> <callerDir>
// Session A changes the export's signature; session B keeps saving a new file that calls it the old way.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { analyzePair, Workspace } from "./dist/index.js";

const [root, file, name, callerDir] = process.argv.slice(2);
const original = readFileSync(join(root, file), "utf8");
const changedA = original.replace(new RegExp(`export function ${name}\\(([^)]*)\\)`), `export function ${name}($1, strict: boolean)`);
if (changedA === original) throw new Error(`could not change ${name}`);
const rel = (from, to) => to.replace(/\.ts$/, ".js").replace(/^/, "../".repeat(from.split("/").length - 1));
const caller = (n) => `import { ${name} } from "${rel(`${callerDir}/x.ts`, file)}";\n// save ${n}\nexport const probe = ${name};\nexport const used = ${name}(null);\n`;

const ws = new Workspace(root);
const a = { session: "A", snapshot: "a1", files: new Map([[file, changedA]]) };
const times = [];
let cold;
for (let i = 0; i < 21; i++) {
  const b = { session: "B", snapshot: `b${i}`, files: new Map([[`${callerDir}/x.ts`, caller(i)]]) };
  const t = performance.now();
  const r = analyzePair(ws, a, b);
  const ms = performance.now() - t;
  if (i === 0) cold = { ms, ...r.ms, findings: r.findings.map((f) => `${f.kind} ${f.effect.file}:${f.effect.line ?? ""} ${f.effect.message.slice(0, 80)}`) };
  else times.push({ total: ms, ...r.ms });
}
const p = (k, q) => times.map((t) => t[k]).toSorted((x, y) => x - y)[Math.min(times.length - 1, Math.floor(q * times.length))].toFixed(0);
console.log(JSON.stringify({ cold: { total: cold.ms.toFixed(0), l0: cold.l0.toFixed(0), l1: cold.l1.toFixed(0), l2: cold.l2.toFixed(0) }, findings: cold.findings }, null, 1));
console.log(`warm n=${times.length}: total p50 ${p("total", 0.5)} ms p95 ${p("total", 0.95)} ms | L1 p95 ${p("l1", 0.95)} ms | L2 p95 ${p("l2", 0.95)} ms`);
