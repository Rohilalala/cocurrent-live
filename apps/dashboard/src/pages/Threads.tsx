import { Add01Icon, Comment01Icon } from "@hugeicons/core-free-icons";
import { useCallback, useState, type FormEvent } from "react";
import { api } from "../api.js";
import { day, plural } from "../format.js";
import { navigate, type Route } from "../router.js";
import { useProject } from "../session.js";
import { PageHead } from "../shell/Header.js";
import type { ThreadSubject, ThreadSummary } from "../types.js";
import { useAction, useApi } from "../useApi.js";
import { Dialog } from "../ui/Dialog.js";
import { Icon } from "../ui/Icon.js";
import { Link } from "../ui/Link.js";
import { Dot } from "../ui/Marks.js";
import { Empty, ErrorState, FormError, Loading } from "../ui/States.js";

const KIND: Record<ThreadSubject["kind"], string> = {
  record: "record",
  draft: "draft",
  proposal: "proposal",
  room: "room",
};

/** Where a thread's subject lives in the dashboard; rooms get their page in slice 5.3. */
export function subjectRoute(projectId: string, s: ThreadSubject): Route | null {
  switch (s.kind) {
    case "record":
      return { name: "record", projectId, recordId: s.id };
    case "draft":
      return { name: "draft", projectId, draftId: s.id };
    case "proposal":
      return { name: "review", projectId, proposalId: s.id };
    default:
      return null;
  }
}

/** "About the record Update email", linked when the subject still exists and has a page. */
export function SubjectLink({ projectId, subject }: { projectId: string; subject: ThreadSubject }) {
  const to = subject.title === null ? null : subjectRoute(projectId, subject);
  const name = subject.title ?? `${subject.id} (no longer there)`;
  return (
    <>
      About the {KIND[subject.kind]}{" "}
      {to === null ? (
        name
      ) : (
        <Link to={to} className="inline-link">
          {name}
        </Link>
      )}
    </>
  );
}

export function Threads({ projectId }: { projectId: string }) {
  const project = useProject(projectId);
  const canPost = project?.role === "pm" || project?.role === "engineer";
  const load = useApi<{ threads: ThreadSummary[] }>(`/projects/${projectId}/threads`);
  const [open, setOpen] = useState(false);
  return (
    <>
      <PageHead
        title="Threads"
        description="Conversations between people in this project. Nothing here is approved context."
        actions={
          canPost && (
            <button className="btn-dark caps" onClick={() => setOpen(true)}>
              New thread <Icon icon={Add01Icon} size={15} />
            </button>
          )
        }
      />
      <div className="page-body">
        {load.state === "loading" && <Loading />}
        {load.state === "error" && <ErrorState error={load.error} onRetry={load.reload} />}
        {load.state === "ready" && load.data.threads.length === 0 && (
          <div className="card">
            <Empty icon={Comment01Icon} title="No threads yet">
              {canPost
                ? "Start a thread to ask a question or agree on something. You can tie it to a record, draft or proposal from that page."
                : "Threads appear here when PMs and engineers start them."}
            </Empty>
          </div>
        )}
        {load.state === "ready" && load.data.threads.length > 0 && (
          <section className="card">
            <ul className="rows">
              {load.data.threads.map((t) => (
                <li key={t.id}>
                  <Link className="row" to={{ name: "thread", projectId, threadId: t.id }}>
                    <Dot color={t.unread ? "yellow" : "grey"} />
                    <span className="row-main">
                      <span className={`row-title${t.unread ? " strong" : ""}`}>
                        {t.title}
                        {t.unread && <span className="visually-hidden"> (unread)</span>}
                      </span>
                      <span className="row-sub">
                        {t.subject !== null && `About ${t.subject.title ?? t.subject.id}. `}
                        Last from {t.lastAuthor?.name ?? "a former member"} on{" "}
                        {day(t.lastMessageAt)}
                      </span>
                    </span>
                    <span className="kind">{plural(t.messages, "message")}</span>
                  </Link>
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>
      {open && <NewThread projectId={projectId} onClose={() => setOpen(false)} />}
    </>
  );
}

/** Start a thread, optionally about one record, draft or proposal of this project. */
export function NewThread({
  projectId,
  subject,
  onClose,
}: {
  projectId: string;
  subject?: { ref: string; label: string };
  onClose: () => void;
}) {
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const create = useAction(
    useCallback(
      (b: { title: string; body: string; subjectRef?: string }) =>
        api<{ id: string }>(`/projects/${projectId}/threads`, { method: "POST", body: b }),
      [projectId],
    ),
  );
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const made = await create.run({
      title: title.trim(),
      body: body.trim(),
      ...(subject === undefined ? {} : { subjectRef: subject.ref }),
    });
    if (made !== undefined) navigate({ name: "thread", projectId, threadId: made.id });
  };
  return (
    <Dialog open title="New thread" onClose={onClose}>
      <form className="stack" onSubmit={submit}>
        {subject !== undefined && <p className="hint">About {subject.label}.</p>}
        <div className="field">
          <label htmlFor="thread-title">Subject line</label>
          <input
            id="thread-title"
            className="input"
            required
            maxLength={200}
            value={title}
            onChange={(e) => setTitle(e.target.value)}
          />
        </div>
        <div className="field">
          <label htmlFor="thread-body">Message</label>
          <textarea
            id="thread-body"
            className="input area"
            rows={5}
            required
            maxLength={8000}
            value={body}
            onChange={(e) => setBody(e.target.value)}
          />
        </div>
        <p className="hint">
          People in this project read it, and so can their sessions. It never becomes approved
          context.
        </p>
        <FormError error={create.error} />
        <div className="modal-actions">
          <button className="btn-line caps" type="button" onClick={onClose}>
            Cancel
          </button>
          <button className="btn-dark caps" type="submit" disabled={create.busy}>
            Start thread
          </button>
        </div>
      </form>
    </Dialog>
  );
}

/** A "Discuss" button for a subject page; shown only to people who can post. */
export function Discuss({
  projectId,
  subjectRef,
  label,
}: {
  projectId: string;
  subjectRef: string;
  label: string;
}) {
  const project = useProject(projectId);
  const [open, setOpen] = useState(false);
  if (project?.role !== "pm" && project?.role !== "engineer") return null;
  return (
    <>
      <button className="btn-line caps" onClick={() => setOpen(true)}>
        Discuss <Icon icon={Comment01Icon} size={14} />
      </button>
      {open && (
        <NewThread
          projectId={projectId}
          subject={{ ref: subjectRef, label }}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}
