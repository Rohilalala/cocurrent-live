import {
  Add01Icon,
  ArrowRight01Icon,
  Building03Icon,
  Logout01Icon,
  Settings02Icon,
} from "@hugeicons/core-free-icons";
import { useCallback, useState, type FormEvent } from "react";
import { api } from "../api.js";
import { navigate } from "../router.js";
import { useMe, useSession, useSignOut } from "../session.js";
import type { Authority, Company, CompanyProject, ProjectRole } from "../types.js";
import { useTitle } from "../shell/Header.js";
import { useAction, useApi } from "../useApi.js";
import { Dialog } from "../ui/Dialog.js";
import { Icon } from "../ui/Icon.js";
import { Link } from "../ui/Link.js";
import { Brand } from "../ui/Marks.js";
import { SectionHead } from "../ui/Section.js";
import { Empty, FormError } from "../ui/States.js";

export const ROLE_LABEL: Record<ProjectRole, string> = {
  pm: "PM",
  engineer: "Engineer",
  viewer: "Viewer",
};

/** Stored project authority "member" is the engineer role. */
export const authorityRole = (a: Authority): ProjectRole => (a === "member" ? "engineer" : a);

/** Company and project picker: each company shows only its own projects. */
export function Pick() {
  const me = useMe();
  const { session } = useSession();
  const switched = session.status === "signedIn" && session.switched === true;
  useTitle("Choose a project");
  const [signOutFailed, signOut] = useSignOut();
  return (
    <main className="centered">
      <div className="narrow wide">
        <div className="pick-top">
          <Brand />
          <span className="top-actions">
            <Link className="btn-icon" to={{ name: "mySettings" }} label="Your settings">
              <Icon icon={Settings02Icon} size={17} />
            </Link>
            <button className="btn-line caps" onClick={signOut}>
              Sign out <Icon icon={Logout01Icon} size={14} />
            </button>
          </span>
        </div>
        {signOutFailed && (
          <p className="error-text" role="alert">
            Couldn't sign out. Try again.
          </p>
        )}
        {switched && (
          <p id="switched" className="notice quiet" role="status">
            This browser is now signed in as someone else, so this tab started again from here.
          </p>
        )}
        <h1 className="lead-title" aria-describedby={switched ? "switched" : undefined}>
          Choose a project
        </h1>
        <p className="lead-text">Signed in as {me.user.displayName}.</p>

        {me.isOperator && (
          <Link className="card pick-row" to={{ name: "operator" }}>
            <span className="pick-name">Operator console</span>
            <span className="pick-role">Companies and accounts</span>
            <span className="end">
              <Icon icon={ArrowRight01Icon} size={16} />
            </span>
          </Link>
        )}

        {me.companies.length === 0 && !me.isOperator && (
          <div className="card">
            <Empty icon={Building03Icon} title="You aren't in a company yet">
              Ask a company admin to add you to a project.
            </Empty>
          </div>
        )}

        {me.companies.map((company) => (
          <CompanyProjects key={company.id} company={company} />
        ))}
      </div>
    </main>
  );
}

function CompanyProjects({ company }: { company: Company }) {
  const [creating, setCreating] = useState(false);
  const [asking, setAsking] = useState<CompanyProject | null>(null);
  const isAdmin = company.role === "admin";
  // Projects a member isn't in yet, to ask to join. An admin already sees every project.
  const others = useApi<{ projects: CompanyProject[] }>(
    isAdmin ? null : `/companies/${company.id}/projects`,
  );
  const joinable =
    !isAdmin && others.state === "ready" ? others.data.projects.filter((p) => !p.member) : [];
  return (
    <section aria-labelledby={`co-${company.id}`}>
      <SectionHead
        icon={Building03Icon}
        aside={
          <span className="top-actions">
            <Link className="link-quiet" to={{ name: "people", companyId: company.id }}>
              People and teams
            </Link>
            {isAdmin && (
              <button className="btn-line caps" onClick={() => setCreating(true)}>
                New project <Icon icon={Add01Icon} size={14} />
              </button>
            )}
          </span>
        }
      >
        <span id={`co-${company.id}`}>{company.name}</span>
        {isAdmin && <span className="head-note">Company admin</span>}
      </SectionHead>
      <div className="card">
        {company.projects.length === 0 && (
          <Empty title="No projects yet">
            {isAdmin
              ? "Create a project, then add its PM from Members."
              : "Projects you're added to will appear here."}
          </Empty>
        )}
        {company.projects.map((p) =>
          p.role === null ? (
            <Link key={p.id} className="pick-row" to={{ name: "members", projectId: p.id }}>
              <span className="pick-name">{p.name}</span>
              <span
                className="pick-role"
                title="You manage this project but aren't a member of it."
              >
                Manage
              </span>
              <span className="end">
                <Icon icon={ArrowRight01Icon} size={16} />
              </span>
            </Link>
          ) : (
            <Link key={p.id} className="pick-row" to={{ name: "overview", projectId: p.id }}>
              <span className="pick-name">{p.name}</span>
              {p.isApprover && <span className="tag">Approver</span>}
              <span className="pick-role">{ROLE_LABEL[p.role]}</span>
              <span className="end">
                <Icon icon={ArrowRight01Icon} size={16} />
              </span>
            </Link>
          ),
        )}
        {joinable.map((p) => (
          <div key={p.id} className="pick-row muted">
            <span className="pick-name">{p.name}</span>
            {p.requested ? (
              <span className="pick-role">Asked to join</span>
            ) : (
              <button className="btn-line caps pick-role" onClick={() => setAsking(p)}>
                Ask to join
              </button>
            )}
          </div>
        ))}
      </div>
      {creating && <NewProject company={company} onClose={() => setCreating(false)} />}
      {asking !== null && (
        <AskToJoin
          project={asking}
          onClose={() => setAsking(null)}
          onDone={() => {
            setAsking(null);
            others.reload();
          }}
        />
      )}
    </section>
  );
}

function NewProject({ company, onClose }: { company: Company; onClose: () => void }) {
  const { refresh } = useSession();
  const [name, setName] = useState("");
  const create = useAction(
    useCallback(
      (n: string) =>
        api<{ id: string }>("/projects", {
          method: "POST",
          body: { organizationId: company.id, name: n },
        }),
      [company.id],
    ),
  );
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const made = await create.run(name.trim());
    if (made === undefined) return;
    await refresh();
    navigate({ name: "members", projectId: made.id });
  };
  return (
    <Dialog open title={`New project in ${company.name}`} onClose={onClose}>
      <form className="stack" onSubmit={submit}>
        <p className="hint">
          You manage it as company admin. Add its PM and engineers from Members next.
        </p>
        <div className="field">
          <label htmlFor="project-name">Name</label>
          <input
            id="project-name"
            className="input"
            required
            maxLength={120}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </div>
        <FormError error={create.error} />
        <div className="modal-actions">
          <button className="btn-line caps" type="button" onClick={onClose}>
            Cancel
          </button>
          <button className="btn-dark caps" type="submit" disabled={create.busy}>
            Create project
          </button>
        </div>
      </form>
    </Dialog>
  );
}

function AskToJoin({
  project,
  onClose,
  onDone,
}: {
  project: CompanyProject;
  onClose: () => void;
  onDone: () => void;
}) {
  const [role, setRole] = useState<"engineer" | "viewer">("engineer");
  const [message, setMessage] = useState("");
  const ask = useAction(
    useCallback(
      (body: { role: string; message?: string }) =>
        api(`/projects/${project.id}/access-requests`, { method: "POST", body }),
      [project.id],
    ),
  );
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const text = message.trim();
    const done = await ask.run({ role, ...(text === "" ? {} : { message: text }) });
    if (done !== undefined) onDone();
  };
  return (
    <Dialog open title={`Ask to join ${project.name}`} onClose={onClose}>
      <form className="stack" onSubmit={submit}>
        <p className="hint">The project's PMs and your company admins decide.</p>
        <div className="field">
          <label htmlFor="ask-role">As</label>
          <select
            id="ask-role"
            className="input"
            value={role}
            onChange={(e) => setRole(e.target.value as "engineer" | "viewer")}
          >
            <option value="engineer">Engineer</option>
            <option value="viewer">Viewer</option>
          </select>
        </div>
        <div className="field">
          <label htmlFor="ask-message">Why (optional)</label>
          <textarea
            id="ask-message"
            className="input area"
            rows={3}
            maxLength={500}
            value={message}
            onChange={(e) => setMessage(e.target.value)}
          />
        </div>
        <FormError error={ask.error} />
        <div className="modal-actions">
          <button className="btn-line caps" type="button" onClick={onClose}>
            Cancel
          </button>
          <button className="btn-dark caps" type="submit" disabled={ask.busy}>
            Send request
          </button>
        </div>
      </form>
    </Dialog>
  );
}
