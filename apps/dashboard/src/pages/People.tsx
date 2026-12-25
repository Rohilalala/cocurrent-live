import {
  Add01Icon,
  Edit02Icon,
  HierarchySquare01Icon,
  ArrowMoveDownRightIcon,
  UserAdd01Icon,
  UserGroupIcon,
} from "@hugeicons/core-free-icons";
import { useCallback, useState, type DragEvent, type FormEvent } from "react";
import { api } from "../api.js";
import { plural } from "../format.js";
import { useMe, useSession } from "../session.js";
import { PageHead } from "../shell/Header.js";
import type { Company, CompanyMember, PersonRef, SettingsView, Team, TeamTree } from "../types.js";
import { useAction, useApi } from "../useApi.js";
import { Dialog } from "../ui/Dialog.js";
import { Icon } from "../ui/Icon.js";
import { initials } from "../ui/Marks.js";
import { SectionHead } from "../ui/Section.js";
import { Empty, ErrorState, FormError, Loading, problem } from "../ui/States.js";
import { ROLE_LABEL } from "./Pick.js";
import { settingsProblem } from "./ProjectSettings.js";

const PERSON = "application/x-cocurrent-person";
const TEAM = "application/x-cocurrent-team";

type Moving =
  { kind: "person"; person: PersonRef; from: string | null } | { kind: "team"; team: Team };

/** Teams in tree order, each with its depth, for "Move to…" lists. */
function flatten(teams: readonly Team[], skip?: string): { team: Team; depth: number }[] {
  const out: { team: Team; depth: number }[] = [];
  const walk = (parentId: string | null, depth: number) => {
    for (const t of teams.filter((x) => x.parentId === parentId)) {
      if (t.id === skip) continue; // and everything under it
      out.push({ team: t, depth });
      walk(t.id, depth + 1);
    }
  };
  walk(null, 0);
  return out;
}

/**
 * The company's team tree (D13) and its people. Admins edit all of it; a team's managers edit
 * inside their own subtree. Every move is also reachable without a mouse through "Move to…".
 * Teams group people; they grant no access.
 */
export function People({ company }: { company: Company }) {
  const base = `/companies/${company.id}`;
  const isAdmin = company.role === "admin";
  const tree = useApi<TeamTree>(`${base}/teams`);
  const members = useApi<{ members: CompanyMember[] }>(`${base}/members`);
  const [moving, setMoving] = useState<Moving | null>(null);
  const [editing, setEditing] = useState<Team | "new" | null>(null);
  const [person, setPerson] = useState<CompanyMember | "new" | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const [said, setSaid] = useState("");

  const move = useAction(
    useCallback(
      async (m: Moving, target: string | null, where: string) => {
        if (m.kind === "person") {
          await api(`${base}/people/${m.person.id}/team`, {
            method: "PUT",
            body: { teamId: target },
          });
          setSaid(`Moved ${m.person.name} to ${where}.`);
        } else {
          await api(`${base}/teams/${m.team.id}`, { method: "PATCH", body: { parentId: target } });
          setSaid(`Moved ${m.team.name} to ${where}.`);
        }
        return true;
      },
      [base],
    ),
  );

  const reloadAll = () => {
    tree.reload();
    members.reload();
  };

  return (
    <>
      <PageHead
        title="People and teams"
        description="Teams group people for managers and for sharing. Access comes from project roles, never from a team."
        actions={
          <>
            {tree.state === "ready" && (isAdmin || tree.data.editableTeamIds.length > 0) && (
              <button className="btn-line caps" onClick={() => setEditing("new")}>
                New team <Icon icon={Add01Icon} size={14} />
              </button>
            )}
            {isAdmin && (
              <button className="btn-dark caps" onClick={() => setPerson("new")}>
                Add person <Icon icon={UserAdd01Icon} size={15} />
              </button>
            )}
          </>
        }
      />
      <div className="page-body">
        <p className="visually-hidden" aria-live="polite">
          {said}
        </p>
        <SectionHead icon={HierarchySquare01Icon} aside="Drag, or use Move to">
          Teams
        </SectionHead>
        {move.error !== null && (
          <p className="error-text banner" role="alert">
            {problem(move.error)}
          </p>
        )}
        {tree.state === "loading" && <Loading />}
        {tree.state === "error" && <ErrorState error={tree.error} onRetry={tree.reload} />}
        {tree.state === "ready" && (
          <TreeView
            data={tree.data}
            over={over}
            setOver={setOver}
            onMove={(m, target, where) =>
              void move.run(m, target, where).then((done) => {
                if (done === true) tree.reload();
              })
            }
            onMoveTo={setMoving}
            onEdit={setEditing}
          />
        )}
        <SectionHead
          icon={UserGroupIcon}
          aside={
            members.state === "ready"
              ? plural(members.data.members.length, "person", "people")
              : undefined
          }
        >
          Everyone in {company.name}
        </SectionHead>
        {members.state === "loading" && <Loading />}
        {members.state === "error" && <ErrorState error={members.error} onRetry={members.reload} />}
        {members.state === "ready" && (
          <section className="card">
            <ul className="rows">
              {members.data.members.map((m) => (
                <li key={m.user.id} className="row static">
                  <span className="avatar" aria-hidden="true">
                    {initials(m.user.name)}
                  </span>
                  <span className="row-main">
                    <span className="row-title">{m.user.name}</span>
                    <span className="row-sub">
                      <span className="mono">{m.user.username}</span>
                      {m.projects.length > 0 &&
                        `, ${m.projects.map((p) => `${p.name} (${ROLE_LABEL[p.role]})`).join(", ")}`}
                    </span>
                  </span>
                  <span className="kind">{m.role === "admin" ? "Admin" : "Member"}</span>
                  {isAdmin && (
                    <button
                      className="btn-line caps"
                      aria-label={`Edit ${m.user.name}`}
                      onClick={() => setPerson(m)}
                    >
                      Edit
                    </button>
                  )}
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>
      {moving !== null && tree.state === "ready" && (
        <MoveDialog
          moving={moving}
          data={tree.data}
          onClose={() => setMoving(null)}
          onMove={(target, where) => {
            const m = moving;
            setMoving(null);
            void move.run(m, target, where).then((done) => {
              if (done === true) tree.reload();
            });
          }}
        />
      )}
      {editing !== null && tree.state === "ready" && (
        <TeamDialog
          base={base}
          team={editing === "new" ? null : editing}
          data={tree.data}
          isAdmin={isAdmin}
          people={members.state === "ready" ? members.data.members : []}
          onClose={() => setEditing(null)}
          onChanged={tree.reload}
        />
      )}
      {person !== null && (
        <PersonDialog
          base={base}
          company={company}
          member={person === "new" ? null : person}
          onClose={() => setPerson(null)}
          onDone={() => {
            setPerson(null);
            reloadAll();
          }}
        />
      )}
    </>
  );
}

function TreeView({
  data,
  over,
  setOver,
  onMove,
  onMoveTo,
  onEdit,
}: {
  data: TeamTree;
  over: string | null;
  setOver: (id: string | null) => void;
  onMove: (m: Moving, target: string | null, where: string) => void;
  onMoveTo: (m: Moving) => void;
  onEdit: (t: Team) => void;
}) {
  const editable = new Set(data.editableTeamIds);
  const byId = new Map(data.teams.map((t) => [t.id, t]));
  const canEdit = (id: string | null) => data.canEditAll || (id !== null && editable.has(id));
  // A manager may bring in an unassigned person but not take one from another team.
  const movablePerson = (from: string | null) =>
    data.canEditAll || (editable.size > 0 && (from === null || editable.has(from)));
  const movableTeam = (t: Team) =>
    data.canEditAll || (t.parentId !== null && editable.has(t.parentId));
  const nameOf = (id: string | null) =>
    id === null ? "no team" : (byId.get(id)?.name ?? "a team");

  const drop = (target: string | null, accepts: readonly string[], zone: string) => ({
    onDragOver: (e: DragEvent) => {
      if (!accepts.some((t) => e.dataTransfer.types.includes(t))) return;
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer.dropEffect = "move";
      setOver(zone);
    },
    onDragLeave: (e: DragEvent) => {
      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(null);
    },
    onDrop: (e: DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      setOver(null);
      const personId = accepts.includes(PERSON) ? e.dataTransfer.getData(PERSON) : "";
      const teamId = accepts.includes(TEAM) ? e.dataTransfer.getData(TEAM) : "";
      if (personId !== "") {
        const [id, from] = personId.split(" ");
        const person = [...data.teams.flatMap((t) => t.members), ...data.unassigned].find(
          (p) => p.id === id,
        );
        if (person !== undefined && (from || null) !== target) {
          onMove({ kind: "person", person, from: from || null }, target, nameOf(target));
        }
      } else if (teamId !== "" && teamId !== target) {
        const team = byId.get(teamId);
        if (team !== undefined && team.parentId !== target) {
          onMove(
            { kind: "team", team },
            target,
            target === null ? "the top level" : nameOf(target),
          );
        }
      }
    },
  });

  const chips = (people: readonly PersonRef[], from: string | null) =>
    people.length === 0 ? null : (
      <ul className="chips">
        {people.map((p) => {
          const movable = movablePerson(from);
          return (
            <li
              key={p.id}
              className="chip"
              draggable={movable}
              onDragStart={(e) => {
                e.stopPropagation();
                e.dataTransfer.setData(PERSON, `${p.id} ${from ?? ""}`);
                e.dataTransfer.effectAllowed = "move";
              }}
            >
              <span className="avatar sm" aria-hidden="true">
                {initials(p.name)}
              </span>
              {p.name}
              {movable && (
                <button
                  className="chip-btn"
                  aria-label={`Move ${p.name} to another team`}
                  title="Move to…"
                  onClick={() => onMoveTo({ kind: "person", person: p, from })}
                >
                  <Icon icon={ArrowMoveDownRightIcon} size={13} />
                </button>
              )}
            </li>
          );
        })}
      </ul>
    );

  const branch = (parentId: string | null) => {
    const kids = data.teams.filter((t) => t.parentId === parentId);
    if (kids.length === 0) return null;
    return (
      <ul className={parentId === null ? "tree" : "branch"}>
        {kids.map((t) => (
          <li key={t.id}>
            <div
              className={`team${over === t.id ? " over" : ""}`}
              draggable={movableTeam(t)}
              onDragStart={(e) => {
                e.stopPropagation();
                e.dataTransfer.setData(TEAM, t.id);
                e.dataTransfer.effectAllowed = "move";
              }}
              {...drop(t.id, [PERSON, TEAM], t.id)}
            >
              <span className="team-name">{t.name}</span>
              {t.managers.length > 0 && (
                <span className="team-meta">
                  Managed by {t.managers.map((m) => m.name).join(", ")}
                </span>
              )}
              <span className="team-actions">
                {movableTeam(t) && (
                  <button
                    className="btn-icon"
                    aria-label={`Move ${t.name} under another team`}
                    title="Move to…"
                    onClick={() => onMoveTo({ kind: "team", team: t })}
                  >
                    <Icon icon={ArrowMoveDownRightIcon} size={15} />
                  </button>
                )}
                {canEdit(t.id) && (
                  <button
                    className="btn-icon"
                    aria-label={`Edit ${t.name}`}
                    title="Edit team"
                    onClick={() => onEdit(t)}
                  >
                    <Icon icon={Edit02Icon} size={15} />
                  </button>
                )}
              </span>
              {chips(t.members, t.id)}
            </div>
            {branch(t.id)}
          </li>
        ))}
      </ul>
    );
  };

  return (
    <>
      <section
        className={`card tree-card${over === "top" ? " over" : ""}`}
        {...(data.canEditAll ? drop(null, [TEAM], "top") : {})}
      >
        {data.teams.length === 0 ? (
          <Empty icon={HierarchySquare01Icon} title="No teams yet">
            {data.canEditAll
              ? "Create a team, then drag people into it."
              : "Company admins build the team tree."}
          </Empty>
        ) : (
          branch(null)
        )}
      </section>
      <section
        className={`card unassigned${over === "none" ? " over" : ""}`}
        {...drop(null, [PERSON], "none")}
      >
        <div className="card-head plain">No team</div>
        {data.unassigned.length === 0 ? (
          <p className="empty-row">Everyone is in a team.</p>
        ) : (
          <div className="pad-chips">{chips(data.unassigned, null)}</div>
        )}
      </section>
    </>
  );
}

function MoveDialog({
  moving,
  data,
  onClose,
  onMove,
}: {
  moving: Moving;
  data: TeamTree;
  onClose: () => void;
  onMove: (target: string | null, where: string) => void;
}) {
  const person = moving.kind === "person";
  const current = person ? moving.from : moving.team.parentId;
  const editable = new Set(data.editableTeamIds);
  const options = flatten(data.teams, person ? undefined : moving.team.id).filter(
    ({ team }) => data.canEditAll || editable.has(team.id),
  );
  const [target, setTarget] = useState(current ?? "");
  const name = person ? moving.person.name : moving.team.name;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const t = target === "" ? null : target;
    const where =
      t === null
        ? person
          ? "no team"
          : "the top level"
        : (data.teams.find((x) => x.id === t)?.name ?? "a team");
    onMove(t, where);
  };
  return (
    <Dialog open title={`Move ${name}`} onClose={onClose}>
      <form className="stack" onSubmit={submit}>
        <div className="field">
          <label htmlFor="move-to">{person ? "Team" : "Place it under"}</label>
          <select
            id="move-to"
            className="input"
            value={target}
            onChange={(e) => setTarget(e.target.value)}
          >
            {(data.canEditAll || person) && (
              <option value="">{person ? "No team" : "Top level"}</option>
            )}
            {options.map(({ team, depth }) => (
              <option key={team.id} value={team.id}>
                {`${" ".repeat(depth)}${team.name}`}
              </option>
            ))}
          </select>
        </div>
        <div className="modal-actions">
          <button className="btn-line caps" type="button" onClick={onClose}>
            Cancel
          </button>
          <button className="btn-dark caps" type="submit" disabled={target === (current ?? "")}>
            Move
          </button>
        </div>
      </form>
    </Dialog>
  );
}

function TeamDialog({
  base,
  team,
  data,
  isAdmin,
  people,
  onClose,
  onChanged,
}: {
  base: string;
  team: Team | null;
  data: TeamTree;
  isAdmin: boolean;
  people: readonly CompanyMember[];
  onClose: () => void;
  onChanged: () => void;
}) {
  const [name, setName] = useState(team?.name ?? "");
  const editable = new Set(data.editableTeamIds);
  const parents = flatten(data.teams).filter(
    ({ team: t }) => data.canEditAll || editable.has(t.id),
  );
  const [parentId, setParentId] = useState(data.canEditAll ? "" : (parents[0]?.team.id ?? ""));
  const [child, setChild] = useState("");
  const [manager, setManager] = useState("");
  const [deleting, setDeleting] = useState(false);

  const act = useAction(
    useCallback(
      async (method: "POST" | "PATCH" | "PUT" | "DELETE", url: string, body?: unknown) => {
        await api(url, { method, ...(body === undefined ? {} : { body }) });
        onChanged();
        return true;
      },
      [onChanged],
    ),
  );

  if (team === null) {
    const create = async (e: FormEvent) => {
      e.preventDefault();
      const done = await act.run("POST", `${base}/teams`, {
        name: name.trim(),
        parentId: parentId === "" ? null : parentId,
      });
      if (done === true) onClose();
    };
    return (
      <Dialog open title="New team" onClose={onClose}>
        <form className="stack" onSubmit={create}>
          <div className="field">
            <label htmlFor="team-name">Name</label>
            <input
              id="team-name"
              className="input"
              required
              maxLength={120}
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="team-parent">Inside</label>
            <select
              id="team-parent"
              className="input"
              value={parentId}
              onChange={(e) => setParentId(e.target.value)}
            >
              {data.canEditAll && <option value="">Top level</option>}
              {parents.map(({ team: t, depth }) => (
                <option key={t.id} value={t.id}>
                  {`${" ".repeat(depth)}${t.name}`}
                </option>
              ))}
            </select>
          </div>
          <FormError error={act.error} />
          <div className="modal-actions">
            <button className="btn-line caps" type="button" onClick={onClose}>
              Cancel
            </button>
            <button className="btn-dark caps" type="submit" disabled={act.busy}>
              Create team
            </button>
          </div>
        </form>
      </Dialog>
    );
  }

  const url = `${base}/teams/${team.id}`;
  const current = data.teams.find((t) => t.id === team.id) ?? team;
  const candidates = people.filter((p) => !current.managers.some((m) => m.id === p.user.id));
  return (
    <Dialog open wide title={current.name} onClose={onClose}>
      <div className="stack">
        <form
          className="inline-form"
          onSubmit={(e) => {
            e.preventDefault();
            void act.run("PATCH", url, { name: name.trim() });
          }}
        >
          <div className="field grow">
            <label htmlFor="rename">Name</label>
            <input
              id="rename"
              className="input"
              required
              maxLength={120}
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </div>
          <button
            className="btn-line caps"
            type="submit"
            disabled={act.busy || name.trim() === current.name}
          >
            Rename
          </button>
        </form>
        <form
          className="inline-form"
          onSubmit={(e) => {
            e.preventDefault();
            void act
              .run("POST", `${base}/teams`, { name: child.trim(), parentId: team.id })
              .then((done) => done === true && setChild(""));
          }}
        >
          <div className="field grow">
            <label htmlFor="child">New team inside {current.name}</label>
            <input
              id="child"
              className="input"
              required
              maxLength={120}
              value={child}
              onChange={(e) => setChild(e.target.value)}
            />
          </div>
          <button className="btn-line caps" type="submit" disabled={act.busy}>
            Add team
          </button>
        </form>
        <fieldset className="relations">
          <legend>Managers</legend>
          <p className="hint">
            Managers edit this team and the teams inside it. Being a manager grants no project
            access.
          </p>
          {current.managers.length === 0 && <p className="hint">No managers.</p>}
          <ul className="rows">
            {current.managers.map((m) => (
              <li key={m.id} className="row static tight">
                <span className="row-title">{m.name}</span>
                {isAdmin && (
                  <button
                    className="btn-line caps"
                    aria-label={`Remove ${m.name} as manager`}
                    disabled={act.busy}
                    onClick={() => void act.run("DELETE", `${url}/managers/${m.id}`)}
                  >
                    Remove
                  </button>
                )}
              </li>
            ))}
          </ul>
          {isAdmin && candidates.length > 0 && (
            <form
              className="inline-form"
              onSubmit={(e) => {
                e.preventDefault();
                void act
                  .run("PUT", `${url}/managers/${manager}`)
                  .then((done) => done === true && setManager(""));
              }}
            >
              <div className="field grow">
                <label htmlFor="manager">Add a manager</label>
                <select
                  id="manager"
                  className="input"
                  required
                  value={manager}
                  onChange={(e) => setManager(e.target.value)}
                >
                  <option value="" disabled>
                    Choose someone
                  </option>
                  {candidates.map((p) => (
                    <option key={p.user.id} value={p.user.id}>
                      {p.user.name}
                    </option>
                  ))}
                </select>
              </div>
              <button className="btn-line caps" type="submit" disabled={act.busy}>
                Add manager
              </button>
            </form>
          )}
        </fieldset>
        <TeamSharing teamId={team.id} />
        <FormError error={act.error} />
        <div className="modal-actions spread">
          {deleting ? (
            <>
              <span className="hint">
                Its people become unassigned. A team with teams inside it can't be deleted.
              </span>
              <button className="btn-line caps" onClick={() => setDeleting(false)}>
                Keep
              </button>
              <button
                className="btn-dark caps danger"
                disabled={act.busy}
                onClick={() =>
                  void act.run("DELETE", url).then((done) => {
                    if (done === true) onClose();
                  })
                }
              >
                Delete {current.name}
              </button>
            </>
          ) : (
            <>
              <button className="btn-line caps danger" onClick={() => setDeleting(true)}>
                Delete team
              </button>
              <button className="btn-dark caps" onClick={onClose}>
                Done
              </button>
            </>
          )}
        </div>
      </div>
    </Dialog>
  );
}

export function TeamSharing({ teamId }: { teamId: string }) {
  const url = `/settings/team/${teamId}`;
  const load = useApi<SettingsView<{ sharing: { defaultAudience: "project" | "team" } }>>(url);
  const save = useAction(
    useCallback(
      async (audience: string, revision: number) => {
        await api(url, {
          method: "PUT",
          body: {
            expectedRevision: revision,
            settings: { sharing: { defaultAudience: audience } },
          },
        });
        return true;
      },
      [url],
    ),
  );
  if (load.state === "error") return <ErrorState error={load.error} onRetry={load.reload} />;
  if (load.state !== "ready") return null;
  return (
    <div className="field">
      <label htmlFor="audience">When someone in this team shares a note, it goes to</label>
      <select
        id="audience"
        className="input"
        disabled={!load.data.canEdit || save.busy}
        value={load.data.effective.sharing.defaultAudience}
        onChange={(e) =>
          void save.run(e.target.value, load.data.revision).then(() => load.reload())
        }
      >
        <option value="project">Everyone in the project</option>
        <option value="team">This team</option>
      </select>
      {save.error !== null && (
        <p className="error-text" role="alert">
          {settingsProblem(save.error)}
        </p>
      )}
    </div>
  );
}

function PersonDialog({
  base,
  company,
  member,
  onClose,
  onDone,
}: {
  base: string;
  company: Company;
  member: CompanyMember | null;
  onClose: () => void;
  onDone: () => void;
}) {
  const me = useMe();
  const { refresh } = useSession();
  const [username, setUsername] = useState("");
  const [role, setRole] = useState<"admin" | "member">(member?.role ?? "member");
  const [removing, setRemoving] = useState(false);
  const act = useAction(
    useCallback(async (method: "POST" | "PATCH" | "DELETE", url: string, body?: unknown) => {
      await api(url, { method, ...(body === undefined ? {} : { body }) });
      return true;
    }, []),
  );
  const finish = (done: boolean | undefined) => {
    if (done !== true) return;
    // Your own role may have changed what you can see.
    if (member?.user.id === me.user.id) void refresh();
    onDone();
  };

  if (member === null) {
    return (
      <Dialog open title={`Add someone to ${company.name}`} onClose={onClose}>
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            void act
              .run("POST", `${base}/members`, { username: username.trim(), role })
              .then(finish);
          }}
        >
          <p className="hint">
            They need a Cocurrent account first. Adding them to the company doesn't add them to a
            project.
          </p>
          <div className="grid-2">
            <div className="field">
              <label htmlFor="username">Username</label>
              <input
                id="username"
                className="input mono"
                required
                autoComplete="off"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
              />
            </div>
            <RoleSelect value={role} onChange={setRole} />
          </div>
          <FormError error={act.error} />
          <div className="modal-actions">
            <button className="btn-line caps" type="button" onClick={onClose}>
              Cancel
            </button>
            <button className="btn-dark caps" type="submit" disabled={act.busy}>
              Add person
            </button>
          </div>
        </form>
      </Dialog>
    );
  }

  const url = `${base}/members/${member.user.id}`;
  return (
    <Dialog open title={member.user.name} onClose={onClose}>
      {!removing ? (
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            if (role === member.role) return onClose();
            void act.run("PATCH", url, { role }).then(finish);
          }}
        >
          <RoleSelect value={role} onChange={setRole} />
          <FormError error={act.error} />
          <div className="modal-actions spread">
            <button
              className="btn-line caps danger"
              type="button"
              onClick={() => setRemoving(true)}
            >
              Remove from company
            </button>
            <button className="btn-line caps" type="button" onClick={onClose}>
              Cancel
            </button>
            <button className="btn-dark caps" type="submit" disabled={act.busy}>
              Save
            </button>
          </div>
        </form>
      ) : (
        <div className="stack">
          <p className="hint">
            {member.user.name} leaves every project in {company.name} at once, their devices there
            stop working, and any approver role they hold here ends. What they did stays in each
            project's history.
          </p>
          <FormError error={act.error} />
          <div className="modal-actions">
            <button className="btn-line caps" onClick={() => setRemoving(false)}>
              Keep
            </button>
            <button
              className="btn-dark caps danger"
              disabled={act.busy}
              onClick={() => void act.run("DELETE", url).then(finish)}
            >
              Remove {member.user.name}
            </button>
          </div>
        </div>
      )}
    </Dialog>
  );
}

function RoleSelect({
  value,
  onChange,
}: {
  value: "admin" | "member";
  onChange: (v: "admin" | "member") => void;
}) {
  return (
    <div className="field">
      <label htmlFor="company-role">Company role</label>
      <select
        id="company-role"
        className="input"
        value={value}
        onChange={(e) => onChange(e.target.value as "admin" | "member")}
      >
        <option value="member">Member</option>
        <option value="admin">Admin</option>
      </select>
    </div>
  );
}
