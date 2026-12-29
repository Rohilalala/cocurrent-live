import type { FastifyInstance } from "fastify";
import { readable, visible, type ConfiguredCheck, type RoomChecks } from "../collab/checks.js";
import { approveConfiguredCheck, readApprovedSpec } from "../collab/spec.js";
import { PilotError } from "../pilot/errors.js";
import { bodyObject, ok, recordActivity, rejectUnknown, type PilotDeps } from "../pilot/routes.js";
import { can } from "./access.js";
import { currentRevision } from "./drafts.js";
import { actorLabel, requireDashboard, requireDecider } from "./review.js";
import { approverOf, people, projectAccess, specError } from "./routes.js";

/**
 * A project's check (SPEC.md "Checks"). What it is comes from the operator's checks file through
 * `RoomChecks`; whether it may be used is one approval by the project's approver, in the
 * dashboard, with a password, bound to the digest shown. Every member reads it, in the dashboard.
 */

export type CheckState = "not_configured" | "not_approved" | "approved" | "changed";

type Queryable = { query: PilotDeps["pool"]["query"] };

export interface Approval {
  readonly state: CheckState;
  /** The approved row for the configured digest, when `state` is approved. */
  readonly profileId: string | null;
  /** The newest approval of this project: the configured one, or what it was before. */
  readonly latest: { readonly by: string; readonly at: Date } | null;
}

export async function approvalOf(
  db: Queryable,
  projectId: string,
  configured: ConfiguredCheck | undefined,
): Promise<Approval> {
  const res = await db.query<{
    id: string;
    profile_digest: string;
    approved_by_user: string;
    approved_at: Date;
  }>(
    `SELECT id, profile_digest, approved_by_user, approved_at FROM collab_check_profiles
      WHERE pilot_project_id = $1 AND state = 'approved' ORDER BY approved_at DESC, id`,
    [projectId],
  );
  const match = res.rows.find((r) => r.profile_digest === configured?.digest);
  const row = match ?? res.rows[0];
  return {
    state:
      configured === undefined
        ? "not_configured"
        : match !== undefined
          ? "approved"
          : row === undefined
            ? "not_approved"
            : "changed",
    profileId: match?.id ?? null,
    latest: row === undefined ? null : { by: row.approved_by_user, at: row.approved_at },
  };
}

/** What is wrong with a listed file, when it keeps the check from being approved or run. */
const FILE_PROBLEMS = {
  mismatch: ["HARNESS_CHANGED", "no longer matches its recorded hash"],
  missing: ["HARNESS_CHANGED", "is not a file in the harness folder"],
  unreadable: ["HARNESS_CHANGED", "cannot be read by the server"],
  credential: [
    "HARNESS_CREDENTIAL",
    "holds what looks like a credential; the operator needs to take it out",
  ],
} as const;

/** Why this configured check cannot be approved as it is; [] when it can. */
async function problemsOf(checks: RoomChecks, projectId: string) {
  const { files, folder } = await checks.harness(projectId);
  const problems: { code: "HARNESS_CHANGED" | "HARNESS_CREDENTIAL"; detail: string }[] = [];
  for (const f of files) {
    if (f.note === null || f.note === "binary" || f.note === "too_large") continue;
    const [code, words] = FILE_PROBLEMS[f.note];
    problems.push({ code, detail: `${visible(f.path)} ${words}` });
  }
  if (folder !== null) problems.push({ code: "HARNESS_CHANGED", detail: folder });
  return { files, problems };
}

export function registerCheckRoutes(app: FastifyInstance, deps: PilotDeps): void {
  const { pool } = deps;
  const checksNow = () => deps.collab?.verification?.checks;

  app.get<{ Params: { projectId: string } }>("/projects/:projectId/checks", async (req, reply) => {
    const access = await projectAccess(deps, req, req.params.projectId, "project.read");
    requireDashboard(access);
    const checks = checksNow();
    const configured = checks?.configured(access.projectId);
    const approval = await approvalOf(pool, access.projectId, configured);
    const approver = await approverOf(pool, access.projectId);
    let check = null;
    if (checks !== undefined && configured !== undefined) {
      const { files, problems } = await problemsOf(checks, access.projectId);
      const revision = await currentRevision(pool, access.projectId);
      const spec = revision === 0 ? null : await readApprovedSpec(pool, access.projectId, revision);
      const nodes = new Map(spec?.graph.nodes.map((n) => [n.id, n]) ?? []);
      /** What an acceptance id means in the approved context. */
      const covers = (id: string) => {
        const node = nodes.get(id);
        if (node?.kind !== "acceptance") return { id: visible(id), title: null, requirements: [] };
        return {
          id: visible(id),
          title: readable(node.title),
          requirements:
            spec?.graph.edges
              .filter((e) => e.type === "accepted_by" && e.to === id)
              .flatMap((e) => nodes.get(e.from) ?? [])
              .map((n) => readable(n.title)) ?? [],
        };
      };
      check = {
        digest: configured.digest,
        profileId: visible(configured.profile.profileId),
        image: visible(configured.imageRef),
        baselineRef: configured.baselineRef,
        commands: configured.profile.commands.map((c) => ({
          checkId: visible(c.checkId),
          command: visible([c.executable, ...c.argv].join(" ")),
          covers: c.acceptanceIds.map(covers),
        })),
        limits: configured.profile.limits,
        files: files.map((f) => ({ ...f, path: visible(f.path) })),
        problems: problems.map((p) => p.detail),
      };
    }
    const who = await people(pool, approval.latest === null ? [] : [approval.latest.by], true);
    return ok(reply, {
      state: approval.state,
      approver: approver?.name ?? null,
      youApprove: can(access, "approval.decide"),
      canApprove:
        can(access, "approval.decide") &&
        check !== null &&
        check.problems.length === 0 &&
        approval.state !== "approved",
      approval:
        approval.latest === null
          ? null
          : { by: who.get(approval.latest.by)?.name ?? null, at: approval.latest.at },
      check,
    });
  });

  /** What a room may start from: asked only by whoever may open or set up one. */
  app.get<{ Params: { projectId: string } }>(
    "/projects/:projectId/checks/commits",
    async (req, reply) => {
      const access = await projectAccess(deps, req, req.params.projectId, "room.create");
      requireDashboard(access);
      return ok(reply, { commits: (await checksNow()?.commits(access.projectId)) ?? [] });
    },
  );

  app.post<{ Params: { projectId: string } }>(
    "/projects/:projectId/checks/approve",
    async (req, reply) => {
      const access = await projectAccess(deps, req, req.params.projectId, "project.read", true);
      const body = bodyObject(req);
      rejectUnknown(body, ["expectedDigest", "password"]);
      const userId = await requireDecider(pool, access, body.password);
      const checks = checksNow();
      const configured = checks?.configured(access.projectId);
      if (checks === undefined || configured === undefined) {
        throw new PilotError("CONFLICT", "no check is configured for this project", [
          "CHECKS_NOT_CONFIGURED",
        ]);
      }
      if (body.expectedDigest !== configured.digest) {
        throw new PilotError("CONFLICT", "this is not the check you reviewed", ["DIGEST_MISMATCH"]);
      }
      const { problems } = await problemsOf(checks, access.projectId);
      const [first] = problems;
      if (first !== undefined) {
        throw new PilotError("CONFLICT", "the check cannot be approved as it is", [
          first.code,
          ...problems.map((p) => p.detail),
        ]);
      }
      const result = await approveConfiguredCheck(
        pool,
        { kind: "user", userId },
        { pilotProjectId: access.projectId, profile: configured.profile },
      ).catch((cause: unknown) => {
        throw specError(cause);
      });
      if (!result.replayed) {
        await recordActivity(pool, {
          projectId: access.projectId,
          action: "check_profile.approved",
          actorKind: "user",
          actorId: userId,
          actorLabel: await actorLabel(pool, access),
          subjectRef: `check:${result.profileDigest}`,
          detail: {
            profileDigest: result.profileDigest,
            image: configured.profile.runnerImageDigest,
          },
        });
      }
      return ok(reply, { profileDigest: result.profileDigest, replayed: result.replayed });
    },
  );
}
