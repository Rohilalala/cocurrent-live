import {
  CheckmarkBadge01Icon,
  Mail01Icon,
  UserAdd01Icon,
  UserGroupIcon,
} from "@hugeicons/core-free-icons";
import { useCallback, useState, type FormEvent } from "react";
import { api } from "../api.js";
import { day, plural } from "../format.js";
import { useProject, useSession } from "../session.js";
import { PageHead } from "../shell/Header.js";
import type {
  AccessRequest,
  ApproverView,
  Authority,
  Company,
  CompanyMember,
  ProjectMember,
} from "../types.js";
import { useAction, useApi, type Load } from "../useApi.js";
import { Dialog } from "../ui/Dialog.js";
import { Icon } from "../ui/Icon.js";
import { initials } from "../ui/Marks.js";
import { SectionHead } from "../ui/Section.js";
import { Empty, ErrorState, FormError, Loading, problem } from "../ui/States.js";
import { ROLE_LABEL, authorityRole } from "./Pick.js";

const AUTHORITIES: readonly Authority[] = ["pm", "member", "viewer"];

/**
 * A project's people, the requests to join it and its approver. PMs manage engineers and viewers;
 * company admins manage everyone, make PMs and appoint the approver (D3, D12). The server decides
 * every change; the page only offers what the caller's role allows.
 */
export function Members({ projectId, company }: { projectId: string; company: Company }) {
  const project = useProject(projectId);
  const isAdmin = company.role === "admin";
  const canManage = isAdmin || project?.role === "pm";
  const members = useApi<ProjectMember[]>(`/projects/${projectId}/members`);
  const approver = useApi<ApproverView>(`/projects/${projectId}/approver`);
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<ProjectMember | null>(null);
  const { refresh } = useSession();
  // Any change here may be to the caller's own role or approver flag, which /me carries.
  const reload = () => {
    members.reload();
    approver.reload();
    void refresh();
  };

  return (
    <>
      <PageHead
        title="Members"
        description="Who works on this project, and what each person may do in it."
        actions={
          canManage && (
            <button className="btn-dark caps" onClick={() => setAdding(true)}>
              Add member <Icon icon={UserAdd01Icon} size={15} />
            </button>
          )
        }
      />
      <div className="page-body">
        {canManage && <Requests projectId={projectId} onDecided={members.reload} />}
        <SectionHead
          icon={UserGroupIcon}
          aside={
            members.state === "ready" ? plural(members.data.length, "person", "people") : undefined
          }
        >
          People
        </SectionHead>
        {members.state === "loading" && <Loading />}
        {members.state === "error" && <ErrorState error={members.error} onRetry={members.reload} />}
        {members.state === "ready" && (
          <section className="card">
            <ul className="rows">
              {members.data.map((m) => {
                const editable = isAdmin || (project?.role === "pm" && m.authority !== "pm");
                return (
                  <li key={m.memberId} className="row static">
                    <span className="avatar" aria-hidden="true">
                      {initials(m.displayName)}
                    </span>
                    <span className="row-main">
                      <span className="row-title">{m.displayName}</span>
                      <span className="row-sub">
                        <span className="mono">{m.username}</span>, works on {m.taskRole}
                      </span>
                    </span>
                    <span className="kind">{ROLE_LABEL[authorityRole(m.authority)]}</span>
                    {editable && (
                      <button
                        className="btn-line caps"
                        aria-label={`Edit ${m.displayName}`}
                        onClick={() => setEditing(m)}
                      >
                        Edit
                      </button>
                    )}
                  </li>
                );
              })}
            </ul>
          </section>
        )}
        <Approver
          projectId={projectId}
          load={approver}
          canAppoint={isAdmin}
          members={members.state === "ready" ? members.data : []}
        />
      </div>
      {adding && (
        <AddMember
          projectId={projectId}
          company={company}
          isAdmin={isAdmin}
          present={members.state === "ready" ? members.data.map((m) => m.userId) : []}
          onClose={() => setAdding(false)}
          onDone={() => {
            setAdding(false);
            members.reload();
          }}
        />
      )}
      {editing !== null && (
        <EditMember
          projectId={projectId}
          member={editing}
          isAdmin={isAdmin}
          onClose={() => setEditing(null)}
          onDone={() => {
            setEditing(null);
            reload();
          }}
        />
      )}
    </>
  );
}

export function Requests({ projectId, onDecided }: { projectId: string; onDecided: () => void }) {
  const load = useApi<{ requests: AccessRequest[] }>(`/projects/${projectId}/access-requests`);
  const [approving, setApproving] = useState<AccessRequest | null>(null);
  const decline = useAction(
    useCallback(
      (id: string) =>
        api(`/projects/${projectId}/access-requests/${id}/decline`, { method: "POST", body: {} }),
      [projectId],
    ),
  );
  // A failed read is said, never shown as "no requests".
  if (load.state === "error") {
    return (
      <>
        <SectionHead icon={Mail01Icon}>Asking to join</SectionHead>
        <section className="card">
          <ErrorState error={load.error} onRetry={load.reload} />
        </section>
      </>
    );
  }
  if (load.state !== "ready" || load.data.requests.length === 0) return null;
  return (
    <>
      <SectionHead icon={Mail01Icon} aside={plural(load.data.requests.length, "request")}>
        Asking to join
      </SectionHead>
      <section className="card">
        <ul className="rows">
          {load.data.requests.map((r) => (
            <li key={r.id} className="row static">
              <span className="avatar" aria-hidden="true">
                {initials(r.user.name)}
              </span>
              <span className="row-main">
                <span className="row-title">
                  {r.user.name} asks to join as {ROLE_LABEL[r.role].toLowerCase()}
                </span>
                <span className="row-sub wrap">
                  {r.message ?? "No message."} Asked {day(r.at)}.
                </span>
              </span>
              <button
                className="btn-line caps"
                aria-label={`Decline ${r.user.name}`}
                disabled={decline.busy}
                onClick={() =>
                  void decline.run(r.id).then((done) => {
                    if (done !== undefined) load.reload();
                  })
                }
              >
                Decline
              </button>
              <button
                className="btn-dark caps"
                aria-label={`Approve ${r.user.name}`}
                onClick={() => setApproving(r)}
              >
                Approve
              </button>
            </li>
          ))}
        </ul>
        {decline.error !== null && (
          <p className="error-text pad-all" role="alert">
            {problem(decline.error)}
          </p>
        )}
      </section>
      {approving !== null && (
        <ApproveRequest
          projectId={projectId}
          request={approving}
          onClose={() => setApproving(null)}
          onDone={() => {
            setApproving(null);
            load.reload();
            onDecided();
          }}
        />
      )}
    </>
  );
}

function ApproveRequest({
  projectId,
  request,
  onClose,
  onDone,
}: {
  projectId: string;
  request: AccessRequest;
  onClose: () => void;
  onDone: () => void;
}) {
  const [taskRole, setTaskRole] = useState("");
  const approve = useAction(
    useCallback(
      (role: string) =>
        api(`/projects/${projectId}/access-requests/${request.id}/approve`, {
          method: "POST",
          body: { taskRole: role },
        }),
      [projectId, request.id],
    ),
  );
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if ((await approve.run(taskRole.trim())) !== undefined) onDone();
  };
  return (
    <Dialog open title={`Add ${request.user.name}`} onClose={onClose}>
      <form className="stack" onSubmit={submit}>
        <p className="hint">
          They join as {ROLE_LABEL[request.role].toLowerCase()}. Their work area decides which
          role-specific context their sessions receive.
        </p>
        <TaskRoleField value={taskRole} onChange={setTaskRole} />
        <FormError error={approve.error} />
        <div className="modal-actions">
          <button className="btn-line caps" type="button" onClick={onClose}>
            Cancel
          </button>
          <button className="btn-dark caps" type="submit" disabled={approve.busy}>
            Approve request
          </button>
        </div>
      </form>
    </Dialog>
  );
}

function TaskRoleField({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  return (
    <div className="field">
      <label htmlFor="task-role">Work area</label>
      <input
        id="task-role"
        className="input"
        required
        maxLength={64}
        pattern="[A-Za-z0-9][A-Za-z0-9 _\-]*"
        title="Letters, digits, spaces, dashes and underscores, starting with a letter or digit"
        placeholder="backend, mobile, design"
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
    </div>
  );
}

function AddMember({
  projectId,
  company,
  isAdmin,
  present,
  onClose,
  onDone,
}: {
  projectId: string;
  company: Company;
  isAdmin: boolean;
  present: readonly string[];
  onClose: () => void;
  onDone: () => void;
}) {
  const people = useApi<{ members: CompanyMember[] }>(`/companies/${company.id}/members`);
  const [userId, setUserId] = useState("");
  const [authority, setAuthority] = useState<Authority>("member");
  const [taskRole, setTaskRole] = useState("");
  const add = useAction(
    useCallback(
      (body: { userId: string; authority: Authority; taskRole: string }) =>
        api(`/projects/${projectId}/members`, { method: "POST", body }),
      [projectId],
    ),
  );
  const candidates =
    people.state === "ready" ? people.data.members.filter((m) => !present.includes(m.user.id)) : [];
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if ((await add.run({ userId, authority, taskRole: taskRole.trim() })) !== undefined) onDone();
  };
  return (
    <Dialog open title="Add member" onClose={onClose}>
      {people.state === "loading" && <Loading />}
      {people.state === "error" && <ErrorState error={people.error} onRetry={people.reload} />}
      {people.state === "ready" && candidates.length === 0 && (
        <Empty title="Everyone is already here">
          Everyone in {company.name} is a member of this project.
          {isAdmin ? " Add people to the company from People and teams first." : ""}
        </Empty>
      )}
      {candidates.length > 0 && (
        <form className="stack" onSubmit={submit}>
          <div className="field">
            <label htmlFor="add-person">Person</label>
            <select
              id="add-person"
              className="input"
              required
              value={userId}
              onChange={(e) => setUserId(e.target.value)}
            >
              <option value="" disabled>
                Choose someone from {company.name}
              </option>
              {candidates.map((m) => (
                <option key={m.user.id} value={m.user.id}>
                  {m.user.name} ({m.user.username})
                </option>
              ))}
            </select>
          </div>
          <div className="grid-2">
            <div className="field">
              <label htmlFor="add-role">Role</label>
              <select
                id="add-role"
                className="input"
                value={authority}
                onChange={(e) => setAuthority(e.target.value as Authority)}
              >
                {AUTHORITIES.filter((a) => isAdmin || a !== "pm").map((a) => (
                  <option key={a} value={a}>
                    {ROLE_LABEL[authorityRole(a)]}
                  </option>
                ))}
              </select>
            </div>
            <TaskRoleField value={taskRole} onChange={setTaskRole} />
          </div>
          <FormError error={add.error} />
          <div className="modal-actions">
            <button className="btn-line caps" type="button" onClick={onClose}>
              Cancel
            </button>
            <button className="btn-dark caps" type="submit" disabled={add.busy}>
              Add member
            </button>
          </div>
        </form>
      )}
    </Dialog>
  );
}

function EditMember({
  projectId,
  member,
  isAdmin,
  onClose,
  onDone,
}: {
  projectId: string;
  member: ProjectMember;
  isAdmin: boolean;
  onClose: () => void;
  onDone: () => void;
}) {
  const [authority, setAuthority] = useState<Authority>(member.authority);
  const [taskRole, setTaskRole] = useState(member.taskRole);
  const [removing, setRemoving] = useState(false);
  const url = `/projects/${projectId}/members/${member.memberId}`;
  const save = useAction(
    useCallback(
      (body: { authority?: Authority; taskRole?: string }) => api(url, { method: "PATCH", body }),
      [url],
    ),
  );
  const remove = useAction(useCallback(() => api(url, { method: "DELETE" }), [url]));
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const body = {
      ...(authority === member.authority ? {} : { authority }),
      ...(taskRole.trim() === member.taskRole ? {} : { taskRole: taskRole.trim() }),
    };
    if (Object.keys(body).length === 0) return onClose();
    if ((await save.run(body)) !== undefined) onDone();
  };
  return (
    <Dialog open title={member.displayName} onClose={onClose}>
      {!removing ? (
        <form className="stack" onSubmit={submit}>
          <div className="grid-2">
            <div className="field">
              <label htmlFor="edit-role">Role</label>
              <select
                id="edit-role"
                className="input"
                value={authority}
                onChange={(e) => setAuthority(e.target.value as Authority)}
              >
                {AUTHORITIES.filter((a) => isAdmin || a !== "pm").map((a) => (
                  <option key={a} value={a}>
                    {ROLE_LABEL[authorityRole(a)]}
                  </option>
                ))}
              </select>
            </div>
            <TaskRoleField value={taskRole} onChange={setTaskRole} />
          </div>
          {authority === "viewer" && member.authority !== "viewer" && (
            <p className="hint">
              A viewer reads only. If {member.displayName} is the approver, the project will have no
              approver until a company admin appoints one.
            </p>
          )}
          <FormError error={save.error} />
          <div className="modal-actions spread">
            <button
              className="btn-line caps danger"
              type="button"
              onClick={() => setRemoving(true)}
            >
              Remove from project
            </button>
            <button className="btn-line caps" type="button" onClick={onClose}>
              Cancel
            </button>
            <button className="btn-dark caps" type="submit" disabled={save.busy}>
              Save
            </button>
          </div>
        </form>
      ) : (
        <div className="stack">
          <p className="hint">
            {member.displayName} loses access to this project at once, and their paired devices stop
            working here. What they did stays in the project's history, and adding them again
            restores the same membership.
          </p>
          <FormError error={remove.error} />
          <div className="modal-actions">
            <button className="btn-line caps" type="button" onClick={() => setRemoving(false)}>
              Keep
            </button>
            <button
              className="btn-dark caps danger"
              disabled={remove.busy}
              onClick={() =>
                void remove.run().then((done) => {
                  if (done !== undefined) onDone();
                })
              }
            >
              Remove {member.displayName}
            </button>
          </div>
        </div>
      )}
    </Dialog>
  );
}

const REASON: Record<string, string> = {
  appointed: "appointed",
  replaced: "took over",
  cleared: "cleared",
};

function Approver({
  projectId,
  load,
  canAppoint,
  members,
}: {
  projectId: string;
  load: Load<ApproverView> & { reload: () => void };
  canAppoint: boolean;
  members: readonly ProjectMember[];
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <SectionHead
        icon={CheckmarkBadge01Icon}
        aside={
          canAppoint && load.state === "ready" ? (
            <button className="btn-line caps" onClick={() => setOpen(true)}>
              {load.data.approver === null ? "Appoint" : "Change"}
            </button>
          ) : undefined
        }
      >
        Approver
      </SectionHead>
      {load.state === "loading" && <Loading />}
      {load.state === "error" && <ErrorState error={load.error} onRetry={load.reload} />}
      {load.state === "ready" && (
        <section className="card">
          <div className="item">
            <div>
              <div className="item-title">{load.data.approver?.name ?? "No approver"}</div>
              <div className="item-sub">
                {load.data.approver === null
                  ? "Nothing in this project can be approved until a company admin appoints an approver."
                  : "The only person who approves changes to this project's context, in the dashboard, with their password."}
              </div>
            </div>
          </div>
          {load.data.history.length > 0 && (
            <ul className="rows history">
              {load.data.history.slice(0, 5).map((h, i) => (
                <li key={i} className="row static">
                  <span className="row-sub wrap">
                    {h.reason === "cleared"
                      ? `${h.previous?.name ?? "The approver"} stopped being the approver${h.by === null ? " when their role changed" : ` (${h.by.name})`}`
                      : `${h.approver?.name ?? "Someone"} ${REASON[h.reason] ?? h.reason}${h.by === null ? "" : ` by ${h.by.name}`}`}
                  </span>
                  <span className="row-id">{day(h.at)}</span>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
      {open && (
        <Appoint
          projectId={projectId}
          current={load.state === "ready" ? (load.data.approver?.id ?? null) : null}
          members={members.filter((m) => m.authority !== "viewer")}
          onClose={() => setOpen(false)}
          onDone={() => {
            setOpen(false);
            load.reload();
          }}
        />
      )}
    </>
  );
}

function Appoint({
  projectId,
  current,
  members,
  onClose,
  onDone,
}: {
  projectId: string;
  current: string | null;
  members: readonly ProjectMember[];
  onClose: () => void;
  onDone: () => void;
}) {
  const [userId, setUserId] = useState(current ?? "");
  const appoint = useAction(
    useCallback(
      (id: string | null) =>
        api(`/projects/${projectId}/approver`, { method: "PUT", body: { userId: id } }),
      [projectId],
    ),
  );
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if ((await appoint.run(userId === "" ? null : userId)) !== undefined) onDone();
  };
  return (
    <Dialog open title="Approver" onClose={onClose}>
      <form className="stack" onSubmit={submit}>
        <p className="hint">
          One PM or engineer approves this project's context. Viewers can't hold the role.
        </p>
        <div className="field">
          <label htmlFor="approver">Approver</label>
          <select
            id="approver"
            className="input"
            value={userId}
            onChange={(e) => setUserId(e.target.value)}
          >
            <option value="">No approver</option>
            {members.map((m) => (
              <option key={m.userId} value={m.userId}>
                {m.displayName} ({ROLE_LABEL[authorityRole(m.authority)]})
              </option>
            ))}
          </select>
        </div>
        <FormError error={appoint.error} />
        <div className="modal-actions">
          <button className="btn-line caps" type="button" onClick={onClose}>
            Cancel
          </button>
          <button className="btn-dark caps" type="submit" disabled={appoint.busy}>
            Save
          </button>
        </div>
      </form>
    </Dialog>
  );
}
