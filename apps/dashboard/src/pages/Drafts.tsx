import { Add01Icon, FileEditIcon } from "@hugeicons/core-free-icons";
import { useCallback, useState, type FormEvent } from "react";
import { api } from "../api.js";
import { day } from "../format.js";
import { navigate } from "../router.js";
import { useProject } from "../session.js";
import { PageHead } from "../shell/Header.js";
import type { DraftSummary, DraftView } from "../types.js";
import { useAction, useApi } from "../useApi.js";
import { Dialog } from "../ui/Dialog.js";
import { Icon } from "../ui/Icon.js";
import { Link } from "../ui/Link.js";
import { Dot } from "../ui/Marks.js";
import { Empty, ErrorState, Loading, problem } from "../ui/States.js";

export function Drafts({ projectId }: { projectId: string }) {
  const project = useProject(projectId);
  const canDraft = project?.role === "pm" || project?.role === "engineer";
  const load = useApi<{
    drafts: DraftSummary[];
    knowledge: { revision: number; imported: boolean } | null;
  }>(`/projects/${projectId}/drafts`);
  const [open, setOpen] = useState(false);
  // Pilot knowledge moves into a draft once, by someone who may edit requirements (D7).
  const mayImport = project?.role === "pm" || project?.isApprover === true;
  const importKnowledge = useAction(
    useCallback(
      () =>
        api<DraftView>(`/projects/${projectId}/drafts/from-knowledge`, {
          method: "POST",
          body: {},
        }),
      [projectId],
    ),
  );

  return (
    <>
      <PageHead
        title="Drafts"
        description="Working copies of the approved context. Submitting one sends it for review."
        actions={
          canDraft && (
            <button className="btn-dark caps" onClick={() => setOpen(true)}>
              New draft <Icon icon={Add01Icon} size={15} />
            </button>
          )
        }
      />
      <div className="page-body">
        {load.state === "ready" &&
          mayImport &&
          load.data.knowledge !== null &&
          !load.data.knowledge.imported && (
            <section className="card knowledge-move">
              <div className="item">
                <div>
                  <div className="item-title">
                    This project still has pilot knowledge (revision{" "}
                    {String(load.data.knowledge.revision)})
                  </div>
                  <div className="item-sub">
                    Move it into a draft once, so it is reviewed and approved like everything else.
                    After that, pilot knowledge takes no new writes.
                  </div>
                  {importKnowledge.error !== null && (
                    <p className="error-text" role="alert">
                      {problem(importKnowledge.error)}
                    </p>
                  )}
                </div>
                <button
                  className="btn-dark caps"
                  disabled={importKnowledge.busy}
                  onClick={() =>
                    void importKnowledge.run().then((made) => {
                      if (made !== undefined)
                        navigate({ name: "draft", projectId, draftId: made.draft.id });
                    })
                  }
                >
                  Move into a draft
                </button>
              </div>
            </section>
          )}
        {load.state === "loading" && <Loading />}
        {load.state === "error" && <ErrorState error={load.error} onRetry={load.reload} />}
        {load.state === "ready" && load.data.drafts.length === 0 && (
          <div className="card">
            <Empty icon={FileEditIcon} title="No drafts yet">
              {canDraft
                ? "Start a draft to change requirements, contracts or tasks. It stays yours until you submit it."
                : "Drafts appear here when PMs and engineers start them."}
            </Empty>
          </div>
        )}
        {load.state === "ready" && load.data.drafts.length > 0 && (
          <section className="card">
            <ul className="rows">
              {load.data.drafts.map((d) => (
                <li key={d.id}>
                  <Link className="row" to={{ name: "draft", projectId, draftId: d.id }}>
                    <Dot color={d.state === "open" ? "yellow" : "ink"} />
                    <span className="row-main">
                      <span className="row-title">{d.title}</span>
                      <span className="row-sub">
                        {d.author.name}, from revision {String(d.baseRevision)}, updated{" "}
                        {day(d.updatedAt)}
                      </span>
                    </span>
                    <span className="kind">{d.state === "open" ? "Open" : "Submitted"}</span>
                  </Link>
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>
      <NewDraft projectId={projectId} open={open} onClose={() => setOpen(false)} />
    </>
  );
}

function NewDraft({
  projectId,
  open,
  onClose,
}: {
  projectId: string;
  open: boolean;
  onClose: () => void;
}) {
  const [title, setTitle] = useState("");
  const create = useAction(
    useCallback(
      (t: string) =>
        api<DraftView>(`/projects/${projectId}/drafts`, { method: "POST", body: { title: t } }),
      [projectId],
    ),
  );
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const made = await create.run(title.trim());
    if (made !== undefined) navigate({ name: "draft", projectId, draftId: made.draft.id });
  };
  return (
    <Dialog open={open} title="New draft" onClose={onClose}>
      <form className="stack" onSubmit={submit}>
        <p className="hint">The draft starts as a copy of the active revision.</p>
        <div className="field">
          <label htmlFor="draft-title">What is this change?</label>
          <input
            id="draft-title"
            className="input"
            maxLength={200}
            required
            autoFocus
            value={title}
            onChange={(e) => setTitle(e.target.value)}
          />
        </div>
        {create.error !== null && (
          <p className="error-text" role="alert">
            {problem(create.error)}
          </p>
        )}
        <div className="modal-actions">
          <button className="btn-line caps" type="button" onClick={onClose}>
            Cancel
          </button>
          <button className="btn-dark caps" type="submit" disabled={create.busy}>
            Create draft
          </button>
        </div>
      </form>
    </Dialog>
  );
}
