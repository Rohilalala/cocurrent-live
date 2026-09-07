/**
 * ISOLATED DEMO FIXTURES — not records, not production data.
 *
 * Loaded only when the URL carries ?fixtures=on, and every screen that renders
 * them shows a persistent "demo fixtures" banner. Nothing here is written,
 * transmitted or persisted. Identifiers are deliberately prefixed `fx.` so a
 * fixture value can never be mistaken for a real record in a screenshot.
 *
 * Native-client detection is deliberately ABSENT from this file. Detection is
 * not implemented anywhere in the repository, so no fixture may make a client
 * look installed, connected, versioned or recently checked — not even in demo
 * mode. Harness cards stay unknown in every mode.
 */

export function projects() {
  return [
    {
      id: "fx.proj.alpha",
      name: "fx-alpha-service",
      version: "v0.0.0-fixture",
      swatch: "#cfe4d4",
      description: "Demo fixture project. Not a real project record.",
      openTasks: 3,
      gitRef: "main@fx00001",
      updatedLabel: "fixture",
      members: ["Fixture One", "Fixture Two"],
      health: "unknown",
    },
    {
      id: "fx.proj.beta",
      name: "fx-beta-service",
      version: "v0.0.0-fixture",
      swatch: "#d9d2ea",
      description: "Demo fixture project. Not a real project record.",
      openTasks: 1,
      gitRef: "main@fx00002",
      updatedLabel: "fixture",
      members: ["Fixture One"],
      health: "unknown",
    },
  ];
}

/** Sessions, keyed on the real six-value binding enum — including context_stale. */
export function sessions() {
  return [
    {
      id: "fx.session.api",
      label: "fx-session-api",
      owner: "Fixture One",
      client: "fixture-client",
      project: "fx-alpha-service",
      task: "fx.task.1",
      device: "fixture-device",
      bindingState: "active",
      specRevision: 1,
      intentRevision: 4,
      setupState: "ready",
    },
    {
      id: "fx.session.ui",
      label: "fx-session-ui",
      owner: "Fixture Two",
      client: "fixture-client",
      project: "fx-alpha-service",
      task: "fx.task.2",
      device: "fixture-device",
      bindingState: "context_stale",
      specRevision: 1,
      intentRevision: 2,
      setupState: "ready",
    },
    {
      id: "fx.session.idle",
      label: "fx-session-spec",
      owner: "Fixture One",
      client: "fixture-client",
      project: "fx-beta-service",
      task: null,
      device: "fixture-device",
      bindingState: "paused",
      specRevision: 1,
      intentRevision: 1,
      setupState: "setup_required",
    },
  ];
}

/** Task workflow records. Workflow state is NOT a candidate status. */
export function tasks() {
  return [
    {
      id: "fx.task.1",
      title: "Fixture task in pending",
      workflow: "pending",
      priority: "P2",
      source: "board",
      project: "fx-alpha-service",
      owner: "Fixture One",
      lastSnapshotLabel: "fixture",
      candidateId: null,
    },
    {
      id: "fx.task.2",
      title: "Fixture task with a stale context",
      workflow: "pending",
      priority: "P1",
      source: "board",
      project: "fx-alpha-service",
      owner: "Fixture Two",
      lastSnapshotLabel: "fixture",
      candidateId: null,
    },
    {
      id: "fx.task.3",
      title: "Fixture task being checked",
      workflow: "running",
      priority: "P1",
      source: "board",
      project: "fx-alpha-service",
      owner: "Fixture One",
      lastSnapshotLabel: "fixture",
      candidateId: "fx.cand.0001",
    },
    {
      id: "fx.task.4",
      title: "Fixture task awaiting review",
      workflow: "review",
      priority: "P2",
      source: "board",
      project: "fx-beta-service",
      owner: "Fixture Two",
      lastSnapshotLabel: "fixture",
      candidateId: "fx.cand.0002",
    },
    {
      id: "fx.task.5",
      title: "Fixture task with a superseded pass",
      workflow: "done",
      priority: "P3",
      source: "board",
      project: "fx-beta-service",
      owner: "Fixture One",
      lastSnapshotLabel: "fixture",
      candidateId: "fx.cand.0003",
    },
    {
      id: "fx.task.6",
      title: "Fixture task blocked on setup",
      workflow: "pending",
      priority: "P3",
      source: "board",
      project: "fx-beta-service",
      owner: "Fixture Two",
      lastSnapshotLabel: "fixture",
      candidateId: "fx.cand.0004",
    },
  ];
}

/**
 * Verification evidence, shaped after ExecutionEvidence / CoverageResult
 * (packages/contracts/src/evidence.ts:221-233, :620-663).
 * `current` distinguishes present evidence from historical/superseded.
 */
export function runs() {
  return [
    {
      candidateDigest: "fx.cand.0001",
      attemptId: "fx.att.a1",
      attemptOrdinal: 1,
      taskId: "fx.task.3",
      taskTitle: "Fixture task being checked",
      status: "checking",
      current: true,
      epochId: "fx.epoch.1",
      specRevision: 1,
      checkProfileDigest: "fx.profile.aaaa",
      executedImageDigest: null,
      snapshotHashes: ["fx.snap.a", "fx.snap.b"],
      startedLabel: "fixture",
      durationLabel: null,
      checks: [],
      includedSessions: ["fx.session.api", "fx.session.ui"],
      excludedSessions: [],
      coverage: null,
    },
    {
      candidateDigest: "fx.cand.0002",
      attemptId: "fx.att.b1",
      attemptOrdinal: 1,
      taskId: "fx.task.4",
      taskTitle: "Fixture task awaiting review",
      status: "failed",
      current: true,
      epochId: "fx.epoch.1",
      specRevision: 1,
      checkProfileDigest: "fx.profile.aaaa",
      executedImageDigest: "fx.image.bbbb",
      snapshotHashes: ["fx.snap.c"],
      startedLabel: "fixture",
      durationLabel: "fixture",
      checks: [{ checkId: "fx.check.one", result: "failed", exitCode: 1 }],
      includedSessions: ["fx.session.api"],
      excludedSessions: ["fx.session.ui"],
      coverage: {
        authority: "profile",
        authorityReason: "A participant was excluded from this candidate.",
        scope: "profile",
        covered: ["fx.ac.one"],
        observedPassedAcceptanceIds: [],
        uncovered: ["fx.ac.two"],
        unmapped: ["fx.ac.three"],
      },
    },
    {
      candidateDigest: "fx.cand.0003",
      attemptId: "fx.att.c1",
      attemptOrdinal: 2,
      taskId: "fx.task.5",
      taskTitle: "Fixture task with a superseded pass",
      status: "superseded",
      current: false,
      supersededBy: "fx.cand.0005",
      epochId: "fx.epoch.1",
      specRevision: 1,
      checkProfileDigest: "fx.profile.aaaa",
      executedImageDigest: "fx.image.bbbb",
      snapshotHashes: ["fx.snap.d"],
      startedLabel: "fixture",
      durationLabel: "fixture",
      checks: [{ checkId: "fx.check.one", result: "passed", exitCode: 0 }],
      includedSessions: ["fx.session.api"],
      excludedSessions: [],
      coverage: {
        authority: "profile",
        authorityReason: "Evidence is historical; a newer snapshot exists.",
        scope: "profile",
        covered: ["fx.ac.one"],
        observedPassedAcceptanceIds: ["fx.ac.one"],
        uncovered: ["fx.ac.two"],
        unmapped: [],
      },
    },
    {
      candidateDigest: "fx.cand.0004",
      attemptId: "fx.att.d1",
      attemptOrdinal: 1,
      taskId: "fx.task.6",
      taskTitle: "Fixture task blocked on setup",
      status: "setup_required",
      current: true,
      epochId: "fx.epoch.1",
      specRevision: 1,
      checkProfileDigest: null,
      executedImageDigest: null,
      snapshotHashes: [],
      startedLabel: "fixture",
      durationLabel: null,
      checks: [],
      includedSessions: [],
      excludedSessions: [],
      setupMissing: ["container runtime", "approved check profile", "runner image digest"],
      coverage: null,
    },
  ];
}

/** Approved-context bundle, shaped after docs/CONTEXT-ENGINE.md:4 and decideCanStart. */
export function contextBundle(sessionId) {
  const stale = sessionId === "fx.session.ui";
  return {
    sessionId,
    taskId: stale ? "fx.task.2" : "fx.task.1",
    canStart: !stale,
    blockedReasons: stale
      ? [
          {
            code: "STALE_CONTEXT",
            message:
              "The approved specification advanced after this context was issued. Refresh before editing.",
          },
        ]
      : [],
    approvedSpecRevision: 1,
    intentRevision: stale ? 2 : 4,
    bundleHash: stale ? "fx.bundle.stale01" : "fx.bundle.fresh01",
    epochId: "fx.epoch.1",
    scope: ["fx/path/one/**"],
    mandatoryIds: ["fx.req.one", "fx.ctr.one", "fx.ac.one"],
    deferredIds: ["fx.req.two"],
    renderedOrder: [
      "goal/task",
      "must requirements",
      "interfaces",
      "constraints/decisions",
      "acceptance/check coverage",
      "prerequisites",
      "live findings",
    ],
    findings: stale
      ? [
          {
            id: "fx.finding.1",
            category: "context",
            severity: "blocking",
            summary: "Context revision is behind the approved specification.",
            affectedIds: ["fx.task.2"],
            paths: [],
          },
        ]
      : [],
  };
}

/** Knowledge, shaped after the earlier reference renders. Citations are fixtures. */
export function knowledge() {
  return {
    briefItems: [
      {
        label: "Open decision",
        text: "Fixture decision record awaiting a lead approval.",
        citations: [1],
      },
      {
        label: "Blocking finding",
        text: "Fixture context revision is behind the approved specification.",
        citations: [2],
      },
      { label: "Coverage", text: "One fixture acceptance criterion is unmapped.", citations: [3] },
    ],
    evidence: [
      {
        n: 1,
        title: "fx-source-decisions.md",
        sourceId: "fx.src.decisions",
        anchor: "#DEC-1",
        sha256: "fx00000000000000",
        state: "available",
      },
      {
        n: 2,
        title: "fx-source-findings.md",
        sourceId: "fx.src.findings",
        anchor: "#FND-1",
        sha256: "fx11111111111111",
        state: "available",
      },
      {
        n: 3,
        title: "fx-source-coverage.md",
        sourceId: "fx.src.coverage",
        anchor: "#COV-1",
        sha256: "fx22222222222222",
        state: "missing",
      },
    ],
  };
}

export function recentActivity() {
  return [
    {
      id: "fx.act.1",
      title: "Fixture activity entry",
      meta: "fixture",
      people: ["Fixture One", "Fixture Two"],
    },
    {
      id: "fx.act.2",
      title: "Second fixture activity entry",
      meta: "fixture",
      people: ["Fixture One"],
    },
  ];
}
