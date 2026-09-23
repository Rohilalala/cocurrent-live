import { CheckmarkBadge01Icon, Layers01Icon } from "@hugeicons/core-free-icons";
import { COLLECTIONS } from "../collections.js";
import { day, plural } from "../format.js";
import { PageHead } from "../shell/Header.js";
import type { Overview as OverviewData } from "../types.js";
import { useApi } from "../useApi.js";
import { Icon } from "../ui/Icon.js";
import { Link } from "../ui/Link.js";
import { Dot } from "../ui/Marks.js";
import { SectionHead } from "../ui/Section.js";
import { ErrorState, Loading } from "../ui/States.js";
import { ROLE_LABEL } from "./Pick.js";

export function Overview({ projectId }: { projectId: string }) {
  const load = useApi<OverviewData>(`/projects/${projectId}/overview`);
  return (
    <>
      <PageHead
        title="Overview"
        description="What's approved in this project, and who approves it."
      />
      {load.state === "loading" && <Loading />}
      {load.state === "error" && <ErrorState error={load.error} onRetry={load.reload} />}
      {load.state === "ready" && <OverviewBody data={load.data} />}
    </>
  );
}

function OverviewBody({ data }: { data: OverviewData }) {
  const active = data.activeRevision;
  const counts = new Map(data.collections.map((c) => [c.key, c.count]));
  return (
    <>
      <SectionHead icon={CheckmarkBadge01Icon}>Approved context</SectionHead>
      <section className="tray">
        <div className="lift">
          <div className="item">
            <div>
              <div className="status">
                <Dot color={active === null ? "grey" : "green"} />
                <span className="word caps">
                  {active === null ? "Not approved yet" : "Approved"}
                </span>
                {active !== null && <span className="meta">{day(active.approvedAt)}</span>}
              </div>
              <div className="item-title">
                {active === null
                  ? "No approved context yet"
                  : `Revision ${String(active.revision)}, approved by ${active.approvedBy?.name ?? "a former member"}`}
              </div>
              <div className="item-sub">
                {active === null
                  ? "When the approver approves a first draft, it becomes the context every session reads."
                  : "Every session and every page here reads this revision."}
              </div>
            </div>
          </div>
        </div>
        <div className="strip">
          <div className="stats">
            <Stat label="Revision" value={active === null ? "None" : String(active.revision)} />
            <Stat label="Approver" value={data.approver?.name ?? "Not appointed"} />
            <Stat
              label="Your role"
              value={ROLE_LABEL[data.role]}
              sub={data.isApprover ? "approver" : undefined}
            />
            <Stat label="Company" value={data.project.company.name} />
          </div>
        </div>
      </section>

      <SectionHead icon={Layers01Icon}>Collections</SectionHead>
      <section className="card">
        <div className="grid3">
          {COLLECTIONS.map((c) => {
            const to = { name: "collection", projectId: data.project.id, key: c.key } as const;
            const n = counts.get(c.key) ?? 0;
            return (
              <Link key={c.key} className="cell" to={to}>
                <div className="cell-top">
                  <span className="ic">
                    <Icon icon={c.icon} size={16} />
                  </span>
                  <span className="label caps">{c.title}</span>
                </div>
                <div className="cell-value">
                  {String(n)}
                  <small>
                    {c.key === "reference"
                      ? n === 1
                        ? "document"
                        : "documents"
                      : n === 1
                        ? "record"
                        : "records"}
                  </small>
                </div>
                <div className="cell-text">{c.blurb}</div>
              </Link>
            );
          })}
        </div>
        {active !== null && (
          <div className="card-foot quiet">
            {plural(
              data.collections.reduce((s, c) => s + c.count, 0),
              "item",
            )}{" "}
            in revision {String(active.revision)}
          </div>
        )}
      </section>
    </>
  );
}

function Stat({ label, value, sub }: { label: string; value: string; sub?: string | undefined }) {
  return (
    <div>
      <div className="label caps">{label}</div>
      <div className="value">
        {value}
        {sub !== undefined && <small>{sub}</small>}
      </div>
    </div>
  );
}
