import {
  Alert02Icon,
  GitCompareIcon,
  SentIcon,
  Task01Icon,
  Tick02Icon,
  UserGroupIcon,
} from "@hugeicons/core-free-icons";
import { useCallback, useState, type FormEvent } from "react";
import { api, ApiError } from "../api.js";
import { collectionMeta } from "../collections.js";
import { day, plural } from "../format.js";
import { useProject } from "../session.js";
import { PageHead } from "../shell/Header.js";
import type { Change, GraphNode, ReviewView } from "../types.js";
import { useAction, useApi } from "../useApi.js";
import { Dialog } from "../ui/Dialog.js";
import { Icon } from "../ui/Icon.js";
import { Link } from "../ui/Link.js";
import { SectionHead } from "../ui/Section.js";
import { Empty, ErrorState, Loading, problem } from "../ui/States.js";
import { StatusMark, proposalStatus, proposalTitle } from "./Reviews.js";
import { Discuss } from "./Threads.js";

const FIELDS: readonly [keyof GraphNode, string][] = [
  ["title", "Title"],
  ["description", "Description"],
  ["kind", "Kind"],
  ["priority", "Priority"],
  ["verification", "Verification"],
  ["sourceRefs", "Sources"],
  ["paths", "Paths"],
  ["tags", "Tags"],
  ["details", "Details"],
];

const show = (value: unknown): string => {
  if (Array.isArray(value)) return value.length === 0 ? "none" : value.join(", ");
  if (typeof value === "object" && value !== null) {
    const parts = Object.entries(value).filter(([, v]) => v !== "");
    return parts.length === 0 ? "none" : parts.map(([k, v]) => `${k}: ${String(v)}`).join("; ");
  }
  return String(value ?? "");
};

/**
 * A decision refused because the proposal or the approved revision moved on: what this page shows
 * is out of date, so it is read again and the decision has to start over from what's there now.
 */
export function staleDecision(error: ApiError): boolean {
  return (
    error.reason === "REVISION_CONFLICT" ||
    error.reason === "DIGEST_MISMATCH" ||
    error.reason === "PROPOSAL_NOT_PENDING"
  );
}

export function Review({ projectId, proposalId }: { projectId: string; proposalId: string }) {
  const project = useProject(projectId);
  const load = useApi<ReviewView>(`/projects/${projectId}/spec/proposals/${proposalId}`);
  const [deciding, setDeciding] = useState<"approve" | "reject" | null>(null);
  const [outdated, setOutdated] = useState<ApiError | null>(null);
  const { reload } = load;
  // The dialog closes: approving whatever the re-read brings is not approving what was reviewed.
  const onStale = useCallback(
    (error: ApiError) => {
      setDeciding(null);
      setOutdated(error);
      reload();
    },
    [reload],
  );
  const decideNow = (verb: "approve" | "reject") => {
    setOutdated(null);
    setDeciding(verb);
  };
  const [requested, setRequested] = useState<string | null>(null);
  const request = useAction(
    useCallback(
      () =>
        api<{ link: string; approver: { name: string } | null }>(
          `/projects/${projectId}/spec/proposals/${proposalId}/request-approval`,
          { method: "POST", body: {} },
        ),
      [projectId, proposalId],
    ),
  );

  if (load.state !== "ready") {
    return (
      <>
        <PageHead title="Review" crumb={<Link to={{ name: "reviews", projectId }}>Review</Link>} />
        {load.state === "loading" ? (
          <Loading />
        ) : (
          <ErrorState error={load.error} onRetry={load.reload} />
        )}
      </>
    );
  }
  const { proposal: p, diff, changes, sessions, approver, canDecide } = load.data;
  const status = proposalStatus(p);
  const pending = p.state === "pending";
  const contributor = project?.role === "pm" || project?.role === "engineer";
  const blocking = load.data.diagnostics.filter((d) => d.severity === "error");

  return (
    <>
      <PageHead
        title={proposalTitle(p)}
        crumb={<Link to={{ name: "reviews", projectId }}>Review</Link>}
        description={`${p.submittedBy?.name ?? "A former member"}${p.submittedVia === "device" ? " from a session" : ""}, ${day(p.submittedAt)}, based on revision ${String(p.baseRevision)}`}
        actions={
          <>
            <Discuss
              projectId={projectId}
              subjectRef={`proposal:${p.id}`}
              label={`the proposal ${proposalTitle(p)}`}
            />
            {pending && canDecide ? (
              // An out-of-date proposal can only be rejected, which closes it.
              <>
                <button className="btn-line caps" onClick={() => decideNow("reject")}>
                  Reject
                </button>
                {!p.stale && (
                  <button
                    className="btn-dark caps"
                    onClick={() => decideNow("approve")}
                    disabled={!p.approvable}
                  >
                    Approve <Icon icon={Tick02Icon} size={15} />
                  </button>
                )}
              </>
            ) : pending && contributor && !canDecide && !p.stale && approver !== null ? (
              <button
                className="btn-dark caps"
                disabled={request.busy}
                onClick={() =>
                  void request
                    .run()
                    .then(
                      (r) => r !== undefined && setRequested(r.approver?.name ?? "the approver"),
                    )
                }
              >
                Request approval <Icon icon={SentIcon} size={15} />
              </button>
            ) : undefined}
          </>
        }
      />
      {requested !== null && (
        <p className="notice" role="status">
          Approval requested from {requested}. They'll find it here in Review.
        </p>
      )}
      {request.error !== null && (
        <p className="error-text banner" role="alert">
          {problem(request.error)}
        </p>
      )}
      {outdated !== null && (
        <p className="error-text banner" role="alert">
          {problem(outdated)}
        </p>
      )}

      <section className="tray approved">
        <div className="lift">
          <div className="item">
            <div>
              <div className="status">
                <StatusMark mark={status.mark} />
                <span className="word caps">{status.word}</span>
              </div>
              <div className="item-title">
                {plural(diff.changedIds.length, "change")}, {String(diff.addedIds.length)} added,{" "}
                {String(diff.retiredIds.length)} retired
              </div>
              <div className="item-sub">
                {p.state === "rejected" && p.rejection !== null
                  ? `Rejected by ${p.rejection.by?.name ?? "a former member"}: ${p.rejection.reason}`
                  : p.stale
                    ? `A newer revision (${String(p.currentRevision)}) was approved after this was proposed, so it can't be approved. Start a new draft from the current revision.`
                    : pending && approver === null
                      ? "This project has no approver, so nothing can be approved yet."
                      : pending && !p.approvable
                        ? "It has blocking problems and can't be approved."
                        : pending
                          ? `Waiting for ${approver?.name ?? "the approver"}.`
                          : "Decided."}
              </div>
            </div>
          </div>
        </div>
        <div className="strip">
          <div className="stats">
            <Stat label="Tasks affected" value={String(diff.affectedTaskIds.length)} />
            <Stat label="Sessions" value={String(sessions.length)} sub="holding them" />
            <Stat label="Approver" value={approver?.name ?? "None"} />
            <Stat label="Digest" value={p.proposalDigest.slice(0, 12)} mono />
          </div>
        </div>
      </section>

      {pending && blocking.length > 0 && (
        <>
          <SectionHead icon={Alert02Icon}>Blocking problems</SectionHead>
          <section className="card">
            <ul className="rows">
              {blocking.map((d, i) => (
                <li key={`${d.code}-${String(i)}`} className="row static">
                  <span className="rel caps">{d.code.replaceAll("_", " ")}</span>
                  <span className="row-main">
                    <span className="row-sub wrap">{d.message}</span>
                  </span>
                </li>
              ))}
            </ul>
          </section>
        </>
      )}

      <SectionHead icon={GitCompareIcon} aside={plural(changes.length, "record")}>
        Changes
      </SectionHead>
      {changes.length === 0 ? (
        <div className="card">
          <Empty title="No record changes">This proposal changes only graph-wide details.</Empty>
        </div>
      ) : (
        changes.map((c) => (
          <ChangeCard key={`${c.change}-${c.id}`} change={c} projectId={projectId} />
        ))
      )}

      <SectionHead icon={Task01Icon} aside={plural(diff.affectedTaskIds.length, "task")}>
        Tasks that would need fresh context
      </SectionHead>
      <section className="card">
        {diff.affectedTaskIds.length === 0 ? (
          <Empty title="No tasks affected">Approving this changes no task's context.</Empty>
        ) : (
          <ul className="rows">
            {diff.affectedTaskIds.map((t) => (
              <li key={t}>
                <Link className="row" to={{ name: "record", projectId, recordId: t }}>
                  <span className="row-main">
                    <span className="row-title mono">{t}</span>
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </section>

      <SectionHead icon={UserGroupIcon} aside={plural(sessions.length, "session")}>
        Sessions working on them
      </SectionHead>
      <section className="card">
        {sessions.length === 0 ? (
          <Empty title="No session holds these tasks">
            Nobody in an open room has declared one of them.
          </Empty>
        ) : (
          <ul className="rows">
            {sessions.map((s) => (
              <li key={`${s.roomId}-${s.person.id}`} className="row static">
                <span className="row-main">
                  <span className="row-title">
                    {s.person.name} on <bdi>{s.device}</bdi>
                  </span>
                  <span className="row-sub">
                    {s.roomTitle}: {s.taskIds.join(", ")}
                  </span>
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>

      {deciding !== null && (
        <Decide
          verb={deciding}
          projectId={projectId}
          review={load.data}
          onClose={() => setDeciding(null)}
          onDone={() => {
            setDeciding(null);
            load.reload();
          }}
          onStale={onStale}
        />
      )}
    </>
  );
}

function Stat({
  label,
  value,
  sub,
  mono,
}: {
  label: string;
  value: string;
  sub?: string;
  mono?: boolean;
}) {
  return (
    <div>
      <div className="label caps">{label}</div>
      <div className={`value${mono === true ? " mono" : ""}`}>
        {value}
        {sub !== undefined && <small>{sub}</small>}
      </div>
    </div>
  );
}

function ChangeCard({ change: c, projectId }: { change: Change; projectId: string }) {
  const fields = FIELDS.filter(([key]) => show(c.before?.[key]) !== show(c.after?.[key]));
  return (
    <section className="card change">
      <div className="card-head">
        <span className={`badge ${c.change}`}>{c.change}</span>
        <span className="change-title">{c.title}</span>
        <span className="row-id mono end">{c.id}</span>
      </div>
      <div className="change-meta">
        {collectionMeta(c.collection ?? "")?.title ?? "Record"}, {c.kind ?? "record"}.
        {c.change !== "added" && (
          <>
            {" "}
            <Link to={{ name: "record", projectId, recordId: c.id }}>Open the approved record</Link>
          </>
        )}
      </div>
      {c.change === "changed" && fields.length === 0 && (
        <p className="change-note">Only its relations changed.</p>
      )}
      {c.change !== "retired" && fields.length > 0 && (
        <table className="diff" aria-label={`What changes in ${c.title}`}>
          <thead>
            <tr>
              <th scope="col">Field</th>
              {c.change === "changed" && <th scope="col">Approved</th>}
              <th scope="col">Proposed</th>
            </tr>
          </thead>
          <tbody>
            {fields.map(([key, label]) => (
              <tr key={key}>
                <th scope="row">{label}</th>
                {c.change === "changed" && <td className="was">{show(c.before?.[key])}</td>}
                <td className="now">{show(c.after?.[key])}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {c.change === "retired" && (
        <p className="change-note">Retired: it leaves the approved context.</p>
      )}
    </section>
  );
}

export function Decide({
  verb,
  projectId,
  review,
  onClose,
  onDone,
  onStale,
}: {
  verb: "approve" | "reject";
  projectId: string;
  review: ReviewView;
  onClose: () => void;
  onDone: () => void;
  onStale: (error: ApiError) => void;
}) {
  const [password, setPassword] = useState("");
  const [reason, setReason] = useState("");
  const decide = useAction(
    useCallback(
      (body: Record<string, unknown>) =>
        api(`/projects/${projectId}/spec/proposals/${review.proposal.id}/${verb}`, {
          method: "POST",
          body,
        }).catch((e: unknown) => {
          if (e instanceof ApiError && staleDecision(e)) onStale(e);
          throw e;
        }),
      [projectId, review.proposal.id, verb, onStale],
    ),
  );
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const body =
      verb === "approve"
        ? {
            expectedProposalDigest: review.proposal.proposalDigest,
            expectedRevision: review.proposal.currentRevision,
            password,
          }
        : {
            expectedProposalDigest: review.proposal.proposalDigest,
            reason: reason.trim(),
            password,
          };
    const done = await decide.run(body);
    setPassword("");
    if (done !== undefined) onDone();
  };
  const wrongPassword =
    decide.error?.code === "FORBIDDEN" && /password/i.test(decide.error.message);
  return (
    <Dialog
      open
      title={verb === "approve" ? "Approve this proposal" : "Reject this proposal"}
      onClose={onClose}
    >
      <form className="stack" onSubmit={submit}>
        <p className="hint">
          {verb === "approve"
            ? `It becomes revision ${String(review.proposal.currentRevision + 1)}, the context every session reads. You're approving exactly what you reviewed (digest ${review.proposal.proposalDigest.slice(0, 12)}).`
            : "The author sees your reason. The proposal can't be approved afterwards."}
        </p>
        {verb === "reject" && (
          <div className="field">
            <label htmlFor="reject-reason">Reason</label>
            <textarea
              id="reject-reason"
              className="input area"
              rows={3}
              maxLength={2000}
              required
              value={reason}
              onChange={(e) => setReason(e.target.value)}
            />
          </div>
        )}
        <div className="field">
          <label htmlFor="decide-password">Your password</label>
          <input
            id="decide-password"
            className="input"
            type="password"
            autoComplete="current-password"
            required
            autoFocus
            aria-invalid={wrongPassword || undefined}
            aria-describedby={wrongPassword ? "decide-problem" : undefined}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </div>
        {decide.error !== null && (
          <p id="decide-problem" className="error-text" role="alert">
            {problem(decide.error)}
          </p>
        )}
        <div className="modal-actions">
          <button className="btn-line caps" type="button" onClick={onClose}>
            Cancel
          </button>
          <button className="btn-dark caps" type="submit" disabled={decide.busy}>
            {verb === "approve" ? "Approve" : "Reject"}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
