import { GitPullRequestIcon } from "@hugeicons/core-free-icons";
import { day } from "../format.js";
import { PageHead } from "../shell/Header.js";
import type { ProposalSummary } from "../types.js";
import { useApi } from "../useApi.js";
import { Link } from "../ui/Link.js";
import { Dot, Tri, type DotColor } from "../ui/Marks.js";
import { Empty, ErrorState, Loading } from "../ui/States.js";

export function proposalStatus(p: ProposalSummary): { word: string; mark: DotColor | "tri" } {
  if (p.state === "approved")
    return { word: `Approved as revision ${String(p.approvedRevision)}`, mark: "green" };
  if (p.state === "rejected") return { word: "Rejected", mark: "red" };
  if (p.stale) return { word: "Out of date", mark: "tri" };
  return { word: "Waiting for approval", mark: "yellow" };
}

export function proposalTitle(p: ProposalSummary): string {
  return p.title ?? (p.submittedVia === "device" ? "Proposal from a session" : "Untitled proposal");
}

export function StatusMark({ mark }: { mark: DotColor | "tri" }) {
  return mark === "tri" ? <Tri /> : <Dot color={mark} />;
}

export function Reviews({ projectId }: { projectId: string }) {
  const load = useApi<{ proposals: ProposalSummary[] }>(`/projects/${projectId}/spec/proposals`);
  return (
    <>
      <PageHead
        title="Review"
        description="Proposed changes to the approved context, and what the approver decided."
      />
      <div className="page-body">
        {load.state === "loading" && <Loading />}
        {load.state === "error" && <ErrorState error={load.error} onRetry={load.reload} />}
        {load.state === "ready" && load.data.proposals.length === 0 && (
          <div className="card">
            <Empty icon={GitPullRequestIcon} title="Nothing to review">
              A submitted draft appears here until the approver approves or rejects it.
            </Empty>
          </div>
        )}
        {load.state === "ready" && load.data.proposals.length > 0 && (
          <section className="card">
            <ul className="rows">
              {load.data.proposals.map((p) => {
                const status = proposalStatus(p);
                return (
                  <li key={p.id}>
                    <Link className="row" to={{ name: "review", projectId, proposalId: p.id }}>
                      <StatusMark mark={status.mark} />
                      <span className="row-main">
                        <span className="row-title">{proposalTitle(p)}</span>
                        <span className="row-sub">
                          {status.word}. {p.submittedBy?.name ?? "A former member"}
                          {p.submittedVia === "device" ? " from a session" : ""},{" "}
                          {day(p.submittedAt)}
                        </span>
                      </span>
                      <span className="kind">From revision {String(p.baseRevision)}</span>
                    </Link>
                  </li>
                );
              })}
            </ul>
          </section>
        )}
      </div>
    </>
  );
}
