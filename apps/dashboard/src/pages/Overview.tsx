import {
  Activity01Icon,
  ArrowRight01Icon,
  CheckmarkBadge01Icon,
  Layers01Icon,
  Notification03Icon,
  UserMultiple02Icon,
} from "@hugeicons/core-free-icons";
import { COLLECTIONS } from "../collections.js";
import { day, plural } from "../format.js";
import { PageHead } from "../shell/Header.js";
import type { Route } from "../router.js";
import type { Overview as OverviewData } from "../types.js";
import { useApi } from "../useApi.js";
import { Icon } from "../ui/Icon.js";
import { Link } from "../ui/Link.js";
import { Dot } from "../ui/Marks.js";
import { SectionHead } from "../ui/Section.js";
import { ErrorState, Freshness, Loading } from "../ui/States.js";
import { ROLE_LABEL } from "./Pick.js";
import { verdict } from "./Room.js";

export function Overview({ projectId }: { projectId: string }) {
  const load = useApi<OverviewData>(`/projects/${projectId}/overview`, { live: true });
  return (
    <>
      <PageHead
        title="Overview"
        description="What's approved in this project, and who approves it."
      />
      {load.state === "loading" && <Loading />}
      {load.state === "error" && <ErrorState error={load.error} onRetry={load.reload} />}
      {load.state === "ready" && (
        <>
          <Freshness current={load.current} at={load.at} unconfirmed={load.unconfirmed} />
          <OverviewBody data={load.data} current={load.current} />
        </>
      )}
    </>
  );
}

function OverviewBody({ data, current }: { data: OverviewData; current: boolean }) {
  const active = data.activeRevision;
  const counts = new Map(data.collections.map((c) => [c.key, c.count]));
  return (
    <>
      <Attention data={data} />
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

      <Health data={data} current={current} />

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

      <Activity data={data} />
    </>
  );
}

/** What needs the caller now. Nothing is shown when nothing does. */
function Attention({ data }: { data: OverviewData }) {
  const p = data.project.id;
  const a = data.attention;
  const items: { to: Route; text: string }[] = [];
  if (a.awaitingMyDecision > 0) {
    items.push({
      to: { name: "reviews", projectId: p },
      text: `${plural(a.awaitingMyDecision, "proposal")} ${a.awaitingMyDecision === 1 ? "waits" : "wait"} for your decision`,
    });
  } else if (a.pendingReviews > 0) {
    items.push({
      to: { name: "reviews", projectId: p },
      text: `${plural(a.pendingReviews, "proposal")} in review`,
    });
  }
  if (a.accessRequests !== null && a.accessRequests > 0) {
    items.push({
      to: { name: "members", projectId: p },
      text: `${plural(a.accessRequests, "person", "people")} asking to join`,
    });
  }
  if (a.unreadThreads > 0) {
    items.push({
      to: { name: "threads", projectId: p },
      text: `${plural(a.unreadThreads, "thread")} with new messages`,
    });
  }
  if (items.length === 0) return null;
  return (
    <>
      <SectionHead icon={Notification03Icon}>Needs you</SectionHead>
      <section className="card">
        <ul className="rows">
          {items.map((i) => (
            <li key={i.text}>
              <Link className="row" to={i.to}>
                <Dot color="yellow" />
                <span className="row-main">
                  <span className="row-title">{i.text}</span>
                </span>
                <Icon icon={ArrowRight01Icon} size={16} />
              </Link>
            </li>
          ))}
        </ul>
      </section>
    </>
  );
}

/** Open rooms and their checks. Green only for a current, complete pass, on a current page. */
function Health({ data, current }: { data: OverviewData; current: boolean }) {
  const p = data.project.id;
  const { health } = data;
  return (
    <>
      <SectionHead
        icon={UserMultiple02Icon}
        aside={
          health.summary === "no_rooms"
            ? undefined
            : !current
              ? "Not current"
              : health.summary === "all_passing"
                ? "All checks passed"
                : health.more === true &&
                    health.rooms.every((r) => r.verification === "complete_passed")
                  ? "Not every room is shown"
                  : "Some checks need attention"
        }
      >
        Rooms and checks
      </SectionHead>
      <section className="card">
        {health.rooms.length === 0 ? (
          <p className="empty-row">
            No open rooms. Combined checks run inside rooms, so nothing here is verified yet.
          </p>
        ) : (
          // A verdict that changes on a re-read is said, with its room: only the row that changed.
          <ul className="rows" aria-live="polite">
            {health.rooms.map((r) => {
              const v = verdict(r.verification, current);
              return (
                <li key={r.id} aria-atomic="true">
                  <Link className="row" to={{ name: "room", projectId: p, roomId: r.id }}>
                    <Dot color={v.dot} />
                    <span className="row-main">
                      <span className="row-title">{r.title}</span>
                      <span className="row-sub wrap">{v.text}</span>
                    </span>
                    <span className="kind">{v.word}</span>
                  </Link>
                </li>
              );
            })}
          </ul>
        )}
        {health.more === true && (
          <div className="card-foot quiet">
            <Link className="link-quiet" to={{ name: "rooms", projectId: p }}>
              More rooms are open than are listed here. See all rooms.
            </Link>
          </div>
        )}
      </section>
    </>
  );
}

const DID: Record<string, string> = {
  "spec.approved": "approved a revision",
  "spec.rejected": "rejected a proposal",
  "spec.approval_requested": "asked for approval",
  "knowledge.moved_to_draft": "moved the project knowledge into a draft",
  "thread.opened": "started a thread",
  "share.published": "shared a note",
  "note.published": "published a note",
  "note.retired": "retired a note",
  "room.opened": "opened a room",
  "room.closed": "closed a room",
  "room.pinned": "set up a room's checks",
  "check_profile.approved": "approved the project's check",
  "room.participant_released": "released an absent session from a room",
  "member.added": "added a member",
  "member.removed": "removed a member",
  "member.authority_changed": "changed a member's role",
  "member.role_changed": "changed a member's work area",
  "file.shared": "shared a file",
  "project.created": "created the project",
};

function Activity({ data }: { data: OverviewData }) {
  if (data.activity.length === 0) return null;
  return (
    <>
      <SectionHead icon={Activity01Icon}>Recent activity</SectionHead>
      <section className="card">
        <ul className="rows">
          {data.activity.map((a, i) => (
            <li key={i} className="row static">
              <span className="row-main">
                <span className="row-sub wrap">
                  <span className="row-title">{a.actor}</span> {DID[a.action] ?? a.action}
                  {a.subject.title === null ? "" : `: ${a.subject.title}`}
                </span>
              </span>
              <span className="row-id">{day(a.at)}</span>
            </li>
          ))}
        </ul>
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
