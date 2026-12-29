import type { Pool, PoolClient } from "pg";
import { notFound } from "../pilot/errors.js";
import { effectiveProjectSettings, type ProjectSettings } from "./settings.js";

/**
 * The one authorization check of the company dashboard (docs/company-dashboard/SPEC.md §5).
 * `resolveAccess` reads who the actor is in one project; `can` decides every action from that
 * alone. Routes never check a role inline.
 */

export type ProjectRole = "pm" | "engineer" | "viewer";
export type CompanyRole = "admin" | "member";

export type Actor =
  | {
      readonly kind: "user";
      readonly userId: string;
      readonly isOperator: boolean;
      readonly sessionId: string;
    }
  | {
      readonly kind: "device";
      readonly userId: string;
      readonly deviceId: string;
      readonly projectId: string;
    };

export interface Access {
  readonly actor: Actor;
  readonly organizationId: string;
  readonly projectId: string;
  readonly companyRole: CompanyRole | null;
  readonly projectRole: ProjectRole | null;
  /** The designated approver, and still a PM or engineer of the project. */
  readonly isApprover: boolean;
  readonly settings: ProjectSettings;
}

export type Action =
  | "project.read"
  | "project.search"
  | "draft.write.requirements"
  | "draft.write.technical"
  | "draft.submit"
  | "approval.request"
  | "approval.decide"
  | "share.write"
  | "thread.write"
  | "room.create"
  | "room.close"
  | "room.release"
  | "room.join"
  | "check.output"
  | "members.manage.engineers"
  | "members.manage.pms"
  | "approver.appoint"
  | "settings.project.write";

/** Stored project authority to the role the dashboard names. */
export function roleOf(authority: string | null): ProjectRole | null {
  if (authority === "pm") return "pm";
  if (authority === "member") return "engineer";
  if (authority === "viewer") return "viewer";
  return null;
}

export function can(access: Access, action: Action): boolean {
  const { actor, projectRole: role, companyRole, settings } = access;
  const human = actor.kind === "user";
  const contributor = role === "pm" || role === "engineer";
  // Fixed rule: a viewer never gets a configurable write, whatever a setting lists.
  const configured = (list: readonly string[]) =>
    contributor && role !== null && list.includes(role);

  switch (action) {
    case "project.read":
    case "project.search":
      return role !== null;
    case "draft.write.requirements":
      return role === "pm" || (contributor && access.isApprover);
    case "draft.write.technical":
    case "draft.submit":
    case "approval.request":
      return contributor;
    case "approval.decide":
      return human && contributor && access.isApprover;
    case "share.write":
      return configured(settings.sharing.roles);
    case "thread.write":
      return human && contributor;
    case "room.create":
      return configured(settings.rooms.create) && (human || settings.rooms.sessionsMayCreate);
    case "room.close":
      return human && configured(settings.rooms.close);
    case "room.release":
      // HD-C (decided 2026-09-24): a PM, in the dashboard; no setting widens it.
      return human && role === "pm";
    case "check.output":
      // What a check printed, shown to a person. A session gets it from `status`, labelled.
      return human && contributor;
    case "room.join":
      return configured(settings.rooms.join);
    case "members.manage.engineers":
    case "settings.project.write":
      return human && (companyRole === "admin" || role === "pm");
    case "members.manage.pms":
    case "approver.appoint":
      return human && companyRole === "admin";
  }
}

type Queryable = Pick<Pool | PoolClient, "query">;

/**
 * Who `actor` is in `projectId`, read in one statement. NOT_FOUND when the actor may not know
 * the project exists: neither a company member nor a project member, a device bound to another
 * project, or the operator without a membership. A company admin who is not a project member
 * gets an Access with no project role: they manage, and read nothing (D5).
 */
export async function resolveAccess(
  db: Queryable,
  actor: Actor,
  projectId: string,
): Promise<Access> {
  if (actor.kind === "device" && actor.projectId !== projectId) throw notFound("no such project");
  const res = await db.query<{
    organization_id: string;
    company_role: CompanyRole | null;
    authority: string | null;
    lead_user_id: string | null;
    settings: unknown;
    company_settings: unknown;
  }>(
    `SELECT p.organization_id, cm.role AS company_role, m.authority, l.lead_user_id, s.settings,
            cs.settings AS company_settings
       FROM pilot_projects p
       LEFT JOIN pilot_company_members cm ON cm.organization_id = p.organization_id AND cm.user_id = $2
       LEFT JOIN pilot_memberships m ON m.project_id = p.id AND m.user_id = $2
       LEFT JOIN collab_project_leads l ON l.pilot_project_id = p.id
       LEFT JOIN pilot_settings s ON s.scope = 'project' AND s.scope_id = p.id
       LEFT JOIN pilot_settings cs ON cs.scope = 'company' AND cs.scope_id = p.organization_id
      WHERE p.id = $1`,
    [projectId, actor.userId],
  );
  const row = res.rows[0];
  const projectRole = roleOf(row?.authority ?? null);
  if (row === undefined || (row.company_role === null && projectRole === null)) {
    throw notFound("no such project");
  }
  return {
    actor,
    organizationId: row.organization_id,
    projectId,
    companyRole: row.company_role,
    projectRole,
    isApprover:
      row.lead_user_id === actor.userId && (projectRole === "pm" || projectRole === "engineer"),
    settings: effectiveProjectSettings(row.company_settings, row.settings),
  };
}
