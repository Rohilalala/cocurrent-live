import {
  Cancel01Icon,
  Comment01Icon,
  ComputerIcon,
  DashboardSpeed02Icon,
  FileEditIcon,
  GitPullRequestIcon,
  HierarchySquare01Icon,
  Logout01Icon,
  Menu01Icon,
  Settings01Icon,
  Settings02Icon,
  Share08Icon,
  UnfoldMoreIcon,
  UserGroupIcon,
  UserMultiple02Icon,
} from "@hugeicons/core-free-icons";
import { useEffect, useState, type ReactNode } from "react";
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
  dash: "yellow" | "pink" | "green" | "grey" | "blue";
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

/**
 * The project's pages when `project` is set, then the company's. A company admin who manages a
 * project without being a member of it (D5) sees only its Members and Settings.
 */
export function Sidebar({
  company,
  project,
}: {
  company: Company;
  project: ProjectSummary | null;
}) {
  const me = useMe();
  const { signOut } = useSession();
  const [signOutFailed, setSignOutFailed] = useState(false);
  // On a phone the navigation folds behind a Menu button and closes after every move.
  const [menuOpen, setMenuOpen] = useState(false);
  const route = useRoute();
  const here = pathOf(route);
  useEffect(() => setMenuOpen(false), [here]);
  const c = company.id;
  return (
    <aside className={`side${menuOpen ? " open" : ""}`}>
      <div className="side-top">
        <Brand />
        <button
          className="btn-line caps menu-toggle"
          aria-expanded={menuOpen}
          aria-controls="side-menu"
          onClick={() => setMenuOpen((o) => !o)}
        >
          <Icon icon={menuOpen ? Cancel01Icon : Menu01Icon} size={14} /> Menu
        </button>
      </div>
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
          <span className="project">{project?.name ?? "Company"}</span>
        </span>
        <span className="end">
          <Icon icon={UnfoldMoreIcon} size={16} />
        </span>
      </button>
      <div className="side-menu" id="side-menu">
        <nav className="nav" aria-label="Project and company">
          {project !== null && project.role !== null && (
            <>
              <NavLink
                to={{ name: "overview", projectId: project.id }}
                icon={DashboardSpeed02Icon}
                label="Overview"
              />
              <Group label="Context" dash="yellow">
                {COLLECTIONS.map((col) => (
                  <NavLink
                    key={col.key}
                    to={{ name: "collection", projectId: project.id, key: col.key }}
                    icon={col.icon}
                    label={col.title}
                  />
                ))}
              </Group>
              <Group label="Changes" dash="pink">
                <NavLink
                  to={{ name: "drafts", projectId: project.id }}
                  icon={FileEditIcon}
                  label="Drafts"
                />
                <NavLink
                  to={{ name: "reviews", projectId: project.id }}
                  icon={GitPullRequestIcon}
                  label="Review"
                />
              </Group>
              <Group label="Together" dash="blue">
                <NavLink
                  to={{ name: "rooms", projectId: project.id }}
                  icon={UserMultiple02Icon}
                  label="Rooms"
                />
                <NavLink
                  to={{ name: "threads", projectId: project.id }}
                  icon={Comment01Icon}
                  label="Threads"
                />
                <NavLink
                  to={{ name: "shares", projectId: project.id }}
                  icon={Share08Icon}
                  label="Shared"
                />
              </Group>
            </>
          )}
          {project !== null && (
            <Group label="Project" dash="green">
              <NavLink
                to={{ name: "members", projectId: project.id }}
                icon={UserGroupIcon}
                label="Members"
              />
              {project.role !== null && (
                <NavLink
                  to={{ name: "devices", projectId: project.id }}
                  icon={ComputerIcon}
                  label="Devices"
                />
              )}
              <NavLink
                to={{ name: "projectSettings", projectId: project.id }}
                icon={Settings02Icon}
                label="Project settings"
              />
            </Group>
          )}
          <Group label="Company" dash="grey">
            <NavLink
              to={{ name: "people", companyId: c }}
              icon={HierarchySquare01Icon}
              label="People and teams"
            />
            <NavLink
              to={{ name: "companySettings", companyId: c }}
              icon={Settings01Icon}
              label="Company settings"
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
          <Link className="btn-icon" to={{ name: "mySettings" }} label="Your settings">
            <Icon icon={Settings02Icon} size={17} />
          </Link>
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
      </div>
    </aside>
  );
}
