import { parsePathPattern, patternsOverlap, sortUnique } from "@cocurrent/analysis";

/**
 * Declared scope and claim comparison (docs/mcp-collaboration/PLAN.md §7.3). Pure: no clock,
 * database or network, so the same inputs always give the same conflicts.
 *
 * Symbol keys and shapes follow the rules reviewed in 56b2ead: a symbol is identified by its
 * module or contract scope as well as its name (`CreateUserResponse#userId`), so a bare name that
 * would reserve every local of that name is refused. Paths are the bounded patterns of
 * @cocurrent/analysis (an exact file, or a subtree ending in `/**`), compared segment by segment.
 *
 * A conflict is a coordination fact about DECLARATIONS, never a proven Git conflict.
 */

export const SCOPE_LIMITS = Object.freeze({
  maxEntries: 64,
  maxSymbolKey: 120,
  maxShape: 1000,
  maxPath: 400,
});

export class ScopeInputError extends Error {
  readonly details: readonly string[];
  constructor(details: readonly string[]) {
    super("the declared scope is invalid");
    this.name = "ScopeInputError";
    this.details = details;
  }
}

export interface InterfaceDeclaration {
  readonly symbol: string;
  readonly shape: string;
}

/** The ownership part of an Intent, canonicalized: sets are de-duplicated and sorted. */
export interface DeclaredScope {
  readonly plannedPaths: readonly string[];
  readonly contractIds: readonly string[];
  readonly consumesContractIds: readonly string[];
  readonly interfaces: readonly InterfaceDeclaration[];
}

export type ClaimKind = "path" | "contract" | "symbol";

export interface ClaimSpec {
  readonly kind: ClaimKind;
  readonly mode: "exclusive" | "shared";
  readonly value: string;
  readonly shape: string | null;
}

/** Another participant's live or offered claim. */
export interface OtherClaim extends ClaimSpec {
  readonly claimId: string;
  readonly participantId: string;
  readonly revision: number;
}

export type ConflictCode =
  "SCOPE_CONFLICT" | "INCOMPATIBLE_INTERFACE" | "contract_dependency" | "shared_interface";

export interface ScopeConflict {
  readonly code: ConflictCode;
  readonly severity: "blocking" | "warning";
  readonly kind: ClaimKind;
  readonly mine: string;
  readonly theirs: string;
  readonly myShape: string | null;
  readonly theirShape: string | null;
  readonly claimId: string;
  readonly participantId: string;
  readonly revision: number;
}

/** `<module or contract scope>#<name>`; the scope half is mandatory (56b2ead). */
const SYMBOL_KEY = /^[^\s#]{1,120}#[^\s#]{1,120}$/;

export function parseScope(raw: {
  readonly plannedPaths: readonly string[];
  readonly contractIds: readonly string[];
  readonly consumesContractIds?: readonly string[];
  readonly interfaces?: readonly InterfaceDeclaration[];
}): DeclaredScope {
  const details: string[] = [];
  for (const path of raw.plannedPaths) {
    const parsed = parsePathPattern(path);
    if (!parsed.ok) details.push(`plannedPaths: ${parsed.message} (${path.slice(0, 80)})`);
    else if (path.length > SCOPE_LIMITS.maxPath) {
      details.push(`plannedPaths: a path exceeds ${String(SCOPE_LIMITS.maxPath)} characters`);
    }
  }
  const contractIds = sortUnique([...raw.contractIds]);
  const consumesContractIds = sortUnique([...(raw.consumesContractIds ?? [])]);
  const both = contractIds.filter((id) => consumesContractIds.includes(id));
  if (both.length > 0) {
    details.push(`contracts cannot be both changed and consumed: ${both.join(", ")}`);
  }
  const seen = new Set<string>();
  const interfaces: InterfaceDeclaration[] = [];
  for (const declaration of raw.interfaces ?? []) {
    const symbol = declaration.symbol;
    const shape = declaration.shape.trim();
    if (!SYMBOL_KEY.test(symbol) || symbol.length > SCOPE_LIMITS.maxSymbolKey) {
      details.push(
        `interfaces: symbols must be "<module or contract scope>#<name>" within ${String(SCOPE_LIMITS.maxSymbolKey)} characters, so a shared field is distinguishable from a local of the same name (${symbol.slice(0, 40)})`,
      );
    }
    if (shape === "" || shape.length > SCOPE_LIMITS.maxShape) {
      details.push(
        `interfaces: ${symbol.slice(0, 40)} needs a declared shape of 1-${String(SCOPE_LIMITS.maxShape)} characters`,
      );
    }
    if (seen.has(symbol)) details.push(`interfaces: ${symbol.slice(0, 40)} is declared twice`);
    seen.add(symbol);
    interfaces.push({ symbol, shape });
  }
  const scope: DeclaredScope = {
    plannedPaths: sortUnique([...raw.plannedPaths]),
    contractIds,
    consumesContractIds,
    interfaces: interfaces.toSorted((a, b) =>
      a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0,
    ),
  };
  const entries =
    scope.plannedPaths.length +
    scope.contractIds.length +
    scope.consumesContractIds.length +
    scope.interfaces.length;
  if (entries > SCOPE_LIMITS.maxEntries) {
    details.push(`a declaration may claim at most ${String(SCOPE_LIMITS.maxEntries)} entries`);
  }
  if (details.length > 0) throw new ScopeInputError(details);
  return scope;
}

/** The claims a scope asks for, in a fixed order. */
export function claimsFor(scope: DeclaredScope): ClaimSpec[] {
  return [
    ...scope.plannedPaths.map(
      (value) => ({ kind: "path", mode: "exclusive", value, shape: null }) as const,
    ),
    ...scope.contractIds.map(
      (value) => ({ kind: "contract", mode: "exclusive", value, shape: null }) as const,
    ),
    ...scope.consumesContractIds.map(
      (value) => ({ kind: "contract", mode: "shared", value, shape: null }) as const,
    ),
    ...scope.interfaces.map(
      (d) => ({ kind: "symbol", mode: "shared", value: d.symbol, shape: d.shape }) as const,
    ),
  ];
}

/** Identity of a claim for keeping, releasing and granting on a change. */
export function claimKey(claim: ClaimSpec): string {
  return JSON.stringify([claim.kind, claim.mode, claim.value, claim.shape]);
}

function pathsOverlap(a: string, b: string): boolean {
  const left = parsePathPattern(a);
  const right = parsePathPattern(b);
  return left.ok && right.ok && patternsOverlap(left.value, right.value);
}

/** One row of the §7.3 table, or null when the pair is not a conflict. */
function classify(
  mine: ClaimSpec,
  theirs: OtherClaim,
): Pick<ScopeConflict, "code" | "severity"> | null {
  if (mine.kind === "path" && theirs.kind === "path") {
    return mine.mode === "exclusive" &&
      theirs.mode === "exclusive" &&
      pathsOverlap(mine.value, theirs.value)
      ? { code: "SCOPE_CONFLICT", severity: "blocking" }
      : null;
  }
  if (mine.kind === "contract" && theirs.kind === "contract" && mine.value === theirs.value) {
    if (theirs.mode !== "exclusive") return null; // consume vs consume, change vs their consume
    return mine.mode === "exclusive"
      ? { code: "SCOPE_CONFLICT", severity: "blocking" } // both would change it
      : { code: "contract_dependency", severity: "warning" };
  }
  if (mine.kind === "symbol" && theirs.kind === "symbol" && mine.value === theirs.value) {
    return mine.shape === theirs.shape
      ? { code: "shared_interface", severity: "warning" }
      : { code: "INCOMPATIBLE_INTERFACE", severity: "blocking" };
  }
  return null;
}

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Every conflict of the requested claims against other participants', blocking first. */
export function compareScope(
  requested: readonly ClaimSpec[],
  others: readonly OtherClaim[],
): ScopeConflict[] {
  const conflicts: ScopeConflict[] = [];
  for (const mine of requested) {
    for (const theirs of others) {
      const found = classify(mine, theirs);
      if (found === null) continue;
      conflicts.push({
        ...found,
        kind: mine.kind,
        mine: mine.value,
        theirs: theirs.value,
        myShape: mine.shape,
        theirShape: theirs.shape,
        claimId: theirs.claimId,
        participantId: theirs.participantId,
        revision: theirs.revision,
      });
    }
  }
  return conflicts.toSorted(
    (a, b) =>
      (a.severity === b.severity ? 0 : a.severity === "blocking" ? -1 : 1) ||
      byText(a.code, b.code) ||
      byText(a.mine, b.mine) ||
      byText(a.theirs, b.theirs) ||
      byText(a.claimId, b.claimId),
  );
}
