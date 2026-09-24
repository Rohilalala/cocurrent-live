import {
  Clock01Icon,
  InformationCircleIcon,
  Link01Icon,
  TextAlignLeftIcon,
} from "@hugeicons/core-free-icons";
import { collectionMeta } from "../collections.js";
import { day } from "../format.js";
import { PageHead } from "../shell/Header.js";
import type { RecordView } from "../types.js";
import { useApi } from "../useApi.js";
import { Link } from "../ui/Link.js";
import { Dot } from "../ui/Marks.js";
import { SectionHead } from "../ui/Section.js";
import { Empty, ErrorState, Loading } from "../ui/States.js";
import { Discuss } from "./Threads.js";

export function Record({ projectId, recordId }: { projectId: string; recordId: string }) {
  const load = useApi<RecordView>(`/projects/${projectId}/records/${encodeURIComponent(recordId)}`);
  if (load.state !== "ready") {
    return (
      <>
        <PageHead
          title={recordId}
          crumb={<Link to={{ name: "overview", projectId }}>Overview</Link>}
        />
        {load.state === "loading" ? (
          <Loading />
        ) : (
          <ErrorState error={load.error} onRetry={load.reload} />
        )}
      </>
    );
  }
  const { record, revision, approvedBy, approvedAt } = load.data;
  const meta = collectionMeta(record.collection);
  return (
    <>
      <PageHead
        title={record.title}
        description={<span className="mono">{record.id}</span>}
        actions={
          <Discuss
            projectId={projectId}
            subjectRef={`record:${record.id}`}
            label={`the record ${record.title}`}
          />
        }
        crumb={
          <Link to={{ name: "collection", projectId, key: record.collection }}>
            {meta?.title ?? record.collection}
          </Link>
        }
      />
      <section className="tray approved">
        <div className="lift">
          <div className="item">
            <div>
              <div className="status">
                <Dot color="green" />
                <span className="word caps">Approved context</span>
              </div>
              <div className="item-title">
                Active revision {String(revision)}, approved by{" "}
                {approvedBy?.name ?? "a former member"} on {day(approvedAt)}
              </div>
            </div>
          </div>
        </div>
      </section>
      {record.kind === "reference" ? (
        <ReferenceBody view={load.data} />
      ) : (
        <NodeBody view={load.data} projectId={projectId} />
      )}
    </>
  );
}

function ReferenceBody({ view }: { view: RecordView }) {
  return (
    <>
      <SectionHead icon={TextAlignLeftIcon}>Document</SectionHead>
      <section className="card">
        <dl className="facts">
          <dt>Path</dt>
          <dd className="mono">{view.record.path}</dd>
          <dt>SHA-256</dt>
          <dd className="mono wrap">{view.record.sha256}</dd>
        </dl>
        {view.content === null || view.content === undefined ? (
          <Empty title="Text not stored">
            This revision records the document's path and fingerprint. Its text wasn't uploaded with
            the draft.
          </Empty>
        ) : (
          <pre className="doc">{view.content}</pre>
        )}
      </section>
    </>
  );
}

/** Each relation as read from this record: [when it points out, when it points in]. */
const RELATION_PHRASES: Record<string, [string, string]> = {
  implements: ["Implements", "Implemented by"],
  affects: ["Affects", "Affected by"],
  depends_on: ["Depends on", "Needed by"],
  provides: ["Provides", "Provided by"],
  consumes: ["Consumes", "Consumed by"],
  governed_by: ["Governed by", "Governs"],
  accepted_by: ["Accepted by", "Accepts"],
  verified_by: ["Verified by", "Verifies"],
};

function relationPhrase(type: string, direction: "in" | "out"): string {
  const phrases = RELATION_PHRASES[type];
  if (phrases !== undefined) return direction === "out" ? phrases[0] : phrases[1];
  const words = type.replaceAll("_", " ");
  return direction === "out" ? words : `${words} (from)`;
}

const DETAIL_LABELS: Record<string, string> = {
  contractText: "Contract",
  acceptanceText: "Acceptance",
  checkProfileId: "Check profile",
};

function NodeBody({ view, projectId }: { view: RecordView; projectId: string }) {
  const r = view.record;
  const details = Object.entries(r.details ?? {}).filter(
    ([, v]) => typeof v === "string" && v !== "",
  ) as [string, string][];
  return (
    <>
      <SectionHead icon={TextAlignLeftIcon}>Description</SectionHead>
      <section className="card">
        <p className="prose">{r.description === "" ? "No description." : r.description}</p>
        {details.map(([k, v]) => (
          <div key={k} className="detail">
            <div className="label caps">{DETAIL_LABELS[k] ?? k}</div>
            <p className="prose">{v}</p>
          </div>
        ))}
      </section>

      <SectionHead icon={InformationCircleIcon}>Details</SectionHead>
      <section className="card">
        <dl className="facts">
          <dt>Kind</dt>
          <dd>{r.kind}</dd>
          {r.priority !== undefined && (
            <>
              <dt>Priority</dt>
              <dd>{r.priority}</dd>
            </>
          )}
          <dt>Paths</dt>
          <dd className="mono">
            {(r.paths ?? []).length === 0 ? "None" : (r.paths ?? []).join(", ")}
          </dd>
          <dt>Sources</dt>
          <dd className="mono">
            {(r.sourceRefs ?? []).length === 0 ? "None" : (r.sourceRefs ?? []).join(", ")}
          </dd>
          {r.tags.length > 0 && (
            <>
              <dt>Tags</dt>
              <dd>{r.tags.join(", ")}</dd>
            </>
          )}
        </dl>
      </section>

      <SectionHead icon={Link01Icon}>Relations</SectionHead>
      <section className="card">
        {view.relations.length === 0 && (
          <Empty title="No relations">Nothing else in this revision links to this record.</Empty>
        )}
        <ul className="rows">
          {view.relations.map((rel) => (
            <li key={`${rel.direction}-${rel.type}-${rel.id}`}>
              <Link className="row" to={{ name: "record", projectId, recordId: rel.id }}>
                <span className="rel caps">{relationPhrase(rel.type, rel.direction)}</span>
                <span className="row-main">
                  <span className="row-title">{rel.title}</span>
                </span>
                <span className="row-id mono">{rel.id}</span>
              </Link>
            </li>
          ))}
        </ul>
      </section>

      <SectionHead icon={Clock01Icon}>History</SectionHead>
      <section className="card">
        <ul className="rows">
          {view.history.map((h, i) => {
            const older = view.history[i + 1];
            const was = older?.present === true;
            const what = h.present
              ? was
                ? h.changed
                  ? "Changed"
                  : "Unchanged"
                : "Added"
              : was
                ? "Removed"
                : "Not in this revision";
            return (
              <li key={h.revision} className="row static">
                <Dot color={!h.present ? "grey" : h.changed ? "yellow" : "ink"} />
                <span className="row-main">
                  <span className="row-title">Revision {String(h.revision)}</span>
                  <span className="row-sub">
                    {what}, approved by {h.approvedBy?.name ?? "a former member"}
                  </span>
                </span>
                <span className="row-id mono">{day(h.approvedAt)}</span>
              </li>
            );
          })}
        </ul>
      </section>
    </>
  );
}
