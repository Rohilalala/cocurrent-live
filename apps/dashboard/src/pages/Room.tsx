import {
  ArrowDataTransferHorizontalIcon,
  CheckListIcon,
  ShieldUserIcon,
  UserMultiple02Icon,
} from "@hugeicons/core-free-icons";
import { useCallback, useState, type FormEvent } from "react";
import { api } from "../api.js";
import { day, plural, time } from "../format.js";
import { PageHead } from "../shell/Header.js";
import type { CheckReport, RoomChecksView, RoomView, VerificationState } from "../types.js";
import { useAction, useApi } from "../useApi.js";
import { Dialog } from "../ui/Dialog.js";
import { Link } from "../ui/Link.js";
import { Dot, initials, type DotColor } from "../ui/Marks.js";
import { SectionHead } from "../ui/Section.js";
import { Empty, ErrorState, FormError, Loading, staleness } from "../ui/States.js";
import { StartingCommit, whyUnchecked } from "./Checks.js";
import { Discuss } from "./Threads.js";

/** Verification in words. Only a current, complete pass is ever green (D8, slice 5.4). */
export const VERIFICATION: Record<
  VerificationState,
  { word: string; text: string; dot: DotColor }
> = {
  setup_required: {
    word: "Checks not set up",
    text: "This room has no starting commit and approved check, or the server can't run it, so nothing here is verified.",
    dot: "grey",
  },
  awaiting_participants: {
    word: "Waiting for work",
    text: "No session has contributed work to check yet.",
    dot: "grey",
  },
  pending: { word: "Checking", text: "Combined checks are queued or running.", dot: "yellow" },
  stale: {
    word: "Out of date",
    text: "Work changed after the last check; it has to run again.",
    dot: "yellow",
  },
  incomplete: {
    word: "Incomplete",
    text: "Required work was left out, or coverage is limited, so the result doesn't cover everything.",
    dot: "yellow",
  },
  complete_passed: {
    word: "Checks passed",
    text: "The current combined work passed its checks.",
    dot: "green",
  },
  complete_failed: {
    word: "Checks failed",
    text: "The current combined work failed its checks.",
    dot: "red",
  },
};

/**
 * A verdict as a page may show it. One that can't be confirmed as current is never green: it
 * keeps the last known verdict in words (CR-03).
 */
export function verdict(
  state: VerificationState,
  current: boolean,
): { word: string; text: string; dot: DotColor } {
  if (current) return VERIFICATION[state];
  return {
    word: "Not current",
    text: `Last known: ${VERIFICATION[state].word}. It may have changed since.`,
    dot: "grey",
  };
}

const UNREACHABLE = {
  word: "Checks service not reachable",
  text: "Nothing can be checked or confirmed now. The person who runs the server starts it again.",
  dot: "grey",
} as const;

const OUTCOME: Record<string, string> = {
  passed: "passed",
  failed: "failed",
  incomplete: "didn't cover everything",
  conflict: "found conflicting work",
  setup_required: "couldn't run",
  cancelled: "was stopped",
};

const listed = (names: readonly string[]) =>
  names.length < 2
    ? (names[0] ?? "")
    : `${names.slice(0, -1).join(", ")} and ${names.at(-1) ?? ""}`;

/**
 * The check line in words: what the last finished check found and about whose work, and what is
 * happening to the newest. Only the headline ever says the room passes.
 */
export function checkLines({
  state,
  check,
  lastCheck,
}: Pick<RoomView["verification"], "state" | "check" | "lastCheck">): string[] {
  const lines: string[] = [];
  if (lastCheck != null) {
    const said = `The last finished check ${OUTCOME[lastCheck.status] ?? lastCheck.status}, at ${time(Date.parse(lastCheck.at))}`;
    lines.push(
      lastCheck.current
        ? `${said}, on the work as it is now.`
        : lastCheck.newer.length > 0
          ? `${said}, before the latest save of ${listed(lastCheck.newer)}.`
          : `${said}, on earlier work.`,
    );
  }
  if (check?.state === "running") {
    lines.push(
      state === "pending"
        ? `The newest work is being checked now, since ${time(Date.parse(check.since))}.`
        : `An earlier save is being checked, since ${time(Date.parse(check.since))}; the newest work is next.`,
    );
  } else if (check?.state === "waiting") {
    lines.push(`The newest work is waiting to be checked, since ${time(Date.parse(check.since))}.`);
  }
  return lines;
}

/** Saved files a check says something about, each with whose it is. */
function SavedFiles({ label, files, more = 0 }: { label: string; files: CheckReport["files"]; more?: number }) {
  return (
    <ul aria-label={label}>
      {files.map((f) => (
        <li key={f.path}>
          <bdi className="mono">{f.path}</bdi>
          {f.who.length > 0 && `, saved by ${listed(f.who)}`}
        </li>
      ))}
      {more > 0 && <li>and {plural(more, "more file")}</li>}
    </ul>
  );
}

/**
 * Why the last finished check did not pass, and what of the saved work it did not take. Outside
 * the status region: what a check printed is read on demand, never announced.
 */
export function CheckWhy({ report }: { report: CheckReport }) {
  return (
    <div className="check-why">
      {report.reason !== undefined && <p>Why it didn&apos;t pass: {report.reason}.</p>}
      {report.files.length > 0 && (
        <SavedFiles label="Files that clash" files={report.files} more={report.moreFiles} />
      )}
      {report.leftOut !== undefined && (
        <>
          <p>Saved files the check did not look at:</p>
          <SavedFiles label="Files not looked at" files={report.leftOut} more={report.moreLeftOut} />
        </>
      )}
      {report.replaced !== undefined && (
        <>
          <p>The check used its own protected copy instead of these saved files:</p>
          <SavedFiles label="Files replaced" files={report.replaced} more={report.moreReplaced} />
        </>
      )}
      {report.output !== null && (
        <details>
          <summary>Output of the check</summary>
          <p>Printed by the project&apos;s code, so read it as that code&apos;s own words.</p>
          <pre className="check-output" dir="ltr" tabIndex={0} role="region" aria-label="Check output">
            {report.output}
          </pre>
        </details>
      )}
      {report.outputExpired && <p>The output of this check has expired.</p>}
    </div>
  );
}

const STATE = { active: "Working", paused: "Paused", finished: "Finished", left: "Left" } as const;
const PRESENCE = { observed: "seen now", stale: "seen a while ago", absent: "not seen" } as const;
/** Presence as of the last answer, for a page that can't confirm it is current. */
const PRESENCE_THEN = {
  observed: "seen at the last update",
  stale: "seen a while before the last update",
  absent: "not seen at the last update",
} as const;
const STEP = { todo: "To do", doing: "Doing", blocked: "Blocked", done: "Done" } as const;

export function Room({ projectId, roomId }: { projectId: string; roomId: string }) {
  const load = useApi<RoomView>(`/projects/${projectId}/rooms/${roomId}`, { live: true });
  const [closing, setClosing] = useState(false);
  const [releasing, setReleasing] = useState<RoomView["participants"][number] | null>(null);
  const [settingUp, setSettingUp] = useState(false);
  const crumb = <Link to={{ name: "rooms", projectId }}>Rooms</Link>;
  if (load.state !== "ready") {
    return (
      <>
        <PageHead title="Room" crumb={crumb} />
        {load.state === "loading" ? (
          <Loading />
        ) : (
          <ErrorState error={load.error} onRetry={load.reload} />
        )}
      </>
    );
  }
  const { room, participants, plan, handoffs, verification, canClose, canRelease, checks } =
    load.data;
  const { current } = load;
  // A silent checks service is its own headline: nothing was taken away, nothing can be confirmed.
  // A failure that was recorded stays one.
  const silent =
    current && checks?.state === "unreachable" && verification.state !== "complete_failed";
  const v = silent ? UNREACHABLE : verdict(verification.state, current);
  // Setup reasons name server configuration; the headline already says checks aren't set up.
  const reasons = verification.reasons.filter((r) => r.code !== "SETUP_REQUIRED");
  const nameOf = (participantId: string) =>
    participants.find((x) => x.participantId === participantId)?.user?.name ?? "A session";
  return (
    <>
      <PageHead
        title={room.title}
        crumb={crumb}
        description={`${room.state === "closed" ? "Closed" : "Open"} room at approved revision ${String(room.specRevision)}, opened ${day(room.createdAt)}`}
        actions={
          <>
            <Discuss
              projectId={projectId}
              subjectRef={`room:${room.id}`}
              label={`the room ${room.title}`}
            />
            {canClose && (
              <button className="btn-line caps" onClick={() => setClosing(true)}>
                Close room
              </button>
            )}
          </>
        }
      />
      <div className="page-body">
        <section className="tray">
          <div className="lift">
            <div className="item">
              {/* One status region: a changed verdict, or why it isn't current, is announced once. */}
              <div role="status">
                <div className="status">
                  <Dot color={v.dot} />
                  <span className="word">{v.word}</span>
                  {current && !silent && (verification.candidate?.excluded ?? 0) > 0 && (
                    <span className="meta">
                      {plural(verification.candidate?.excluded ?? 0, "session")} left out
                    </span>
                  )}
                </div>
                <div className="item-sub">
                  {v.text}
                  {!current && ` ${staleness(load.at, load.unconfirmed)}`}
                </div>
                {/* Only from an answer that is current: "being checked now" must be true. With the
                    checks service silent nothing is being checked or confirmed. */}
                {current &&
                  !silent &&
                  checkLines(verification).map((line) => (
                    <div key={line} className="item-sub">
                      {line}
                    </div>
                  ))}
              </div>
            </div>
            {current && !silent && verification.lastCheck?.report !== undefined && (
              <CheckWhy report={verification.lastCheck.report} />
            )}
          </div>
          {reasons.length > 0 && (
            <ul className="reasons">
              {reasons.slice(0, 8).map((r, i) => (
                <li key={i}>
                  <span className="mono">{r.code}</span> {r.detail}
                </li>
              ))}
            </ul>
          )}
        </section>

        {checks !== undefined && (
          <CheckedAgainst
            projectId={projectId}
            checks={checks}
            closed={room.state === "closed"}
            onSetUp={() => setSettingUp(true)}
          />
        )}

        <SectionHead icon={UserMultiple02Icon} aside={plural(participants.length, "session")}>
          Sessions
        </SectionHead>
        <section className="card">
          {participants.length === 0 ? (
            <p className="empty-row">
              No session has joined. Sessions join from Claude Code or Codex.
            </p>
          ) : (
            <ul className="rows">
              {participants.map((x) => (
                <li key={x.participantId} className="row static top">
                  <span className="avatar" aria-hidden="true">
                    {initials(x.user?.name ?? "?")}
                  </span>
                  <span className="row-main">
                    <span className="row-title">
                      {x.user?.name ?? "A former member"}{" "}
                      <span className="muted">works on {x.taskRole}</span>
                    </span>
                    <span className="row-sub wrap">
                      {x.removed ? "No longer in the project" : STATE[x.state]},{" "}
                      {x.lastHeartbeatAt === null && x.presence !== "absent"
                        ? "joined, companion not seen yet"
                        : (current ? PRESENCE : PRESENCE_THEN)[x.presence]}
                      {x.claims.length === 0 ? ", claims nothing" : ""}
                    </span>
                    {x.claims.length > 0 && (
                      <ul className="claims">
                        {x.claims.map((c, i) => (
                          <li key={i} className="mono">
                            {c.value}
                            {c.mode === "exclusive" ? "" : ` (${c.mode})`}
                          </li>
                        ))}
                      </ul>
                    )}
                    {x.captureBlocked !== null && (
                      <span className="row-sub wrap conflict">
                        Saves are not reaching the room ({x.captureBlocked}); verification leaves
                        this session out
                      </span>
                    )}
                    {x.requested !== null && (
                      <span className="row-sub wrap conflict">
                        Asked for scope another session holds (
                        {plural(x.requested.conflicts.length, "conflict")}), not granted
                      </span>
                    )}
                  </span>
                  <span className="kind">{x.contribution}</span>
                  {canRelease &&
                    current &&
                    (x.state === "active" || x.state === "paused") &&
                    x.presence === "absent" && (
                      <button
                        className="btn-line caps"
                        aria-label={`Release ${x.user?.name ?? "this session"}`}
                        onClick={() => setReleasing(x)}
                      >
                        Release
                      </button>
                    )}
                </li>
              ))}
            </ul>
          )}
        </section>

        <SectionHead
          icon={CheckListIcon}
          aside={plan.length > 0 ? plural(plan.length, "step") : undefined}
        >
          Plan
        </SectionHead>
        <section className="card">
          {plan.length === 0 ? (
            <p className="empty-row">Sessions add plan steps as they work.</p>
          ) : (
            <ul className="rows">
              {plan.map((s) => (
                <li key={s.stepId} className="row static">
                  <Dot
                    color={
                      s.state === "done"
                        ? "ink"
                        : s.state === "blocked"
                          ? "red"
                          : s.state === "doing"
                            ? "yellow"
                            : "grey"
                    }
                  />
                  <span className="row-main">
                    <span className="row-title">{s.title}</span>
                    <span className="row-sub">{nameOf(s.owner)}</span>
                  </span>
                  <span className="kind">{STEP[s.state]}</span>
                </li>
              ))}
            </ul>
          )}
        </section>

        <SectionHead icon={ArrowDataTransferHorizontalIcon}>Handoffs</SectionHead>
        <section className="card">
          {handoffs.length === 0 ? (
            <p className="empty-row">No work has been handed over in this room.</p>
          ) : (
            <ul className="rows">
              {handoffs.map((h) => (
                <li key={h.id} className="row static">
                  <span className="row-main">
                    <span className="row-title">
                      {h.from?.name ?? "A session"} to{" "}
                      {h.to.taskRole !== undefined && h.to.taskRole !== null
                        ? `whoever works on ${h.to.taskRole}`
                        : "a named session"}
                    </span>
                    <span className="row-sub wrap">
                      {h.summary} <span className="mono">{h.paths.join(", ")}</span>
                    </span>
                  </span>
                  <span className="kind">{h.state}</span>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
      {releasing !== null && (
        <ReleaseParticipant
          projectId={projectId}
          roomId={room.id}
          participantId={releasing.participantId}
          name={releasing.user?.name ?? "This session"}
          onClose={() => setReleasing(null)}
          onDone={() => {
            setReleasing(null);
            load.reload();
          }}
        />
      )}
      {settingUp && (
        <SetUpChecks
          projectId={projectId}
          roomId={room.id}
          onClose={() => setSettingUp(false)}
          onDone={() => {
            setSettingUp(false);
            load.reload();
          }}
        />
      )}
      {closing && (
        <CloseRoom
          projectId={projectId}
          roomId={room.id}
          title={room.title}
          working={
            participants.filter((x) => !x.removed && (x.state === "active" || x.state === "paused"))
              .length
          }
          onClose={() => setClosing(false)}
          onDone={() => {
            setClosing(false);
            load.reload();
          }}
        />
      )}
    </>
  );
}

/** The commit and the approved check a room is checked with, or why it has none. */
function CheckedAgainst({
  projectId,
  checks,
  closed,
  onSetUp,
}: {
  projectId: string;
  checks: RoomChecksView;
  closed: boolean;
  onSetUp: () => void;
}) {
  const { pinned, state } = checks;
  const link = <Link to={{ name: "checks", projectId }}>the Checks page</Link>;
  return (
    <>
      <SectionHead icon={CheckListIcon}>Checked against</SectionHead>
      <section className="card">
        {pinned === null ? (
          <div className="pad-all stack">
            <p className="hint">
              {closed
                ? "This room was closed without checks."
                : state === "approved"
                  ? "This room opened without checks. It can be given them now."
                  : whyUnchecked(state, checks.approver)}{" "}
              See {link}.
            </p>
            {checks.canPin && state === "approved" && (
              <div>
                <button className="btn-line caps" type="button" onClick={onSetUp}>
                  Set up checks
                </button>
              </div>
            )}
          </div>
        ) : (
          <>
            <dl className="facts">
              <dt>Starting commit</dt>
              <dd className="wrap">
                <span className="mono">{pinned.baseCommit}</span>
                {pinned.subject !== null && (
                  <>
                    {" "}
                    <bdi>{pinned.subject}</bdi>
                    {pinned.committedAt !== null && `, ${day(pinned.committedAt)}`}
                  </>
                )}
              </dd>
              {pinned.check !== null && (
                <>
                  <dt>Check</dt>
                  <dd className="mono wrap">{pinned.check.commands.join("; ")}</dd>
                  <dt>Approved</dt>
                  <dd>
                    by <bdi>{pinned.check.approvedBy ?? "a former member"}</bdi> on{" "}
                    {day(pinned.check.approvedAt)}, digest{" "}
                    <span className="mono">{pinned.check.digest.slice(0, 12)}</span>. See {link}.
                  </dd>
                </>
              )}
            </dl>
            {pinned.check !== null &&
              !pinned.check.configured &&
              !closed &&
              state !== "unreachable" && (
                <p className="pad-all hint">
                  The server is no longer configured with this check, so new work here isn't
                  checked. Open a new room.
                </p>
              )}
          </>
        )}
      </section>
    </>
  );
}

function SetUpChecks({
  projectId,
  roomId,
  onClose,
  onDone,
}: {
  projectId: string;
  roomId: string;
  onClose: () => void;
  onDone: () => void;
}) {
  const [commit, setCommit] = useState<string>();
  const pin = useAction(
    useCallback(
      (body: { baseCommit?: string }) =>
        api(`/projects/${projectId}/rooms/${roomId}/pins`, { method: "POST", body }),
      [projectId, roomId],
    ),
  );
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const done = await pin.run(commit === undefined ? {} : { baseCommit: commit });
    if (done !== undefined) onDone();
  };
  return (
    <Dialog open title="Set up checks" onClose={onClose}>
      <form className="stack" onSubmit={submit}>
        <p className="hint">
          This is set once. To start from another commit later, open a new room.
        </p>
        <StartingCommit projectId={projectId} chosen={commit} onChange={setCommit} autoFocus />
        <FormError error={pin.error} />
        <div className="modal-actions">
          <button className="btn-line caps" type="button" onClick={onClose}>
            Cancel
          </button>
          <button
            className="btn-dark caps"
            type="submit"
            disabled={pin.busy || commit === undefined}
          >
            Set up checks
          </button>
        </div>
      </form>
    </Dialog>
  );
}

function CloseRoom({
  projectId,
  roomId,
  title,
  working,
  onClose,
  onDone,
}: {
  projectId: string;
  roomId: string;
  title: string;
  working: number;
  onClose: () => void;
  onDone: () => void;
}) {
  const close = useAction(
    useCallback(
      () => api(`/projects/${projectId}/rooms/${roomId}/close`, { method: "POST", body: {} }),
      [projectId, roomId],
    ),
  );
  return (
    <Dialog open title={`Close ${title}`} onClose={onClose}>
      <div className="stack">
        {working > 0 ? (
          <Empty icon={ShieldUserIcon} title="People are still working here">
            {plural(working, "session")} still active or paused. Each finishes or leaves the room
            first, or you release a session that's away; closing never takes claims away.
          </Empty>
        ) : (
          <p className="hint">
            A closed room takes no new sessions, and its checks stop. Its history stays readable.
          </p>
        )}
        <FormError error={close.error} />
        <div className="modal-actions">
          <button className="btn-line caps" type="button" onClick={onClose}>
            Keep open
          </button>
          <button
            className="btn-dark caps"
            disabled={close.busy || working > 0}
            onClick={() =>
              void close.run().then((done) => {
                if (done !== undefined) onDone();
              })
            }
          >
            Close room
          </button>
        </div>
      </div>
    </Dialog>
  );
}

/**
 * HD-C: a PM releases a session whose companion hasn't been seen, with a reason. It is that
 * session's own leave: its claims go, its saved work stays, its place in the room ends.
 */
function ReleaseParticipant({
  projectId,
  roomId,
  participantId,
  name,
  onClose,
  onDone,
}: {
  projectId: string;
  roomId: string;
  participantId: string;
  name: string;
  onClose: () => void;
  onDone: () => void;
}) {
  const [reason, setReason] = useState("");
  const release = useAction(
    useCallback(
      (body: Record<string, unknown>) =>
        api(`/projects/${projectId}/rooms/${roomId}/participants/${participantId}/release`, {
          method: "POST",
          body,
        }),
      [projectId, roomId, participantId],
    ),
  );
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const done = await release.run({ reason: reason.trim() });
    if (done !== undefined) onDone();
  };
  return (
    <Dialog open title={`Release ${name}`} onClose={onClose}>
      <form className="stack" onSubmit={submit}>
        <p className="hint">
          This session hasn't been seen for a while. Releasing it frees everything it claims and
          ends its place in this room, as if it had left. Work it already saved stays in the room.
        </p>
        <div className="field">
          <label htmlFor="release-reason">Reason</label>
          <textarea
            id="release-reason"
            className="input area"
            rows={3}
            maxLength={500}
            required
            autoFocus
            value={reason}
            onChange={(e) => setReason(e.target.value)}
          />
        </div>
        <FormError error={release.error} />
        <div className="modal-actions">
          <button className="btn-line caps" type="button" onClick={onClose}>
            Keep
          </button>
          <button className="btn-dark caps" type="submit" disabled={release.busy}>
            Release
          </button>
        </div>
      </form>
    </Dialog>
  );
}
