/**
 * Join the runner-owned primitives into one preparation flow:
 *
 *   private assembly (already done by the caller)
 *     -> exact-tree materialization
 *     -> trusted-file inventory verification
 *     -> an immutable local PreparedInput
 *
 * PREPARATORY. This prepares an input; it does not verify, execute or approve
 * anything. A PreparedInput is not evidence, not a passing check and not
 * coverage. There is no aggregate fixtureDigest here: per-file trusted digests
 * are carried verbatim and the rollup remains an undecided shared contract.
 *
 * The selected source identity is preserved end to end, so what was prepared
 * can always be tied back to the exact tree that was selected.
 */
import { verifyTrustedInventory } from './trusted-inventory.ts';
import { materializeTree, MaterializationError } from './materialize-tree.ts';
import type { InventoryEntry, InventoryObservation } from './trusted-inventory.ts';
import type { MaterializationLimits, MaterializedFile } from './materialize-tree.ts';

export interface PrepareRequest {
  /** Identity of the selection this preparation belongs to, carried verbatim. */
  readonly selection: {
    readonly candidateTree: string;
    readonly store: string;
    readonly label: string;
  };
  readonly destinationParent: string;
  readonly destinationName: string;
  readonly limits: MaterializationLimits;
  /** Absolute path of the trusted tree, and the inventory it must satisfy. */
  readonly trustedRoot: string;
  readonly trustedInventory: readonly InventoryEntry[];
}

export interface PreparedInput {
  /** Frozen. A prepared input is a record of what was prepared, not a handle. */
  readonly selection: PrepareRequest['selection'];
  readonly candidateDirectory: string;
  readonly candidateFiles: readonly MaterializedFile[];
  readonly trustedRoot: string;
  /** Per-file trusted digests, verbatim. NOT an aggregate digest. */
  readonly trustedFiles: readonly InventoryEntry[];
  readonly preparedAtMs: number;
}

export type PrepareFailureStage = 'materialize' | 'trusted_inventory';

export class PrepareError extends Error {
  public readonly code: string;
  public readonly stage: PrepareFailureStage;
  /** Set when a materialization left a half-written directory behind. */
  public readonly partialDirectory: string | null;
  public readonly observations: readonly InventoryObservation[];
  constructor(stage: PrepareFailureStage, code: string, message: string, options: {
    partialDirectory?: string | null;
    observations?: readonly InventoryObservation[];
  } = {}) {
    super(message);
    this.name = 'PrepareError';
    this.stage = stage;
    this.code = code;
    this.partialDirectory = options.partialDirectory ?? null;
    this.observations = options.observations ?? [];
  }
}

/**
 * Prepare one input. Any refusal, conflict or partial-directory failure stops
 * the flow; there is no path that reports a prepared input from a failed stage,
 * and no caller-supplied `verified: true` shortcut exists anywhere.
 */
export function prepareInput(request: PrepareRequest): PreparedInput {
  let materialized;
  try {
    materialized = materializeTree({
      store: request.selection.store,
      tree: request.selection.candidateTree,
      destinationParent: request.destinationParent,
      destinationName: request.destinationName,
      limits: request.limits,
    });
  } catch (error) {
    if (error instanceof MaterializationError) {
      throw new PrepareError('materialize', error.code, `materialization refused: ${error.message}`,
        { partialDirectory: error.partialDirectory });
    }
    throw error;
  }

  // The trusted tree is verified independently of the candidate. Verification
  // is performed here, never asserted by a caller.
  const verification = verifyTrustedInventory(request.trustedRoot, request.trustedInventory);
  if (!verification.verified) {
    throw new PrepareError('trusted_inventory', 'trusted_inventory_unverified',
      `trusted inventory did not verify: ${verification.observations.map((o) => `${o.path} (${o.problem})`).join(', ')}`,
      { observations: verification.observations });
  }

  return Object.freeze({
    selection: Object.freeze({ ...request.selection }),
    candidateDirectory: materialized.destination,
    candidateFiles: Object.freeze([...materialized.files]),
    trustedRoot: verification.root,
    trustedFiles: Object.freeze(request.trustedInventory.map((e) => Object.freeze({ ...e }))),
    preparedAtMs: Date.now(),
  });
}

/**
 * Re-verify the trusted inventory at the intended execution boundary.
 *
 * LIMIT, stated rather than implied: two scans bracket a window, they do not
 * close it. Neither this recheck nor a read-only mount prevents another writer
 * on the host from changing the backing tree between or during them. Only
 * storage the runner exclusively owns, or genuinely immutable storage, provides
 * that; this function does not and must not be described as doing so.
 */
export function recheckAtExecutionBoundary(prepared: PreparedInput): void {
  const verification = verifyTrustedInventory(prepared.trustedRoot, prepared.trustedFiles);
  if (!verification.verified) {
    throw new PrepareError('trusted_inventory', 'trusted_inventory_changed',
      'the trusted inventory no longer verifies at the execution boundary: '
      + verification.observations.map((o) => `${o.path} (${o.problem})`).join(', '),
      { observations: verification.observations });
  }
}
