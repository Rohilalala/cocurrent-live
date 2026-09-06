/**
 * Bounded execution-driver boundary.
 *
 * A driver consumes ONLY a successfully prepared input. It never receives a
 * failed preparation, and a driver's exit code is NOT check evidence: local
 * process lifecycle is never mapped into shared passed/failed coverage. That
 * mapping belongs to analysis, not here.
 *
 * The production driver is deliberately unavailable: the approved container
 * inputs (image identity, profile argv and timeout, mount roles, resource
 * limits) are undecided, so it reports setup_required instead of pretending.
 */
import type { PreparedInput } from './prepare-input.ts';
import { recheckAtExecutionBoundary } from './prepare-input.ts';

export type ExecutionAvailability = 'available' | 'setup_required';

export interface ExecutionRequirement {
  readonly key: string;
  readonly detail: string;
}

export interface ExecutionOutcome {
  readonly availability: ExecutionAvailability;
  /** Present only when availability is setup_required. */
  readonly missing: readonly ExecutionRequirement[];
  /** Driver-reported facts. NEVER a candidate verdict. */
  readonly driver: {
    readonly name: string;
    readonly started: boolean;
    readonly exitCode: number | null;
    readonly signal: string | null;
  } | null;
  /** The selection this outcome belongs to, carried through unchanged. */
  readonly selection: PreparedInput['selection'];
}

export interface ExecutionDriver {
  readonly name: string;
  /** Report availability without side effects. */
  readonly probe: () => { availability: ExecutionAvailability; missing: readonly ExecutionRequirement[] };
  /** Only invoked when probe() reports available. */
  readonly run: (prepared: PreparedInput) => {
    started: boolean; exitCode: number | null; signal: string | null;
  };
}

/**
 * The requirements that are genuinely undecided today. Each is a shared
 * decision, not something this runner may choose for itself.
 */
export const UNRESOLVED_CONTAINER_REQUIREMENTS: readonly ExecutionRequirement[] = Object.freeze([
  Object.freeze({ key: 'image.platformManifestDigest', detail: 'approved per-platform registry manifest digest and architecture; the observed containerd daemon reports an OCI index for .Id, which is not a config digest' }),
  Object.freeze({ key: 'profile.argvAndTimeout', detail: 'approved check argv and timeout; the sample profile says pnpm test:integration while the trusted harness is a node invocation' }),
  Object.freeze({ key: 'mounts.roles', detail: 'candidate and trusted mount roles, with the trusted tree read-only and separate' }),
  Object.freeze({ key: 'runtime.isolation', detail: 'non-root UID, network=none, read-only root filesystem, dropped capabilities, no-new-privileges' }),
  Object.freeze({ key: 'runtime.limits', detail: 'CPU, memory and PID limits plus bounded writable scratch' }),
  Object.freeze({ key: 'lifecycle.cancellation', detail: 'container cancellation and removal identity; killing a Docker CLI is not cancelling a container' }),
  Object.freeze({ key: 'fixture.rollupSemantics', detail: 'whole-tree fixtureDigest semantics remain undecided; per-file digests are not that rollup' }),
]);

/** The default production driver. It runs nothing and says so. */
export const unavailableContainerDriver: ExecutionDriver = Object.freeze({
  name: 'container:unconfigured',
  // The return type is annotated so the literal does not widen to `string`;
  // without it the driver silently fails to satisfy ExecutionDriver.
  probe: (): { availability: ExecutionAvailability; missing: readonly ExecutionRequirement[] } =>
    ({ availability: 'setup_required', missing: UNRESOLVED_CONTAINER_REQUIREMENTS }),
  run: () => {
    throw new Error('unavailableContainerDriver must never be invoked; probe() reports setup_required');
  },
});

/**
 * Drive one prepared input.
 *
 * The trusted inventory is rechecked at the execution boundary first, so a
 * trusted tree that changed after preparation stops the flow before any driver
 * is reached. A driver that is not available is never invoked.
 */
export function executePrepared(
  prepared: PreparedInput,
  driver: ExecutionDriver = unavailableContainerDriver,
): ExecutionOutcome {
  recheckAtExecutionBoundary(prepared);

  const probed = driver.probe();
  if (probed.availability !== 'available') {
    return Object.freeze({
      availability: 'setup_required',
      missing: Object.freeze([...probed.missing]),
      driver: null,
      selection: prepared.selection,
    });
  }

  const facts = driver.run(prepared);
  return Object.freeze({
    availability: 'available',
    missing: Object.freeze([]),
    // Recorded as DRIVER FACTS. An exit code here is not a check result and
    // must never be mapped into shared candidate coverage.
    driver: Object.freeze({ name: driver.name, ...facts }),
    selection: prepared.selection,
  });
}
