import type { Finding } from "./analyze.js";

const LAYER = { L0: "overlapping edits", L1: "exported API change", L2: "combined type check" } as const;

/** Deterministic notice for one finding, written for the session that reads it. */
export function render(f: Finding, reader: string): string {
  const you = (s: string) => (s === reader ? "You" : `Session ${s}`);
  const where = f.effect.line === undefined ? f.effect.file : `${f.effect.file}:${f.effect.line}`;
  const head = `Cocurrent conflict (${f.severity}, ${LAYER[f.layer]}) ${f.id}`;
  switch (f.kind) {
    case "text_conflict":
      return `${head}\n${f.effect.message} in ${f.effect.file}. Coordinate before either of you edits it further.`;
    case "same_symbol_edit":
      return `${head}\nBoth sessions changed ${f.cause.symbol} in ${f.cause.file}; the text merges, but check the two changes agree.`;
    case "api_break":
      return `${head}\n${you(f.cause.session)} ${f.cause.change} in ${f.cause.file}; ${where} (${you(f.effect.session).toLowerCase() === "you" ? "your" : `${f.effect.session}'s`} work in progress) uses it.\nUpdate the caller, or ask the lead if the contract should change.`;
    case "combined_type_error":
      return `${head}\n${where} fails only when both sessions' work is combined: ${f.effect.message}\nCaused by ${you(f.cause.session).toLowerCase() === "you" ? "your" : `${f.cause.session}'s`} change to ${f.cause.file}. Update the caller, or ask the lead if the contract should change.`;
  }
}

/** Notices for one reader within a character budget; never truncates silently. */
export function renderAll(findings: readonly Finding[], reader: string, max = 5, budget = 10_000): string {
  const shown: string[] = [];
  let used = 0;
  for (const f of findings) {
    const text = render(f, reader);
    if (shown.length >= max || used + text.length > budget - 200) break;
    shown.push(text);
    used += text.length + 2;
  }
  const rest = findings.length - shown.length;
  if (rest > 0) shown.push(`${rest} more conflict finding(s) not shown — run \`cocurrent-conflicts show --session ${reader}\`.`);
  return shown.join("\n\n");
}
