import { useCallback, useState, type FormEvent } from "react";
import { api } from "../api.js";
import { day } from "../format.js";
import { PageHead } from "../shell/Header.js";
import type { ThreadView } from "../types.js";
import { useAction, useApi } from "../useApi.js";
import { Link } from "../ui/Link.js";
import { initials } from "../ui/Marks.js";
import { ErrorState, FormError, Loading } from "../ui/States.js";
import { SubjectLink } from "./Threads.js";

export function Thread({ projectId, threadId }: { projectId: string; threadId: string }) {
  const load = useApi<ThreadView>(`/projects/${projectId}/threads/${threadId}`);
  const crumb = <Link to={{ name: "threads", projectId }}>Threads</Link>;
  if (load.state !== "ready") {
    return (
      <>
        <PageHead title="Thread" crumb={crumb} />
        {load.state === "loading" ? (
          <Loading />
        ) : (
          <ErrorState error={load.error} onRetry={load.reload} />
        )}
      </>
    );
  }
  const { thread, messages, canReply } = load.data;
  return (
    <>
      <PageHead
        title={thread.title}
        crumb={crumb}
        description={
          thread.subject === null ? (
            `Started by ${thread.createdBy?.name ?? "a former member"} on ${day(thread.createdAt)}`
          ) : (
            <SubjectLink projectId={projectId} subject={thread.subject} />
          )
        }
      />
      <div className="page-body">
        <section className="card">
          <ol className="messages">
            {messages.map((m) => (
              <li key={m.id} className="message">
                <span className="avatar" aria-hidden="true">
                  {initials(m.author?.name ?? "?")}
                </span>
                <div className="message-main">
                  <div className="message-head">
                    <span className="row-title">{m.author?.name ?? "A former member"}</span>
                    <time className="row-id" dateTime={m.at}>
                      {day(m.at)}
                    </time>
                  </div>
                  <p className="message-body">{m.body}</p>
                </div>
              </li>
            ))}
          </ol>
          {canReply && <Reply projectId={projectId} threadId={threadId} onSent={load.reload} />}
        </section>
      </div>
    </>
  );
}

function Reply({
  projectId,
  threadId,
  onSent,
}: {
  projectId: string;
  threadId: string;
  onSent: () => void;
}) {
  const [body, setBody] = useState("");
  const send = useAction(
    useCallback(
      (text: string) =>
        api(`/projects/${projectId}/threads/${threadId}/messages`, {
          method: "POST",
          body: { body: text },
        }),
      [projectId, threadId],
    ),
  );
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if ((await send.run(body.trim())) !== undefined) {
      setBody("");
      onSent();
    }
  };
  return (
    <form className="reply" onSubmit={submit}>
      <label htmlFor="reply" className="visually-hidden">
        Reply
      </label>
      <textarea
        id="reply"
        className="input area"
        rows={3}
        required
        maxLength={8000}
        placeholder="Write a reply"
        value={body}
        onChange={(e) => setBody(e.target.value)}
      />
      <FormError error={send.error} />
      <div className="reply-actions">
        <button className="btn-dark caps" type="submit" disabled={send.busy || body.trim() === ""}>
          Reply
        </button>
      </div>
    </form>
  );
}
