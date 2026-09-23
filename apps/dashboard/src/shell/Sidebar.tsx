import {
  DashboardSpeed02Icon,
  FileEditIcon,
  GitPullRequestIcon,
  Logout01Icon,
  UnfoldMoreIcon,
} from "@hugeicons/core-free-icons";
import { useState, type ReactNode } from "react";
import { COLLECTIONS } from "../collections.js";
import { navigate, pathOf, useRoute, type Route } from "../router.js";
import { useMe, useSession } from "../session.js";
import type { Company, ProjectSummary } from "../types.js";
import { Icon, type IconSvgElement } from "../ui/Icon.js";
import { Link } from "../ui/Link.js";
import { Brand, initials } from "../ui/Marks.js";

function NavLink({ to, icon, label }: { to: Route; icon: IconSvgElement; label: string }) {
  const route = useRoute();
  // A draft or a proposal keeps its section highlighted; the overview only on its own page.
  const here =
    pathOf(route) === pathOf(to) ||
    (to.name !== "overview" && pathOf(route).startsWith(`${pathOf(to)}/`));
  return (
    <Link className="nav-item" to={to} current={here}>
      <span className="ic">
        <Icon icon={icon} />
      </span>
      {label}
    </Link>
  );
}

function Group({
  label,
  dash,
  children,
}: {
  label: string;
  dash: "yellow" | "pink" | "green";
  children: ReactNode;
}) {
  return (
    <>
      <div className="group-label caps">
        <span className={`dash ${dash}`} />
        {label}
      </div>
      {children}
    </>
  );
}

export function Sidebar({ company, project }: { company: Company; project: ProjectSummary }) {
  const me = useMe();
  const { signOut } = useSession();
  const [signOutFailed, setSignOutFailed] = useState(false);
  const p = project.id;
  return (
    <aside className="side">
      <Brand />
      <button
        className="workspace"
        onClick={() => navigate({ name: "pick" })}
        title="Switch company or project"
      >
        <span className="mark" aria-hidden="true">
          {initials(company.name).slice(0, 1)}
        </span>
        <span className="names">
          <span className="company">{company.name}</span>
          <span className="project">{project.name}</span>
        </span>
        <span className="end">
          <Icon icon={UnfoldMoreIcon} size={16} />
        </span>
      </button>
      <nav className="nav" aria-label="Project">
        <NavLink
          to={{ name: "overview", projectId: p }}
          icon={DashboardSpeed02Icon}
          label="Overview"
        />
        <Group label="Context" dash="yellow">
          {COLLECTIONS.map((c) => (
            <NavLink
              key={c.key}
              to={{ name: "collection", projectId: p, key: c.key }}
              icon={c.icon}
              label={c.title}
            />
          ))}
        </Group>
        <Group label="Changes" dash="pink">
          <NavLink to={{ name: "drafts", projectId: p }} icon={FileEditIcon} label="Drafts" />
          <NavLink
            to={{ name: "reviews", projectId: p }}
            icon={GitPullRequestIcon}
            label="Review"
          />
        </Group>
      </nav>
      <div className="side-foot">
        <span className="me">
          <span className="avatar" aria-hidden="true">
            {initials(me.user.displayName)}
          </span>
          <span className="name">{me.user.displayName}</span>
        </span>
        <button
          className="btn-icon"
          aria-label="Sign out"
          title="Sign out"
          onClick={() => {
            setSignOutFailed(false);
            signOut().catch(() => setSignOutFailed(true));
          }}
        >
          <Icon icon={Logout01Icon} size={17} />
        </button>
      </div>
      {signOutFailed && (
        <p className="error-text" role="alert">
          Couldn't sign out. Try again.
        </p>
      )}
    </aside>
  );
}
