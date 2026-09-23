import { useEffect, type ReactNode } from "react";
import { navigate, useRoute, type Route } from "./router.js";
import { useSession } from "./session.js";
import { CommandPalette } from "./shell/CommandPalette.js";
import { useTitle } from "./shell/Header.js";
import { Sidebar } from "./shell/Sidebar.js";
import type { Company, Me, ProjectSummary } from "./types.js";
import { Link } from "./ui/Link.js";
import { Empty, ErrorState, Loading } from "./ui/States.js";
import { Collection } from "./pages/Collection.js";
import { Draft } from "./pages/Draft.js";
import { Drafts } from "./pages/Drafts.js";
import { Overview } from "./pages/Overview.js";
import { Pick } from "./pages/Pick.js";
import { Record } from "./pages/Record.js";
import { Review } from "./pages/Review.js";
import { Reviews } from "./pages/Reviews.js";
import { SignIn } from "./pages/SignIn.js";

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
    const project = company.projects.find((p) => p.id === projectId && p.role !== null);
    if (project !== undefined) return { company, project };
  }
  return null;
}

function page(route: Route) {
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
          <ErrorState error={session.error} onRetry={() => void refresh()} />
        </div>
      </Centered>
    );
  }
  if (session.status === "signedOut") return <SignIn />;
  if (route.name === "pick" || route.name === "signIn") return <Pick />;
  if (route.name === "notFound") return <NotFound />;

  const found = projectIn(session.me, route.projectId);
  if (found === null) return <NotFound />;
  // Keyed by project: nothing read for one project survives into another.
  return (
    <div className="app" key={found.project.id}>
      <a className="skip" href="#main">
        Skip to content
      </a>
      <Sidebar company={found.company} project={found.project} />
      <main className="main" id="main" tabIndex={-1}>
        <div className="page">{page(route)}</div>
      </main>
      <CommandPalette projectId={found.project.id} />
    </div>
  );
}
