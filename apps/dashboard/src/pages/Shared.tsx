import { Share08Icon } from "@hugeicons/core-free-icons";
import { useCallback, useState, type FormEvent } from "react";
import { api } from "../api.js";
import { day } from "../format.js";
import { PageHead } from "../shell/Header.js";
import type { Share, ShareList } from "../types.js";
import { useAction, useApi } from "../useApi.js";
import { Dialog } from "../ui/Dialog.js";
import { Icon } from "../ui/Icon.js";
import { initials } from "../ui/Marks.js";
import { finishRevoke } from "./Devices.js";
import { Empty, ErrorState, FormError, Loading } from "../ui/States.js";

function audienceText(a: Share["audience"]): string {
  switch (a.kind) {
    case "project":
      return "Everyone in the project";
    case "team":
      return a.team.name === null ? "A team that no longer exists" : `The ${a.team.name} team`;
    case "roles":
      return `Work areas ${a.roleKeys.join(", ")}`;
  }
}

/**
 * Notes teammates share (D7). Never approved context: the page says so, and sessions receive
 * them under the same label, or not at all when the project keeps shares in the dashboard.
 */
export function Shared({ projectId }: { projectId: string }) {
  const load = useApi<ShareList>(`/projects/${projectId}/shares`);
  const [open, setOpen] = useState(false);
  const [retiring, setRetiring] = useState<Share | null>(null);
  return (
    <>
      <PageHead
        title="Shared"
        description="Notes teammates share with each other. Shared by a teammate, not approved context."
        actions={
          load.state === "ready" &&
          load.data.canShare && (
            <button className="btn-dark caps" onClick={() => setOpen(true)}>
              Share a note <Icon icon={Share08Icon} size={15} />
            </button>
          )
        }
      />
      <div className="page-body">
        {load.state === "loading" && <Loading />}
        {load.state === "error" && <ErrorState error={load.error} onRetry={load.reload} />}
        {load.state === "ready" && !load.data.deliverToSessions && (
          <p className="notice quiet">
            In this project, shares stay here. Sessions don't receive them.
          </p>
        )}
        {load.state === "ready" && load.data.sessionNotes != null && (
          <p className="notice quiet">
            The session that receives the fewest gets {load.data.sessionNotes.delivered} of{" "}
            {load.data.sessionNotes.total} PM notes: the{" "}
            {load.data.sessionNotes.total - load.data.sessionNotes.delivered} oldest are left out
            for space. Everyone can still read them here; retire notes that are no longer needed to
            make room.
          </p>
        )}
        {load.state === "ready" && load.data.shares.length === 0 && (
          <div className="card">
            <Empty icon={Share08Icon} title="Nothing shared yet">
              {load.data.canShare
                ? "Share a tip, a setup step or a heads-up. Your teammates and their sessions see it as a note, never as approved context."
                : "Notes appear here when PMs and engineers share them."}
            </Empty>
          </div>
        )}
        {load.state === "ready" &&
          load.data.shares.map((s) => (
            <article key={s.id} className="card share">
              <header className="share-head">
                <span className="avatar" aria-hidden="true">
                  {initials(s.author?.name ?? "?")}
                </span>
                <span className="row-main">
                  <span className="row-title">{s.title}</span>
                  <span className="row-sub">
                    {s.author?.name ?? "A former member"}, {day(s.createdAt)}. To{" "}
                    {audienceText(s.audience).toLowerCase()}.
                  </span>
                </span>
                {load.data.canRetire === true && s.authority !== "engineer" && (
                  <button
                    className="btn-line caps"
                    aria-label={`Retire ${s.title}`}
                    onClick={() => setRetiring(s)}
                  >
                    Retire
                  </button>
                )}
              </header>
              <p className="message-body share-body">{s.body}</p>
            </article>
          ))}
      </div>
      {retiring !== null && (
        <RetireNote
          projectId={projectId}
          share={retiring}
          onClose={() => setRetiring(null)}
          onDone={load.reload}
        />
      )}
      {open && (
        <NewShare
          projectId={projectId}
          onClose={() => setOpen(false)}
          onDone={() => {
            setOpen(false);
            load.reload();
          }}
        />
      )}
    </>
  );
}

/** Confirm, then retire: sessions stop receiving the note; the server keeps it for audit. */
function RetireNote({
  projectId,
  share,
  onClose,
  onDone,
}: {
  projectId: string;
  share: Share;
  onClose: () => void;
  onDone: () => void;
}) {
  const [done, setDone] = useState(false);
  const retire = useAction(
    useCallback(
      () => api(`/projects/${projectId}/notes/${share.id}/retire`, { method: "POST", body: {} }),
      [projectId, share.id],
    ),
  );
  return (
    <Dialog open title={`Retire ${share.title}`} onClose={onClose}>
      {done ? (
        <div className="stack">
          <p className="notice" role="status">
            {share.title} is retired.
          </p>
          <div className="modal-actions">
            <button className="btn-dark caps" type="button" autoFocus onClick={onClose}>
              Close
            </button>
          </div>
        </div>
      ) : (
        <div className="stack">
          <p className="hint">
            Sessions stop receiving this note and it leaves this page. It is kept in the project's
            record, and it can't be brought back.
          </p>
          <FormError error={retire.error} />
          <div className="modal-actions">
            <button className="btn-line caps" type="button" onClick={onClose}>
              Keep
            </button>
            <button
              className="btn-dark caps danger"
              disabled={retire.busy}
              onClick={() => void finishRevoke(retire.run(), setDone, onDone)}
            >
              Retire note
            </button>
          </div>
        </div>
      )}
    </Dialog>
  );
}

function NewShare({
  projectId,
  onClose,
  onDone,
}: {
  projectId: string;
  onClose: () => void;
  onDone: () => void;
}) {
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [audience, setAudience] = useState<"" | "project" | "team">("");
  const share = useAction(
    useCallback(
      (b: { title: string; body: string; audience?: string }) =>
        api(`/projects/${projectId}/shares`, { method: "POST", body: b }),
      [projectId],
    ),
  );
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const done = await share.run({
      title: title.trim(),
      body: body.trim(),
      ...(audience === "" ? {} : { audience }),
    });
    if (done !== undefined) onDone();
  };
  return (
    <Dialog open title="Share a note" onClose={onClose}>
      <form className="stack" onSubmit={submit}>
        <div className="field">
          <label htmlFor="share-title">Title</label>
          <input
            id="share-title"
            className="input"
            required
            maxLength={200}
            value={title}
            onChange={(e) => setTitle(e.target.value)}
          />
        </div>
        <div className="field">
          <label htmlFor="share-body">Note</label>
          <textarea
            id="share-body"
            className="input area"
            rows={6}
            required
            maxLength={7000}
            value={body}
            onChange={(e) => setBody(e.target.value)}
          />
        </div>
        <div className="field">
          <label htmlFor="share-audience">Share with</label>
          <select
            id="share-audience"
            className="input"
            value={audience}
            onChange={(e) => setAudience(e.target.value as "" | "project" | "team")}
          >
            <option value="">Your team's default</option>
            <option value="project">Everyone in the project</option>
            <option value="team">Your team</option>
          </select>
        </div>
        <p className="hint">
          Teammates and their sessions read it as a note from you. It is never approved context.
        </p>
        <FormError error={share.error} />
        <div className="modal-actions">
          <button className="btn-line caps" type="button" onClick={onClose}>
            Cancel
          </button>
          <button className="btn-dark caps" type="submit" disabled={share.busy}>
            Share
          </button>
        </div>
      </form>
    </Dialog>
  );
}
