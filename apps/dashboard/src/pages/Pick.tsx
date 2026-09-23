import { ArrowRight01Icon, Building03Icon, Logout01Icon } from "@hugeicons/core-free-icons";
import { useMe, useSession } from "../session.js";
import type { ProjectRole } from "../types.js";
import { useTitle } from "../shell/Header.js";
import { Icon } from "../ui/Icon.js";
import { Link } from "../ui/Link.js";
import { Brand } from "../ui/Marks.js";
import { SectionHead } from "../ui/Section.js";
import { Empty } from "../ui/States.js";

export const ROLE_LABEL: Record<ProjectRole, string> = {
  pm: "PM",
  engineer: "Engineer",
  viewer: "Viewer",
};

/** Company and project picker: each company shows only its own projects. */
export function Pick() {
  const me = useMe();
  useTitle("Choose a project");
  const { signOut } = useSession();
  return (
    <main className="centered">
      <div className="narrow wide">
        <div className="pick-top">
          <Brand />
          <button className="btn-line caps" onClick={() => void signOut().catch(() => undefined)}>
            Sign out <Icon icon={Logout01Icon} size={14} />
          </button>
        </div>
        <h1 className="lead-title">Choose a project</h1>
        <p className="lead-text">Signed in as {me.user.displayName}.</p>

        {me.companies.length === 0 && (
          <div className="card">
            {me.isOperator ? (
              <Empty icon={Building03Icon} title="Operator account">
                The operator account manages companies and accounts. It doesn't see company projects
                or their context.
              </Empty>
            ) : (
              <Empty icon={Building03Icon} title="You aren't in a company yet">
                Ask a company admin to add you to a project.
              </Empty>
            )}
          </div>
        )}

        {me.companies.map((company) => (
          <section key={company.id} aria-labelledby={`co-${company.id}`}>
            <SectionHead
              icon={Building03Icon}
              aside={company.role === "admin" ? "Company admin" : undefined}
            >
              <span id={`co-${company.id}`}>{company.name}</span>
            </SectionHead>
            <div className="card">
              {company.projects.length === 0 && (
                <Empty title="No projects yet">
                  {company.role === "admin"
                    ? "Projects you create will appear here."
                    : "Projects you're added to will appear here."}
                </Empty>
              )}
              {company.projects.map((p) => {
                const to = { name: "overview", projectId: p.id } as const;
                const role = p.role === null ? "Not a member" : ROLE_LABEL[p.role];
                const body = (
                  <>
                    <span className="pick-name">{p.name}</span>
                    {p.isApprover && <span className="tag">Approver</span>}
                    <span className="pick-role">{role}</span>
                    {p.role !== null && (
                      <span className="end">
                        <Icon icon={ArrowRight01Icon} size={16} />
                      </span>
                    )}
                  </>
                );
                return p.role === null ? (
                  <div
                    key={p.id}
                    className="pick-row muted"
                    title="You manage this project but aren't a member of it."
                  >
                    {body}
                  </div>
                ) : (
                  <Link key={p.id} className="pick-row" to={to}>
                    {body}
                  </Link>
                );
              })}
            </div>
          </section>
        ))}
      </div>
    </main>
  );
}
