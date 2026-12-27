import {
  Add01Icon,
  Alert02Icon,
  BookBookmark01Icon,
  Delete02Icon,
  Layers01Icon,
  PencilEdit02Icon,
  SentIcon,
} from "@hugeicons/core-free-icons";
import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { api, ApiError } from "../api.js";
import { collectionMeta } from "../collections.js";
import { day, plural } from "../format.js";
import { navigate } from "../router.js";
import { useProject } from "../session.js";
import { PageHead } from "../shell/Header.js";
import type { DraftView, GraphEdge, GraphNode } from "../types.js";
import { useAction, useApi } from "../useApi.js";
import { Dialog } from "../ui/Dialog.js";
import { Icon } from "../ui/Icon.js";
import { Link } from "../ui/Link.js";
import { Dot } from "../ui/Marks.js";
import { SectionHead } from "../ui/Section.js";
import { ErrorState, FormError, Loading, problem } from "../ui/States.js";
import { Discuss } from "./Threads.js";

const KINDS = [
  "requirement",
  "acceptance",
  "component",
  "constraint",
  "contract",
  "decision",
  "task",
  "check",
];
const REQUIREMENT_KINDS = new Set(["requirement", "acceptance"]);

/** Which relation may leave which kind for which (packages/context/src/relations.ts). */
const RELATIONS: Record<string, { from: string[]; to: string[] }> = {
  implements: { from: ["task"], to: ["requirement"] },
  affects: { from: ["task", "requirement"], to: ["component"] },
  depends_on: { from: ["task"], to: ["task"] },
  provides: { from: ["component"], to: ["contract"] },
  consumes: { from: ["component"], to: ["contract"] },
  governed_by: {
    from: ["task", "requirement", "component", "contract"],
    to: ["constraint", "decision"],
  },
  accepted_by: { from: ["requirement"], to: ["acceptance"] },
  verified_by: { from: ["acceptance"], to: ["check"] },
};

const lines = (text: string) =>
  text
    .split(/[\n,]/)
    .map((l) => l.trim())
    .filter((l) => l !== "");

interface Editing {
  readonly node: GraphNode;
  readonly edges: GraphEdge[];
  readonly isNew: boolean;
}

/** The newer of two answers about the draft: a reply that lands late never puts an older draft back. */
export function newest(held: DraftView | null, next: DraftView): DraftView {
  return held !== null && held.draft.version > next.draft.version ? held : next;
}

/** Refused because the draft changed after the version the person had was read. */
const changedElsewhere = (e: unknown): e is ApiError =>
  e instanceof ApiError && e.reason === "DRAFT_CHANGED";

/** Any refusal of a draft write as out of date: changed, submitted or gone elsewhere. */
const conflicted = (e: unknown): e is ApiError => e instanceof ApiError && e.code === "CONFLICT";

export function Draft({ projectId, draftId }: { projectId: string; draftId: string }) {
  const project = useProject(projectId);
  const canRequirements = project?.role === "pm" || project?.isApprover === true;
  const load = useApi<DraftView>(`/projects/${projectId}/drafts/${draftId}`);
  const [fresh, setFresh] = useState<DraftView | null>(null);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [doc, setDoc] = useState<{ sourceId: string; path: string; isNew: boolean } | null>(null);
  const [filter, setFilter] = useState("");
  const path = `/projects/${projectId}/drafts/${draftId}`;
  const { reload } = load;
  const show = useCallback((v: DraftView) => setFresh((f) => newest(f, v)), []);
  /** The current version, read now and put on the page: what an editor offers after a refusal. */
  const reread = useCallback(async () => {
    const current = await api<DraftView>(path);
    show(current);
    return current;
  }, [path, show]);
  // Submit and retire act on the version on screen. Refused as stale, the page reads what is there.
  const onStale = useCallback(
    (e: unknown): never => {
      if (conflicted(e)) reload();
      throw e;
    },
    [reload],
  );

  const submit = useAction(
    useCallback(
      (version: number) =>
        api<{ proposalId: string }>(`${path}/submit`, { method: "POST", body: { version } }).catch(
          onStale,
        ),
      [path, onStale],
    ),
  );
  const retire = useAction(
    useCallback(
      (id: string, version: number) =>
        api<DraftView>(`${path}/records/${encodeURIComponent(id)}`, {
          method: "DELETE",
          body: { version },
        }).catch(onStale),
      [path, onStale],
    ),
  );

  if (load.state !== "ready") {
    return (
      <>
        <PageHead title="Draft" crumb={<Link to={{ name: "drafts", projectId }}>Drafts</Link>} />
        {load.state === "loading" ? (
          <Loading />
        ) : (
          <ErrorState error={load.error} onRetry={load.reload} />
        )}
      </>
    );
  }
  const view = newest(fresh, load.data);
  const { draft, graph, diff } = view;
  const added = new Set(diff.addedIds);
  const changed = new Set(diff.changedIds);
  const errors = view.diagnostics.filter((d) => d.severity === "error");
  const mayEdit = (kind: string) =>
    view.canEdit && (canRequirements || !REQUIREMENT_KINDS.has(kind));
  const q = filter.trim().toLowerCase();
  const nodes = graph.nodes
    .filter((n) => q === "" || `${n.id} ${n.title}`.toLowerCase().includes(q))
    .toSorted(
      (a, b) =>
        Number(added.has(b.id) || changed.has(b.id)) -
          Number(added.has(a.id) || changed.has(a.id)) || a.id.localeCompare(b.id),
    );
  const blankNode = (): GraphNode => ({
    id: "",
    kind: canRequirements ? "requirement" : "task",
    title: "",
    description: "",
    sourceRefs: [],
    paths: [],
    tags: [],
    priority: "should",
    verification: "manual",
    details: { contractText: "", checkProfileId: "", acceptanceText: "" },
  });

  const onSubmit = async () => {
    const result = await submit.run(view.draft.version);
    if (result !== undefined)
      navigate({ name: "review", projectId, proposalId: result.proposalId });
  };

  return (
    <>
      <PageHead
        title={draft.title}
        crumb={<Link to={{ name: "drafts", projectId }}>Drafts</Link>}
        description={`${draft.author.name}'s draft from revision ${String(draft.baseRevision)}, updated ${day(draft.updatedAt)}`}
        actions={
          <>
            <Discuss
              projectId={projectId}
              subjectRef={`draft:${draft.id}`}
              label={`the draft ${draft.title}`}
            />
            {view.canEdit ? (
              <button
                className="btn-dark caps"
                onClick={() => void onSubmit()}
                disabled={submit.busy}
              >
                Submit for review <Icon icon={SentIcon} size={15} />
              </button>
            ) : draft.proposalId !== null ? (
              <Link
                className="btn-line caps"
                to={{ name: "review", projectId, proposalId: draft.proposalId }}
              >
                Open review
              </Link>
            ) : undefined}
          </>
        }
      />
      {submit.error !== null && (
        <p className="error-text banner" role="alert">
          {problem(submit.error)}
        </p>
      )}
      <section className="tray approved">
        <div className="lift">
          <div className="item">
            <div>
              <div className="status">
                <Dot color={draft.state === "open" ? "yellow" : "ink"} />
                <span className="word caps">
                  {draft.state === "open" ? "Open draft" : "Submitted"}
                </span>
              </div>
              <div className="item-title">
                {diff.addedIds.length + diff.changedIds.length + diff.retiredIds.length === 0
                  ? "No changes yet"
                  : `${plural(diff.changedIds.length, "change")}, ${String(diff.addedIds.length)} added, ${String(diff.retiredIds.length)} retired`}
              </div>
              <div className="item-sub">
                {view.stale
                  ? "A newer revision was approved after this draft started, so its proposal can't be approved. Start a new draft to carry these changes."
                  : errors.length === 0
                    ? "Nothing blocks approval."
                    : `${plural(errors.length, "problem")} to fix before it can be approved.`}
              </div>
            </div>
          </div>
        </div>
      </section>

      {errors.length > 0 && (
        <>
          <SectionHead icon={Alert02Icon}>Problems</SectionHead>
          <section className="card">
            <ul className="rows">
              {errors.map((d, i) => (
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

      <SectionHead icon={Layers01Icon} aside={plural(graph.nodes.length, "record")}>
        Records
      </SectionHead>
      <section className="card">
        <div className="card-head">
          <label className="filter">
            <span className="visually-hidden">Filter records</span>
            <input
              className="filter-input"
              placeholder="Filter by id or title"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
            />
          </label>
          {view.canEdit && (
            <button
              className="btn-line caps end"
              onClick={() => setEditing({ node: blankNode(), edges: [], isNew: true })}
            >
              Add record <Icon icon={Add01Icon} size={14} />
            </button>
          )}
        </div>
        {retire.error !== null && (
          <p className="error-text pad" role="alert">
            {problem(retire.error)}
          </p>
        )}
        {q !== "" && nodes.length === 0 && (
          <div className="empty-row" role="status">
            Nothing matches “{filter}”.
          </div>
        )}
        <ul className="rows">
          {nodes.map((n) => (
            <li key={n.id} className="row static">
              <Dot color={added.has(n.id) ? "green" : changed.has(n.id) ? "yellow" : "grey"} />
              <span className="row-main">
                <span className="row-title">{n.title}</span>
                <span className="row-sub">
                  {collectionMeta(collectionOfKind(n.kind))?.title ?? n.kind}, {n.kind}
                  {added.has(n.id) ? ", added" : changed.has(n.id) ? ", changed" : ""}
                </span>
              </span>
              <span className="row-id mono">{n.id}</span>
              {view.canEdit && (
                <span className="row-actions">
                  {mayEdit(n.kind) && (
                    <>
                      <button
                        className="btn-icon"
                        aria-label={`Edit ${n.title}`}
                        onClick={() =>
                          setEditing({
                            node: structuredClone(n),
                            edges: structuredClone(graph.edges.filter((e) => e.from === n.id)),
                            isNew: false,
                          })
                        }
                      >
                        <Icon icon={PencilEdit02Icon} size={16} />
                      </button>
                      <button
                        className="btn-icon"
                        aria-label={`Retire ${n.title}`}
                        // One retire at a time: each answer is the whole draft as of that retire.
                        disabled={retire.busy}
                        onClick={() => {
                          if (
                            window.confirm(`Retire ${n.id}? It and its relations leave this draft.`)
                          ) {
                            void retire
                              .run(n.id, view.draft.version)
                              .then((v) => v !== undefined && show(v));
                          }
                        }}
                      >
                        <Icon icon={Delete02Icon} size={16} />
                      </button>
                    </>
                  )}
                </span>
              )}
            </li>
          ))}
        </ul>
        {diff.retiredIds.length > 0 && (
          <div className="card-foot quiet">Retired in this draft: {diff.retiredIds.join(", ")}</div>
        )}
      </section>

      <SectionHead icon={BookBookmark01Icon} aside={plural(graph.sources.length, "document")}>
        Reference documents
      </SectionHead>
      <section className="card">
        {view.canEdit && (
          <div className="card-head plain">
            Records cite these by id and anchor, like{" "}
            <span className="mono">src-account#REQ-EMAIL</span>.
            <button
              className="btn-line caps end"
              onClick={() => setDoc({ sourceId: "", path: "", isNew: true })}
            >
              Add document <Icon icon={Add01Icon} size={14} />
            </button>
          </div>
        )}
        <ul className="rows">
          {graph.sources.map((s) => (
            <li key={s.id} className="row static">
              <span className="row-main">
                <span className="row-title mono">{s.path}</span>
                <span className="row-sub">
                  {s.id}, sha256 {s.sha256.slice(0, 12)}
                </span>
              </span>
              {view.canEdit && (
                <button
                  className="btn-line caps"
                  aria-label={`Replace text of ${s.path}`}
                  onClick={() => setDoc({ sourceId: s.id, path: s.path, isNew: false })}
                >
                  Replace text
                </button>
              )}
            </li>
          ))}
        </ul>
      </section>

      {editing !== null && (
        <RecordEditor
          path={path}
          editing={editing}
          nodes={graph.nodes}
          sources={graph.sources.map((s) => s.id)}
          canRequirements={canRequirements}
          version={view.draft.version}
          reread={reread}
          onClose={() => setEditing(null)}
          onSaved={(v) => {
            show(v);
            // A late save from a dialog closed earlier must not close the one open now.
            setEditing((e) => (e === editing ? null : e));
          }}
        />
      )}
      {doc !== null && (
        <DocumentEditor
          path={path}
          doc={doc}
          version={view.draft.version}
          reread={reread}
          onClose={() => setDoc(null)}
          onSaved={(v) => {
            show(v);
            setDoc((d) => (d === doc ? null : d));
          }}
        />
      )}
    </>
  );
}

function collectionOfKind(kind: string): string {
  if (kind === "requirement" || kind === "acceptance") return "requirements";
  if (kind === "component" || kind === "constraint") return "architecture";
  if (kind === "contract") return "contracts";
  if (kind === "decision") return "decisions";
  return "tasks";
}

/**
 * What a draft editor saves from: the version it opened on. A save refused because the draft
 * changed elsewhere keeps every edit in the form and offers the current version; loading it puts it
 * on the page and makes it the base, so saving again replaces it knowingly. Returns that base and
 * the line to show for the save's error.
 */
function useBase(version: number, reread: () => Promise<DraftView>, error: ApiError | null) {
  const [base, setBase] = useState(version);
  const [loadedFor, setLoadedFor] = useState<ApiError | null>(null);
  const load = useAction(reread);
  // Refused for another reason (submitted elsewhere): the page shows the draft as it is now, and
  // the form keeps its text under the server's reason.
  useEffect(() => {
    if (conflicted(error) && !changedElsewhere(error)) void reread().catch(() => undefined);
  }, [error, reread]);
  if (!changedElsewhere(error)) return [base, <FormError error={error} />] as const;
  if (loadedFor === error) {
    return [
      base,
      <p className="notice quiet" role="status">
        The current version is on the page now. Save to put your edits over it, or cancel to keep
        it.
      </p>,
    ] as const;
  }
  return [
    base,
    <>
      <div className="modal-actions spread">
        <p className="error-text" role="alert">
          {problem(error)} Your edits are still here.
        </p>
        <button
          type="button"
          className="btn-line caps"
          disabled={load.busy}
          onClick={() =>
            void load.run().then((current) => {
              if (current === undefined) return;
              setBase(current.draft.version);
              setLoadedFor(error);
            })
          }
        >
          Load the current version
        </button>
      </div>
      <FormError error={load.error} />
    </>,
  ] as const;
}

/** The server's limit on one text of a record (company/drafts.ts). */
const MAX_FIELD_BYTES = 32 * 1024;

/** The first of a record's texts that is over the limit, by the name its field has on screen. */
export function tooLong(node: GraphNode, edges: readonly GraphEdge[]): string | undefined {
  const texts: (readonly [string, string])[] = [
    ["Title", node.title],
    ["Description", node.description],
    ["Contract", node.details.contractText],
    ["Acceptance", node.details.acceptanceText],
    ["Check profile", node.details.checkProfileId],
    ...node.sourceRefs.map((t) => ["A source", t] as const),
    ...node.paths.map((t) => ["A path", t] as const),
    ...node.tags.map((t) => ["A tag", t] as const),
    ...edges.map((e) => ["A relation's reason", e.rationale] as const),
  ];
  const bytes = new TextEncoder();
  return texts.find(([, text]) => bytes.encode(text).length > MAX_FIELD_BYTES)?.[0];
}

export function RecordEditor({
  path,
  editing,
  nodes,
  sources,
  canRequirements,
  version,
  reread,
  onClose,
  onSaved,
}: {
  path: string;
  editing: Editing;
  nodes: readonly GraphNode[];
  sources: readonly string[];
  canRequirements: boolean;
  version: number;
  reread: () => Promise<DraftView>;
  onClose: () => void;
  onSaved: (view: DraftView) => void;
}) {
  const [node, setNode] = useState<GraphNode>(editing.node);
  const [edges, setEdges] = useState<GraphEdge[]>(editing.edges);
  const [refs, setRefs] = useState(editing.node.sourceRefs.join("\n"));
  const [paths, setPaths] = useState(editing.node.paths.join("\n"));
  const [tags, setTags] = useState(editing.node.tags.join(", "));
  const save = useAction(
    useCallback(
      (body: { node: GraphNode; edges: GraphEdge[]; version: number }) =>
        api<DraftView>(`${path}/records/${encodeURIComponent(body.node.id)}`, {
          method: "PUT",
          body,
        }),
      [path],
    ),
  );
  const [base, notice] = useBase(version, reread, save.error);
  const types = useMemo(
    () => Object.entries(RELATIONS).filter(([, r]) => r.from.includes(node.kind)),
    [node.kind],
  );
  const set = <K extends keyof GraphNode>(key: K, value: GraphNode[K]) =>
    setNode((n) => ({ ...n, [key]: value }));

  const long = tooLong(
    { ...node, sourceRefs: lines(refs), paths: lines(paths), tags: lines(tags) },
    edges,
  );
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (long !== undefined) return;
    const sourceRefs = lines(refs);
    const finished: GraphNode = {
      ...node,
      id: node.id.trim(),
      sourceRefs,
      paths: lines(paths),
      tags: lines(tags),
    };
    const saved = await save.run({
      node: finished,
      edges: edges.map((ed) => ({ ...ed, from: finished.id })),
      version: base,
    });
    if (saved !== undefined) onSaved(saved);
  };

  return (
    <Dialog
      open
      title={editing.isNew ? "Add record" : `Edit ${editing.node.id}`}
      onClose={onClose}
      wide
    >
      <form className="stack" onSubmit={submit}>
        <div className="grid-2">
          <div className="field">
            <label htmlFor="rec-id">Id</label>
            <input
              id="rec-id"
              className="input mono"
              required
              pattern="[a-zA-Z][a-zA-Z0-9._\-]{0,95}"
              title="Starts with a letter; then letters, digits, dots, dashes or underscores"
              disabled={!editing.isNew}
              value={node.id}
              onChange={(e) => set("id", e.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="rec-kind">Kind</label>
            <select
              id="rec-kind"
              className="input"
              value={node.kind}
              onChange={(e) => {
                set("kind", e.target.value);
                setEdges([]);
              }}
            >
              {KINDS.map((k) => (
                <option key={k} value={k} disabled={!canRequirements && REQUIREMENT_KINDS.has(k)}>
                  {k}
                </option>
              ))}
            </select>
          </div>
        </div>
        <div className="field">
          <label htmlFor="rec-title">Title</label>
          <input
            id="rec-title"
            className="input"
            required
            value={node.title}
            onChange={(e) => set("title", e.target.value)}
          />
        </div>
        <div className="field">
          <label htmlFor="rec-desc">Description</label>
          <textarea
            id="rec-desc"
            className="input area"
            rows={4}
            required
            value={node.description}
            onChange={(e) => set("description", e.target.value)}
          />
        </div>
        {node.kind === "contract" && (
          <div className="field">
            <label htmlFor="rec-contract">Contract</label>
            <textarea
              id="rec-contract"
              className="input area mono"
              rows={4}
              value={node.details.contractText}
              onChange={(e) => set("details", { ...node.details, contractText: e.target.value })}
            />
          </div>
        )}
        {node.kind === "acceptance" && (
          <div className="field">
            <label htmlFor="rec-accept">Acceptance</label>
            <textarea
              id="rec-accept"
              className="input area"
              rows={3}
              value={node.details.acceptanceText}
              onChange={(e) => set("details", { ...node.details, acceptanceText: e.target.value })}
            />
          </div>
        )}
        {node.kind === "check" && (
          <div className="field">
            <label htmlFor="rec-check">Check profile</label>
            <input
              id="rec-check"
              className="input mono"
              value={node.details.checkProfileId}
              onChange={(e) => set("details", { ...node.details, checkProfileId: e.target.value })}
            />
          </div>
        )}
        <div className="grid-2">
          <div className="field">
            <label htmlFor="rec-priority">Priority</label>
            <select
              id="rec-priority"
              className="input"
              value={node.priority}
              onChange={(e) => set("priority", e.target.value as GraphNode["priority"])}
            >
              <option value="must">must</option>
              <option value="should">should</option>
              <option value="could">could</option>
            </select>
          </div>
          <div className="field">
            <label htmlFor="rec-verify">Verification</label>
            <select
              id="rec-verify"
              className="input"
              value={node.verification}
              onChange={(e) => set("verification", e.target.value as GraphNode["verification"])}
            >
              <option value="automated">automated</option>
              <option value="manual">manual</option>
              <option value="not_applicable">not applicable</option>
            </select>
          </div>
        </div>
        <div className="field">
          <label htmlFor="rec-refs">Sources, one per line</label>
          <textarea
            id="rec-refs"
            className="input area mono"
            rows={2}
            placeholder={`${sources[0] ?? "src-id"}#ANCHOR`}
            value={refs}
            onChange={(e) => setRefs(e.target.value)}
          />
        </div>
        <div className="grid-2">
          <div className="field">
            <label htmlFor="rec-paths">Paths, one per line</label>
            <textarea
              id="rec-paths"
              className="input area mono"
              rows={2}
              value={paths}
              onChange={(e) => setPaths(e.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="rec-tags">Tags, comma separated</label>
            <input
              id="rec-tags"
              className="input"
              value={tags}
              onChange={(e) => setTags(e.target.value)}
            />
          </div>
        </div>

        <fieldset className="relations">
          <legend>Relations from this record</legend>
          {edges.length === 0 && <p className="hint">None.</p>}
          {edges.map((ed, i) => {
            const targets = nodes.filter((n) => RELATIONS[ed.type]?.to.includes(n.kind) === true);
            const update = (patch: Partial<GraphEdge>) =>
              setEdges((all) => all.map((x, j) => (j === i ? { ...x, ...patch } : x)));
            return (
              <div key={String(i)} className="relation-row">
                <select
                  className="input"
                  aria-label={`Relation ${String(i + 1)}`}
                  value={ed.type}
                  onChange={(e) => update({ type: e.target.value, to: "" })}
                >
                  {types.map(([t]) => (
                    <option key={t} value={t}>
                      {t.replaceAll("_", " ")}
                    </option>
                  ))}
                </select>
                <select
                  className="input"
                  aria-label={`Target record ${String(i + 1)}`}
                  value={ed.to}
                  onChange={(e) => update({ to: e.target.value })}
                >
                  <option value="">Choose a record</option>
                  {targets.map((n) => (
                    <option key={n.id} value={n.id}>
                      {n.id}: {n.title}
                    </option>
                  ))}
                </select>
                <input
                  className="input"
                  aria-label={`Why, relation ${String(i + 1)}`}
                  placeholder="Why"
                  value={ed.rationale}
                  onChange={(e) => update({ rationale: e.target.value })}
                />
                <button
                  type="button"
                  className="btn-icon"
                  aria-label={`Remove relation ${String(i + 1)}`}
                  onClick={() => setEdges((all) => all.filter((_, j) => j !== i))}
                >
                  <Icon icon={Delete02Icon} size={16} />
                </button>
              </div>
            );
          })}
          {types.length > 0 && (
            <button
              type="button"
              className="btn-line caps"
              onClick={() =>
                setEdges((all) => [
                  ...all,
                  {
                    from: node.id,
                    type: types[0]?.[0] ?? "",
                    to: "",
                    rationale: "",
                    sourceRefs: lines(refs).slice(0, 1),
                  },
                ])
              }
            >
              Add relation <Icon icon={Add01Icon} size={14} />
            </button>
          )}
        </fieldset>

        {notice}
        {long !== undefined && (
          <p className="error-text" role="alert">
            {long} is over 32 KB, more than an agent can use. Shorten it, or move the long text to a
            reference document.
          </p>
        )}
        <div className="modal-actions">
          <button className="btn-line caps" type="button" onClick={onClose}>
            Cancel
          </button>
          <button className="btn-dark caps" type="submit" disabled={save.busy}>
            Save record
          </button>
        </div>
      </form>
    </Dialog>
  );
}

export function DocumentEditor({
  path,
  doc,
  version,
  reread,
  onClose,
  onSaved,
}: {
  path: string;
  doc: { sourceId: string; path: string; isNew: boolean };
  version: number;
  reread: () => Promise<DraftView>;
  onClose: () => void;
  onSaved: (view: DraftView) => void;
}) {
  const [sourceId, setSourceId] = useState(doc.sourceId);
  const [docPath, setDocPath] = useState(doc.path);
  const [content, setContent] = useState("");
  const save = useAction(
    useCallback(
      (body: { sourceId: string; path: string; content: string; version: number }) =>
        api<DraftView>(`${path}/documents`, { method: "PUT", body }),
      [path],
    ),
  );
  const [base, notice] = useBase(version, reread, save.error);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const saved = await save.run({
      sourceId: sourceId.trim(),
      path: docPath.trim(),
      content,
      version: base,
    });
    if (saved !== undefined) onSaved(saved);
  };
  return (
    <Dialog
      open
      title={doc.isNew ? "Add reference document" : `Replace ${doc.path}`}
      onClose={onClose}
      wide
    >
      <form className="stack" onSubmit={submit}>
        <div className="grid-2">
          <div className="field">
            <label htmlFor="doc-id">Source id</label>
            <input
              id="doc-id"
              className="input mono"
              required
              disabled={!doc.isNew}
              value={sourceId}
              onChange={(e) => setSourceId(e.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="doc-path">Path in the repository</label>
            <input
              id="doc-path"
              className="input mono"
              required
              value={docPath}
              onChange={(e) => setDocPath(e.target.value)}
            />
          </div>
        </div>
        <div className="field">
          <label htmlFor="doc-text">Text</label>
          <textarea
            id="doc-text"
            className="input area mono"
            rows={14}
            required
            value={content}
            onChange={(e) => setContent(e.target.value)}
          />
        </div>
        <p className="hint">
          Records cite a line that is exactly an anchor in brackets, like{" "}
          <span className="mono">[REQ-EMAIL]</span>. The text is stored by its hash and never
          changes afterwards.
        </p>
        {notice}
        <div className="modal-actions">
          <button className="btn-line caps" type="button" onClick={onClose}>
            Cancel
          </button>
          <button className="btn-dark caps" type="submit" disabled={save.busy}>
            Save document
          </button>
        </div>
      </form>
    </Dialog>
  );
}
