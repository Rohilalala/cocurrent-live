import { Search01Icon } from "@hugeicons/core-free-icons";
import { useState } from "react";
import { collectionMeta } from "../collections.js";
import { plural } from "../format.js";
import { PageHead } from "../shell/Header.js";
import type { CollectionList } from "../types.js";
import { useApi } from "../useApi.js";
import { Icon } from "../ui/Icon.js";
import { Link } from "../ui/Link.js";
import { Empty, ErrorState, Loading } from "../ui/States.js";

export function Collection({
  projectId,
  collectionKey,
}: {
  projectId: string;
  collectionKey: string;
}) {
  const meta = collectionMeta(collectionKey);
  const load = useApi<CollectionList>(
    `/projects/${projectId}/collections/${encodeURIComponent(collectionKey)}`,
  );
  const [filter, setFilter] = useState("");
  const title = meta?.title ?? "Collection";
  const revision = load.state === "ready" ? load.data.revision : null;

  return (
    <>
      <PageHead
        title={title}
        description={meta?.blurb}
        crumb={<Link to={{ name: "overview", projectId }}>Overview</Link>}
        actions={revision !== null && <span className="tag">Revision {String(revision)}</span>}
      />
      <div className="page-body">
        {load.state === "loading" && <Loading />}
        {load.state === "error" && <ErrorState error={load.error} onRetry={load.reload} />}
        {load.state === "ready" && load.data.revision === null && (
          <div className="card">
            <Empty title="Nothing approved yet">
              Records appear here once the approver approves the project's first revision.
            </Empty>
          </div>
        )}
        {load.state === "ready" && load.data.revision !== null && (
          <Records
            projectId={projectId}
            data={load.data}
            filter={filter}
            setFilter={setFilter}
            title={title}
          />
        )}
      </div>
    </>
  );
}

function Records({
  projectId,
  data,
  filter,
  setFilter,
  title,
}: {
  projectId: string;
  data: CollectionList;
  filter: string;
  setFilter: (v: string) => void;
  title: string;
}) {
  const q = filter.trim().toLowerCase();
  const shown =
    q === ""
      ? data.records
      : data.records.filter((r) => `${r.id} ${r.title}`.toLowerCase().includes(q));
  const reference = data.collection.key === "reference";
  if (data.records.length === 0) {
    return (
      <div className="card">
        <Empty title={`No ${title.toLowerCase()} in revision ${String(data.revision)}`}>
          Drafts that add them appear here once they're approved.
        </Empty>
      </div>
    );
  }
  return (
    <section className="card">
      <div className="card-head">
        <span>{plural(data.records.length, reference ? "document" : "record")}</span>
        <label className="filter end">
          <Icon icon={Search01Icon} size={15} />
          <span className="visually-hidden">Filter {title.toLowerCase()}</span>
          <input
            className="filter-input"
            placeholder="Filter by id or title"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          />
        </label>
      </div>
      {shown.length === 0 && (
        <div className="empty-row" role="status">
          Nothing matches “{filter}”.
        </div>
      )}
      <ul className="rows">
        {shown.map((r) => (
          <li key={r.id}>
            <Link className="row" to={{ name: "record", projectId, recordId: r.id }}>
              <span className="row-main">
                <span className="row-title">{r.title}</span>
                {r.summary !== "" && <span className="row-sub">{r.summary}</span>}
              </span>
              {!reference && <span className="kind">{r.kind}</span>}
              <span className="row-id mono">{r.id}</span>
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}
