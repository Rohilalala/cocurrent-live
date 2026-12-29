import { useEffect, useRef, type ReactNode } from "react";
import { navigate, useRoute, type Route } from "./router.js";
import { useSession } from "./session.js";
import { CommandPalette } from "./shell/CommandPalette.js";
import { useTitle } from "./shell/Header.js";
import { Sidebar } from "./shell/Sidebar.js";
import type { Company, Me, ProjectSummary } from "./types.js";
import { focusHeading, keepFocus } from "./ui/focus.js";
import { Link } from "./ui/Link.js";
import { Empty, ErrorState, Loading } from "./ui/States.js";
import { Collection } from "./pages/Collection.js";
import { CompanySettings } from "./pages/CompanySettings.js";
import { Devices } from "./pages/Devices.js";
import { Draft } from "./pages/Draft.js";
import { Drafts } from "./pages/Drafts.js";
import { Members } from "./pages/Members.js";
import { MySettings } from "./pages/MySettings.js";
import { Operator } from "./pages/Operator.js";
import { Overview } from "./pages/Overview.js";
import { PairDevice } from "./pages/PairDevice.js";
import { People } from "./pages/People.js";
import { Pick } from "./pages/Pick.js";
import { ProjectSettings } from "./pages/ProjectSettings.js";
import { Record } from "./pages/Record.js";
import { Review } from "./pages/Review.js";
import { Reviews } from "./pages/Reviews.js";
import { Room } from "./pages/Room.js";
import { Checks } from "./pages/Checks.js";
import { Rooms } from "./pages/Rooms.js";
import { Shared } from "./pages/Shared.js";
import { SignIn } from "./pages/SignIn.js";
import { Thread } from "./pages/Thread.js";
import { Threads } from "./pages/Threads.js";

function Centered({ children }: { children: ReactNode }) {
  return (
    <main className="centered">
      <div className="narrow">{children}</div>
    </main>
  );
}

function projectIn(
  me: Me,
  projectId: string,
): { company: Company; project: ProjectSummary } | null {
  for (const company of me.companies) {
    const project = company.projects.find((p) => p.id === projectId);
    if (project !== undefined) return { company, project };
  }
  return null;
}

/** What a company admin who is not a member of the project may open there (D5). */
const MANAGEMENT: ReadonlySet<Route["name"]> = new Set(["members", "projectSettings"]);

function page(route: Route, company: Company) {
  switch (route.name) {
    case "overview":
      return <Overview projectId={route.projectId} />;
    case "collection":
      return <Collection key={route.key} projectId={route.projectId} collectionKey={route.key} />;
    case "record":
      return <Record key={route.recordId} projectId={route.projectId} recordId={route.recordId} />;
    case "drafts":
      return <Drafts projectId={route.projectId} />;
    case "draft":
      return <Draft key={route.draftId} projectId={route.projectId} draftId={route.draftId} />;
    case "reviews":
      return <Reviews projectId={route.projectId} />;
    case "review":
      return (
        <Review key={route.proposalId} projectId={route.projectId} proposalId={route.proposalId} />
      );
    case "threads":
      return <Threads projectId={route.projectId} />;
    case "shares":
      return <Shared projectId={route.projectId} />;
    case "checks":
      return <Checks projectId={route.projectId} />;
    case "rooms":
      return <Rooms projectId={route.projectId} />;
    case "room":
      return <Room key={route.roomId} projectId={route.projectId} roomId={route.roomId} />;
    case "thread":
      return <Thread key={route.threadId} projectId={route.projectId} threadId={route.threadId} />;
    case "members":
      return <Members projectId={route.projectId} company={company} />;
    case "devices":
      return <Devices projectId={route.projectId} />;
    case "projectSettings":
      return <ProjectSettings projectId={route.projectId} />;
    case "people":
      return <People company={company} />;
    case "companySettings":
      return <CompanySettings company={company} />;
    default:
      return null;
  }
}

function NotFound() {
  useTitle("Nothing here");
  return (
    <Centered>
      <div className="card">
        <Empty
          heading
          title="Nothing here"
          actions={
            <Link className="btn-line caps" to={{ name: "pick" }}>
              Your projects
            </Link>
          }
        >
          This page doesn't exist, or your account doesn't have access to it.
        </Empty>
      </div>
    </Centered>
  );
}

export function App() {
  const { session, refresh } = useSession();
  const route = useRoute();
  const signedIn = session.status === "signedIn";

  useEffect(() => {
    if (signedIn && route.name === "signIn") navigate({ name: "pick" }, true);
  }, [signedIn, route.name]);

  useEffect(() => keepFocus(), []);
  // The first page is the browser's to announce; every one after it is ours.
  const shown = useRef<string | null>(null);
  useEffect(() => {
    if (session.status === "loading") return;
    const who = session.status === "signedIn" ? session.me.user.id : "";
    const now = `${session.status} ${who} ${window.location.pathname}`;
    if (shown.current !== null && shown.current !== now) focusHeading();
    shown.current = now;
  });

  if (session.status === "loading")
    return (
      <Centered>
        <Loading label="Checking your session" />
      </Centered>
    );
  if (session.status === "error") {
    return (
      <Centered>
        <div className="card">
          <ErrorState heading error={session.error} onRetry={() => void refresh()} />
        </div>
      </Centered>
    );
  }
  if (session.status === "signedOut") return <SignIn ended={session.ended === true} />;
  if (route.name === "pick" || route.name === "signIn") return <Pick />;
  if (route.name === "notFound") return <NotFound />;
  if (route.name === "mySettings") return <MySettings />;
  if (route.name === "pairDevice") return <PairDevice />;
  if (route.name === "operator") return <Operator />;

  let company: Company | undefined;
  let project: ProjectSummary | null = null;
  if (route.name === "people" || route.name === "companySettings") {
    company = session.me.companies.find((c) => c.id === route.companyId);
  } else {
    const found = projectIn(session.me, route.projectId);
    if (found !== null && (found.project.role !== null || MANAGEMENT.has(route.name))) {
      company = found.company;
      project = found.project;
    }
  }
  if (company === undefined) return <NotFound />;
  const searchable = project !== null && project.role !== null ? project.id : null;
  // Keyed by project or company: nothing read for one survives into another.
  return (
    <div className="app" key={project?.id ?? company.id}>
      <a className="skip" href="#main">
        Skip to content
      </a>
      <Sidebar company={company} project={project} />
      <main className="main" id="main" tabIndex={-1}>
        <div className="page">{page(route, company)}</div>
      </main>
      <CommandPalette projectId={searchable} />
    </div>
  );
}
