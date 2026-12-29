import { Add01Icon, UserMultiple02Icon } from "@hugeicons/core-free-icons";
import { useCallback, useState, type FormEvent } from "react";
import { api } from "../api.js";
import { day, plural } from "../format.js";
import { StartingCommit } from "./Checks.js";
import { navigate } from "../router.js";
import { PageHead } from "../shell/Header.js";
import type { RoomSummary } from "../types.js";
import { useAction, useApi } from "../useApi.js";
import { Dialog } from "../ui/Dialog.js";
import { Icon } from "../ui/Icon.js";
import { Link } from "../ui/Link.js";
import { Dot } from "../ui/Marks.js";
import { Empty, ErrorState, FormError, Loading } from "../ui/States.js";

/** Rooms of the project (D8, D9): where sessions coordinate claims, handoffs and checks. */
export function Rooms({ projectId }: { projectId: string }) {
  const load = useApi<{ rooms: RoomSummary[]; canCreate: boolean }>(`/projects/${projectId}/rooms`);
  const [open, setOpen] = useState(false);
  return (
    <>
      <PageHead
        title="Rooms"
        description="Where sessions coordinate one piece of work: who claims what, handoffs and combined checks."
        actions={
          load.state === "ready" &&
          load.data.canCreate && (
            <button className="btn-dark caps" onClick={() => setOpen(true)}>
              Open a room <Icon icon={Add01Icon} size={15} />
            </button>
          )
        }
      />
      <div className="page-body">
        {load.state === "loading" && <Loading />}
        {load.state === "error" && <ErrorState error={load.error} onRetry={load.reload} />}
        {load.state === "ready" && load.data.rooms.length === 0 && (
          <div className="card">
            <Empty icon={UserMultiple02Icon} title="No rooms yet">
              {load.data.canCreate
                ? "Open a room when several sessions work on one change together. It starts at the approved revision."
                : "Rooms appear here when a PM opens one."}
            </Empty>
          </div>
        )}
        {load.state === "ready" && load.data.rooms.length > 0 && (
          <section className="card">
            <ul className="rows">
              {load.data.rooms.map((r) => (
                <li key={r.id}>
                  <Link className="row" to={{ name: "room", projectId, roomId: r.id }}>
                    <Dot
                      color={r.state === "closed" ? "grey" : r.working > 0 ? "blue" : "yellow"}
                    />
                    <span className="row-main">
                      <span className="row-title">{r.title}</span>
                      <span className="row-sub">
                        {r.state === "closed"
                          ? "Closed"
                          : r.working === 0
                            ? "Open, nobody working"
                            : `${plural(r.working, "session")} working`}
                        , approved revision {String(r.specRevision)}, opened {day(r.createdAt)}
                      </span>
                    </span>
                    <span className="row-id mono">{r.roomId.slice(0, 11)}</span>
                  </Link>
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>
      {open && <NewRoom projectId={projectId} onClose={() => setOpen(false)} />}
    </>
  );
}

export function NewRoom({ projectId, onClose }: { projectId: string; onClose: () => void }) {
  const [title, setTitle] = useState("");
  // Unchosen, the server takes the branch's newest commit, which is what the dialog preselects.
  const [commit, setCommit] = useState<string>();
  const create = useAction(
    useCallback(
      (body: { title: string; baseCommit?: string }) =>
        api<{ id: string }>(`/projects/${projectId}/rooms`, { method: "POST", body }),
      [projectId],
    ),
  );
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const made = await create.run({
      title: title.trim(),
      ...(commit === undefined ? {} : { baseCommit: commit }),
    });
    if (made !== undefined) navigate({ name: "room", projectId, roomId: made.id });
  };
  return (
    <Dialog open title="Open a room" onClose={onClose}>
      <form className="stack" onSubmit={submit}>
        <p className="hint">
          The room works from the approved revision. Sessions join it from Claude Code or Codex.
        </p>
        <div className="field">
          <label htmlFor="room-title">What will the room work on?</label>
          <input
            id="room-title"
            className="input"
            required
            maxLength={200}
            value={title}
            onChange={(e) => setTitle(e.target.value)}
          />
        </div>
        <StartingCommit projectId={projectId} chosen={commit} onChange={setCommit} />
        <FormError error={create.error} />
        <div className="modal-actions">
          <button className="btn-line caps" type="button" onClick={onClose}>
            Cancel
          </button>
          <button className="btn-dark caps" type="submit" disabled={create.busy}>
            Open room
          </button>
        </div>
      </form>
    </Dialog>
  );
}
