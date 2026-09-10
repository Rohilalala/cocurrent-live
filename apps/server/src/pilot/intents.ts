import type { BoundaryProblem } from "@cocurrent/contracts";
import {
  PILOT_INTENT_LIMITS,
  type PilotDeclaredScope,
  type PilotIntentPhase,
  type PilotScopeConflict,
  type PilotScopeEligibility,
} from "@cocurrent/contracts";
import { invalid } from "./errors.js";

/**
 * Declared work intent: comparison and the coordinated-start decision.
 *
 * Pure. No clock, no database, no network, no model. Everything time-dependent
 * (whether a lease has expired, what the project's current revision is) arrives
 * as an argument, so the same inputs always produce the same warnings and the
 * caller keeps the only clock.
 *
 * Two separations carry the weight here:
 *
 *  - A DECLARATION is what an agent says it intends to change. It is never
 *    observed saved-file evidence, and a truthful declaration is useful before
 *    a single file is saved. Nothing in this module reads the filesystem.
 *  - An OVERLAP is a coordination risk, not a proven Git conflict, and an
 *    EXPIRED lease says the claim was not refreshed — never that the other
 *    participant stopped editing (R10). Both facts are reported, and neither is
 *    quietly resolved.
 */

/* ------------------------------------------------------------- comparison */

/** One active claim as this module needs to see it. Storage shape stays elsewhere. */
export interface ActiveClaim {
  readonly intentId: string;
  readonly sessionKey: string;
  readonly memberId: string;
  readonly username: string;
  readonly taskRole: string;
  readonly summary: string;
  readonly phase: PilotIntentPhase;
  readonly scope: PilotDeclaredScope;
  /** `stale` means the lease was not refreshed. It is not a claim about the process. */
  readonly leaseState: "active" | "stale";
}

/** Strip `./` and a trailing `/` so two spellings of one path compare equal. */
function normalisePath(value: string): string {
  let out = value.trim().replaceAll("\\", "/");
  while (out.startsWith("./")) out = out.slice(2);
  while (out.endsWith("/")) out = out.slice(0, -1);
  return out;
}

/**
 * Same file, or one path contains the other.
 *
 * Segment-aware on purpose: `apps/server` must contain `apps/server/src`, and
 * must NOT match `apps/server-readiness`, which a bare `startsWith` would.
 */
export function pathsOverlap(a: string, b: string): boolean {
  const left = normalisePath(a);
  const right = normalisePath(b);
  if (left === "" || right === "") return false;
  return left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`);
}

/**
 * Compare one declared scope against another session's active claim.
 *
 * A shared symbol is identified by its SCOPE as well as its name, which is what
 * keeps `CreateUserResponse#userId` — a field two sessions genuinely share —
 * apart from a `userId` local to an unrelated function. Declaring the same
 * symbol with a DIFFERENT shape is the case that cannot be resolved by talking
 * later, so it is the only blocking kind.
 */
export function compareScope(
  mine: PilotDeclaredScope,
  theirs: ActiveClaim,
): readonly PilotScopeConflict[] {
  const conflicts: PilotScopeConflict[] = [];
  const against = {
    withIntentId: theirs.intentId,
    withSessionKey: theirs.sessionKey,
    withUsername: theirs.username,
    withTaskRole: theirs.taskRole,
    withSummary: theirs.summary,
    withPhase: theirs.phase,
    withLeaseState: theirs.leaseState,
  };

  for (const path of mine.paths) {
    for (const other of theirs.scope.paths) {
      if (!pathsOverlap(path, other)) continue;
      conflicts.push({
        ...against,
        severity: "warning",
        kind: "same_path",
        value: normalisePath(path),
        detail:
          normalisePath(path) === normalisePath(other)
            ? `both sessions declared ${normalisePath(path)}`
            : `${normalisePath(path)} and ${normalisePath(other)} contain one another`,
      });
    }
  }

  const setOverlap = (
    ours: readonly string[],
    theirsList: readonly string[],
    kind: "same_component" | "same_contract",
    label: string,
  ): void => {
    const other = new Set(theirsList);
    for (const value of ours) {
      if (!other.has(value)) continue;
      conflicts.push({
        ...against,
        severity: "warning",
        kind,
        value,
        detail: `both sessions declared the ${label} ${value}`,
      });
    }
  };
  setOverlap(mine.components, theirs.scope.components, "same_component", "component");
  setOverlap(mine.contracts, theirs.scope.contracts, "same_contract", "contract");

  for (const [key, shape] of Object.entries(mine.symbols)) {
    const otherShape = theirs.scope.symbols[key];
    if (otherShape === undefined) continue;
    if (otherShape === shape) {
      conflicts.push({
        ...against,
        severity: "warning",
        kind: "shared_symbol",
        value: key,
        detail: `both sessions declared ${key} as ${shape}`,
      });
      continue;
    }
    conflicts.push({
      ...against,
      severity: "blocking",
      kind: "incompatible_interface",
      value: key,
      detail: `${key} is declared as ${shape} here and as ${otherShape} by the other session`,
    });
  }

  return conflicts;
}

/** Every conflict against every other active claim, in a stable order. */
export function compareAgainstActive(
  mine: PilotDeclaredScope,
  others: readonly ActiveClaim[],
): readonly PilotScopeConflict[] {
  return others
    .flatMap((claim) => compareScope(mine, claim))
    .toSorted(
      (a, b) =>
        (a.severity === b.severity ? 0 : a.severity === "blocking" ? -1 : 1) ||
        (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0) ||
        (a.value < b.value ? -1 : a.value > b.value ? 1 : 0) ||
        (a.withIntentId < b.withIntentId ? -1 : a.withIntentId > b.withIntentId ? 1 : 0),
    );
}

/** True when two declared scopes touch at all — the "is this session affected" test. */
export function scopesOverlap(a: PilotDeclaredScope, b: PilotDeclaredScope): boolean {
  const asClaim: ActiveClaim = {
    intentId: "",
    sessionKey: "",
    memberId: "",
    username: "",
    taskRole: "",
    summary: "",
    phase: "planning",
    scope: b,
    leaseState: "active",
  };
  return compareScope(a, asClaim).length > 0;
}

/* --------------------------------------------------------------- decision */

export interface CoordinatedStartDecision {
  readonly coordinatedStart: boolean;
  readonly scopeEligibility: PilotScopeEligibility;
  /** Every failing condition, not only the first. */
  readonly reasons: readonly BoundaryProblem[];
}

/**
 * May this session claim a COORDINATED start?
 *
 * This mirrors the scope half of `decideCanStart` in `@cocurrent/contracts`,
 * which is the authority for the rule and which a parity test pins this
 * function against. It is not called directly because it requires an approved
 * specification revision and a domain context bundle, and the pilot has
 * neither: passing a pilot context revision where an approved spec revision is
 * expected would be a confident wrong answer rather than reuse.
 *
 * `false` means "not coordinated", never "you may not edit". Nothing here stops
 * a filesystem write, and saying otherwise would be the claim R10 forbids.
 * It performs no authorization and must never be the only gate.
 */
export function decideCoordinatedStart(
  hasLiveLease: boolean,
  conflicts: readonly PilotScopeConflict[],
): CoordinatedStartDecision {
  const blocking = conflicts.filter((c) => c.severity === "blocking");
  const scopeEligibility: PilotScopeEligibility = !hasLiveLease
    ? "no_lease"
    : blocking.length > 0
      ? "conflict"
      : "granted";

  const reasons: BoundaryProblem[] = [];
  if (scopeEligibility !== "granted") {
    reasons.push({
      code: scopeEligibility === "conflict" ? "SCOPE_CONFLICT" : "SCOPE_NOT_LEASED",
      detail: `scope eligibility is ${scopeEligibility}`,
    });
  }
  if (blocking.length > 0) {
    reasons.push({
      code: "SCOPE_CONFLICT",
      detail: `${String(blocking.length)} unresolved blocking scope conflict(s)`,
    });
  }
  return { coordinatedStart: reasons.length === 0, scopeEligibility, reasons };
}

/* ------------------------------------------------------------- validation */

const SYMBOL_KEY = /^[^\s#]{1,120}#[^\s#]{1,120}$/;
const IDENTIFIER = /^[A-Za-z0-9._@:+-]{1,120}$/;
/** A relative POSIX path. No absolute path, no traversal, no NUL. */
const RELATIVE_PATH = /^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[^\0]{1,200}$/;

/** Set semantics: de-duplicated and sorted, so identical declarations hash identically. */
const unique = (list: readonly string[]): string[] => [...new Set(list)].toSorted();

function stringArray(value: unknown, field: string, max: number): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw invalid(`${field} must be an array of strings`);
  if (value.length > max) throw invalid(`${field} accepts at most ${String(max)} entries`);
  return value.map((entry) => {
    if (typeof entry !== "string" || entry.trim() === "") {
      throw invalid(`${field} entries must be non-empty strings`);
    }
    return entry.trim();
  });
}

/**
 * Validate and canonicalise a declared scope.
 *
 * Sorted and de-duplicated so the same declaration always hashes identically —
 * these are sets, and idempotency is checked on the canonical content.
 */
export function parseDeclaredScope(raw: unknown): PilotDeclaredScope {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw invalid("scope must be an object");
  }
  const value = raw as Record<string, unknown>;
  for (const key of Object.keys(value)) {
    if (!["paths", "components", "contracts", "symbols"].includes(key)) {
      throw invalid(`scope does not accept the property ${key}`);
    }
  }

  const paths = stringArray(value.paths, "scope.paths", PILOT_INTENT_LIMITS.maxScopeEntries).map(
    (path) => {
      const cleaned = normalisePath(path);
      if (!RELATIVE_PATH.test(cleaned)) {
        throw invalid(
          `scope.paths entries must be relative POSIX paths without traversal: ${path}`,
        );
      }
      return cleaned;
    },
  );
  const bounded = (list: string[], field: string): string[] =>
    list.map((entry) => {
      if (!IDENTIFIER.test(entry)) throw invalid(`${field} entries must be bounded identifiers`);
      return entry;
    });
  const components = bounded(
    stringArray(value.components, "scope.components", PILOT_INTENT_LIMITS.maxScopeEntries),
    "scope.components",
  );
  const contracts = bounded(
    stringArray(value.contracts, "scope.contracts", PILOT_INTENT_LIMITS.maxScopeEntries),
    "scope.contracts",
  );

  const symbols: Record<string, string> = {};
  if (value.symbols !== undefined) {
    if (
      typeof value.symbols !== "object" ||
      value.symbols === null ||
      Array.isArray(value.symbols)
    ) {
      throw invalid("scope.symbols must be an object of scope#name to declared shape");
    }
    const entries = Object.entries(value.symbols as Record<string, unknown>);
    if (entries.length > PILOT_INTENT_LIMITS.maxScopeEntries) {
      throw invalid(
        `scope.symbols accepts at most ${String(PILOT_INTENT_LIMITS.maxScopeEntries)} entries`,
      );
    }
    for (const [key, shape] of entries) {
      if (!SYMBOL_KEY.test(key)) {
        /*
         * The scope half is mandatory. A bare name would reserve every local
         * variable of that name across the whole project, which is exactly the
         * over-broad claim the product rules refuse.
         */
        throw invalid(
          `scope.symbols keys must be "<module or contract scope>#<name>", so a shared field is ` +
            `distinguishable from a local of the same name: ${key}`,
        );
      }
      if (typeof shape !== "string" || shape.trim() === "") {
        throw invalid(`scope.symbols["${key}"] must be a non-empty declared shape`);
      }
      if (shape.length > PILOT_INTENT_LIMITS.maxSymbolShapeChars) {
        throw invalid(
          `scope.symbols["${key}"] exceeds ${String(PILOT_INTENT_LIMITS.maxSymbolShapeChars)} characters`,
        );
      }
      symbols[key] = shape.trim();
    }
  }

  return {
    paths: unique(paths),
    components: unique(components),
    contracts: unique(contracts),
    symbols: Object.fromEntries(Object.entries(symbols).toSorted(([a], [b]) => (a < b ? -1 : 1))),
  };
}
