/**
 * Project knowledge: the imported graph, and the importer that publishes it.
 *
 * The graph draws exactly the nodes and edges `GET .../knowledge` returned for
 * this caller, which the server has already filtered to what they may see. No
 * relationship is inferred here, and a node the server withheld is simply not
 * present — the dashboard never reconstructs one.
 *
 * A published revision number is shown only after the server reported success.
 */
import { ctl, h, hf, icon } from "../lib/dom.js";
import { api, ApiError } from "../lib/api.js";
import { graphSurface } from "../lib/graph.js";
import { canPublish, projectId } from "../lib/store.js";
import { asyncBlock, card, empty, errorBlock, empty as emptyState, when } from "./ui.js";

const KINDS = ["requirement", "component", "contract", "task", "decision", "document"];

/**
 * A labelled, obviously synthetic starting document.
 * @returns {import("@cocurrent/contracts").PilotKnowledgeImport}
 */
export function templateDocument() {
  return {
    schemaVersion: "1",
    title: "Example project knowledge (synthetic)",
    nodes: [
      {
        id: "req-checkout",
        kind: "requirement",
        title: "Checkout must show tax before payment",
        body: "Synthetic example. Replace with your own requirement text.",
        roleKeys: [],
        sourceRefs: ["docs/PRD.md#checkout"],
      },
      {
        id: "cmp-tax-service",
        kind: "component",
        title: "Tax service",
        body: "Synthetic example. Owns tax rate lookup for the checkout flow.",
        roleKeys: ["backend"],
        sourceRefs: [],
      },
      {
        id: "dec-round-half-up",
        kind: "decision",
        title: "Round tax half up",
        body: "Synthetic example. Recorded so both sides of the API agree.",
        roleKeys: [],
        sourceRefs: [],
      },
    ],
    edges: [
      { id: "e1", source: "req-checkout", target: "cmp-tax-service", type: "implemented_by" },
      { id: "e2", source: "cmp-tax-service", target: "dec-round-half-up", type: "constrained_by" },
    ],
  };
}

function downloadTemplate() {
  const blob = new Blob([JSON.stringify(templateDocument(), null, 2)], {
    type: "application/json",
  });
  const url = URL.createObjectURL(blob);
  const a = h("a", { href: url, download: "knowledge-import.template.json" });
  document.body.append(a);
  a.click();
  a.remove();
  globalThis.setTimeout(() => URL.revokeObjectURL(url), 2000);
}

/** @param {import("@cocurrent/contracts").PilotKnowledgeView} view */
function graphOf(view, filter, query, selectedId, onSelect) {
  const visible = view.nodes.filter((n) => {
    if (filter !== "all" && n.kind !== filter) return false;
    if (!query) return true;
    const q = query.toLowerCase();
    return n.title.toLowerCase().includes(q) || n.id.toLowerCase().includes(q);
  });
  const ids = new Set(visible.map((n) => n.id));
  const edges = view.edges
    .filter((e) => ids.has(e.source) && ids.has(e.target))
    .map((e) => ({ id: e.id, source: e.source, target: e.target, label: e.type }));

  // Deterministic banding: a node with no incoming edge sits above the ones it
  // points at. Pure presentation — it invents no relationship.
  /** @type {Map<string, number>} */
  const level = new Map();
  const incoming = new Set(edges.map((e) => e.target));
  for (const n of visible) level.set(n.id, incoming.has(n.id) ? 1 : 0);
  for (const e of edges) {
    const source = level.get(e.source) ?? 0;
    level.set(e.target, Math.max(level.get(e.target) ?? 1, source + 1));
  }

  return {
    visible,
    surface: graphSurface({
      label: "Project knowledge graph",
      selectedId,
      onSelect,
      nodes: visible.map((n) => ({
        id: n.id,
        label: n.title,
        sublabel: n.kind,
        badge: n.roleKeys.length ? n.roleKeys.join(",") : "",
        kind: n.kind,
        level: Math.min(4, level.get(n.id) ?? 0),
      })),
      edges,
    }),
  };
}

/** @param {import("@cocurrent/contracts").PilotKnowledgeNode|undefined} node */
function nodeDetail(node, revision) {
  if (!node) {
    return h("aside", { class: "detail" }, [
      h("p", { class: "detail__hint", text: "Select a node to read it." }),
    ]);
  }
  return h("aside", { class: "detail" }, [
    h("h2", { class: "detail__title", text: node.title }),
    h("p", { class: "detail__kind", text: node.kind }),
    h("dl", { class: "deflist" }, [
      h("dt", { text: "Node id" }),
      h("dd", { class: "mono", text: node.id }),
      h("dt", { text: "Revision" }),
      h("dd", { class: "mono", text: revision ? String(revision.revision) : "—" }),
      h("dt", { text: "Role audience" }),
      h("dd", {
        text: node.roleKeys.length ? node.roleKeys.join(", ") : "Project-wide (every member)",
      }),
      h("dt", { text: "Source references" }),
      h("dd", { text: node.sourceRefs.length ? node.sourceRefs.join(", ") : "none recorded" }),
    ]),
    h("div", { class: "detail__section" }, [
      h("h3", { class: "detail__subtitle", text: "Body" }),
      h("pre", { class: "bodytext", text: node.body }),
    ]),
  ]);
}

function graphTab() {
  let filter = "all";
  let query = "";
  let selectedId = null;

  return asyncBlock({
    label: "Reading project knowledge.",
    pollMs: 5000,
    load: () => {
      const id = projectId();
      if (!id) throw new Error("no project");
      return api.knowledge(id);
    },
    render: (view) => {
      if (!view.revision || view.nodes.length === 0) {
        return empty({
          title: "No project knowledge yet",
          body: "Nothing has been imported into this project. A PM or Product Admin publishes a knowledge graph by uploading a JSON document on the Import tab — start from the downloadable template there.",
        });
      }
      const revision = view.revision;
      const wrap = h("div", {});
      const draw = () => {
        const { visible, surface } = graphOf(view, filter, query, selectedId, (id) => {
          selectedId = id;
          draw();
        });
        const search = hf("input", {
          class: "control",
          type: "search",
          value: query,
          placeholder: "Search title or id…",
          "aria-label": "Search knowledge nodes",
          onInput: (e) => {
            query = ctl(e).value;
            draw();
            /** @type {HTMLInputElement|null} */ (wrap.querySelector(".toolbar input"))?.focus();
          },
        });
        const kinds = h(
          "div",
          { class: "chips", role: "group", "aria-label": "Filter by kind" },
          ["all", ...KINDS].map((k) =>
            h(
              "button",
              {
                type: "button",
                class: "chip",
                dataset: { kind: k },
                "aria-pressed": filter === k ? "true" : "false",
                onClick: () => {
                  filter = k;
                  draw();
                },
              },
              [k],
            ),
          ),
        );
        wrap.replaceChildren(
          h("div", { class: "toolbar" }, [
            search,
            kinds,
            h("span", {
              class: "toolbar__count",
              text: `${visible.length} of ${view.nodes.length} nodes · revision ${revision.revision}`,
            }),
          ]),
          h("div", { class: "split" }, [
            h("div", { class: "split__main" }, [surface]),
            nodeDetail(
              view.nodes.find((n) => n.id === selectedId),
              revision,
            ),
          ]),
          card("Revision history", [
            h(
              "ul",
              { class: "plainlist" },
              view.history.map((r) =>
                h("li", {}, [
                  h("span", { text: `Revision ${r.revision} — ${r.title}` }),
                  h("span", {
                    class: "plainlist__meta",
                    text: `${r.nodeCount} nodes, ${r.edgeCount} edges · ${r.publishedByUsername} (${r.publishedByAuthority}) · ${when(r.publishedAt)}`,
                  }),
                ]),
              ),
            ),
          ]),
        );
      };
      draw();
      return wrap;
    },
  });
}

/** @param {readonly string[]} ids @param {string} label */
function idList(ids, label) {
  if (ids.length === 0) return null;
  return h("li", {}, [
    h("span", { text: `${label} (${ids.length})` }),
    h("span", {
      class: "plainlist__meta mono",
      text: ids.slice(0, 12).join(", ") + (ids.length > 12 ? " …" : ""),
    }),
  ]);
}

function importTab() {
  const status = h("div", { class: "importstatus", role: "status", "aria-live": "polite" });
  const chosen = h("p", { class: "import__chosen", text: "No file chosen." });
  const review = h("div", { class: "importreview" });
  const submit = hf("button", {
    class: "btn btn--primary",
    type: "button",
    text: "Replace project knowledge",
    disabled: "disabled",
  });

  /** @type {{document:any, expectedKnowledgeRevision:number}|null} */
  let ready = null;

  /**
   * Show what replacing would do, before anything is written.
   * @param {import("@cocurrent/contracts").PilotKnowledgeValidationResult} result
   */
  function renderReview(result) {
    if (!result.valid) {
      ready = null;
      submit.disabled = true;
      return h("div", { class: "emptystate emptystate--error", role: "alert" }, [
        h("h3", { text: "The server rejected this document" }),
        h("p", { text: "Nothing was published. Fix these and choose the file again." }),
        h(
          "ul",
          { class: "errorlist" },
          result.problems.map((problem) => h("li", { text: problem })),
        ),
      ]);
    }

    const impact = result.impact;
    const removals = impact ? impact.removedNodeIds.length + impact.removedEdgeIds.length : 0;

    return h("div", { class: "importreview__body" }, [
      h(
        "div",
        { class: removals > 0 ? "notice notice--inline" : "notice notice--inline", role: "note" },
        [
          icon("alert"),
          h("div", { class: "notice__body" }, [
            h("strong", {
              text:
                removals > 0
                  ? `This replacement removes ${removals} item(s) that are current today.`
                  : "This replacement removes nothing that is current today.",
            }),
            h("span", {
              text: `Publishing writes revision ${result.currentKnowledgeRevision + 1} as the whole current document. Revision ${result.currentKnowledgeRevision} stays readable in the history and is never rewritten.`,
            }),
          ]),
        ],
      ),
      h("dl", { class: "deflist deflist--grid" }, [
        h("dt", { text: "Document" }),
        h("dd", { text: `${result.nodeCount} nodes, ${result.edgeCount} edges` }),
        h("dt", { text: "Replaces revision" }),
        h("dd", { class: "mono", text: String(result.currentKnowledgeRevision) }),
        h("dt", { text: "Project context revision" }),
        h("dd", { class: "mono", text: String(result.contextRevision) }),
      ]),
      impact
        ? h(
            "ul",
            { class: "plainlist" },
            [
              idList(impact.addedNodeIds, "Nodes added"),
              idList(impact.removedNodeIds, "Nodes removed"),
              idList(impact.changedNodeIds, "Nodes changed"),
              idList(impact.addedEdgeIds, "Relationships added"),
              idList(impact.removedEdgeIds, "Relationships removed"),
            ].filter(Boolean),
          )
        : null,
      impact && impact.roleImpact.length
        ? card("What each task role would see", [
            h(
              "ul",
              { class: "plainlist" },
              impact.roleImpact.map((r) =>
                h("li", {}, [
                  h("span", { text: r.roleKey }),
                  h("span", {
                    class: "plainlist__meta",
                    text: `${r.before} → ${r.after} visible nodes`,
                  }),
                ]),
              ),
            ),
          ])
        : null,
    ]);
  }

  const input = hf("input", {
    class: "control",
    type: "file",
    accept: "application/json,.json",
    "aria-label": "Knowledge JSON document",
    onChange: async (ev) => {
      const file = ctl(ev).files?.[0];
      ready = null;
      submit.disabled = true;
      review.replaceChildren();
      status.replaceChildren();
      if (!file) {
        chosen.textContent = "No file chosen.";
        return;
      }
      chosen.textContent = `${file.name} — ${file.size} bytes`;

      let parsed;
      try {
        parsed = JSON.parse(await file.text());
      } catch (err) {
        status.replaceChildren(
          h("div", { class: "emptystate emptystate--error", role: "alert" }, [
            h("h3", { text: "Not valid JSON" }),
            h("p", { text: String(err instanceof Error ? err.message : err) }),
            h("p", { text: "Nothing was sent to the server." }),
          ]),
        );
        return;
      }

      const pid = projectId();
      if (!pid) return;
      status.replaceChildren(
        h("p", { class: "formstatus__busy", text: "Checking with the server…" }),
      );
      try {
        // One runtime validator: the server's. This route writes nothing.
        const [full, result] = [
          await api.knowledgeFull(pid),
          await api.validateKnowledge(pid, parsed),
        ];
        status.replaceChildren();
        review.replaceChildren(renderReview(result));
        if (result.valid) {
          ready = { document: parsed, expectedKnowledgeRevision: full.knowledgeRevision };
          submit.disabled = false;
        }
      } catch (err) {
        status.replaceChildren(errorBlock(err, "Could not check this document"));
      }
    },
  });

  submit.addEventListener("click", async () => {
    const pid = projectId();
    if (!pid || !ready) return;
    submit.disabled = true;
    status.replaceChildren(h("p", { class: "formstatus__busy", text: "Publishing…" }));
    try {
      const result = await api.importKnowledge(
        pid,
        ready.expectedKnowledgeRevision,
        ready.document,
      );
      review.replaceChildren();
      ready = null;
      status.replaceChildren(
        h("div", { class: "notice notice--inline", role: "status" }, [
          icon("check"),
          h("div", { class: "notice__body" }, [
            h("strong", { text: `Published revision ${result.revision.revision}.` }),
            h("span", {
              text: `${result.revision.nodeCount} nodes, ${result.revision.edgeCount} edges. Project context revision is now ${result.contextRevision}. This published pilot knowledge; it approved no verification specification.`,
            }),
          ]),
        ]),
      );
    } catch (err) {
      // A rejected or conflicting import published nothing, and no revision is
      // shown. A CONFLICT means someone else published first: the impact
      // preview is now stale, so the document must be re-checked rather than
      // silently resubmitted against the newer revision.
      const conflict = err instanceof ApiError && err.code === "CONFLICT";
      ready = null;
      review.replaceChildren();
      status.replaceChildren(
        errorBlock(
          err,
          conflict
            ? "Project knowledge moved while you were reviewing — nothing was published"
            : "Import rejected — nothing was published",
        ),
      );
      if (conflict) {
        status.append(
          h("p", {
            class: "card__sub",
            text: "Choose the file again to re-check it against the revision that is current now.",
          }),
        );
      }
    }
  });

  if (!canPublish()) {
    return emptyState({
      title: "Importing needs PM authority",
      body: "Only a project PM or a Product Admin may publish project knowledge. You can read what has been published on the Graph tab.",
    });
  }

  return h("div", { class: "cardgrid cardgrid--stack" }, [
    card(
      "Replace project knowledge",
      [
        h("p", {
          class: "card__sub",
          text: "A JSON document matching the shared import schema. Choosing a file checks it against the server and shows exactly what would change — nothing is written until you publish.",
        }),
        h("div", { class: "notice notice--inline", role: "note" }, [
          icon("alert"),
          h("div", { class: "notice__body" }, [
            h("strong", { text: "An import replaces the document; it does not merge into it." }),
            h("span", {
              text: "The new revision becomes the whole current graph, so any node you leave out stops being current. Earlier revisions are immutable and stay in the history — nothing is deleted — but to keep an existing node you must include it in this file. Author it from the full graph, not from a role-filtered view.",
            }),
          ]),
        ]),
        input,
        chosen,
        review,
        h("div", { class: "actionform__foot" }, [submit]),
        status,
      ],
      h("button", {
        class: "btn",
        type: "button",
        onClick: downloadTemplate,
        text: "Download template",
      }),
    ),
    card("What the server checks", [
      h("ul", { class: "plainlist" }, [
        h("li", {}, [h("span", { text: 'schemaVersion is exactly "1"' })]),
        h("li", {}, [h("span", { text: "node and edge ids are unique and non-empty" })]),
        h("li", {}, [h("span", { text: `kind is one of ${KINDS.join(", ")}` })]),
        h("li", {}, [h("span", { text: "every edge endpoint names a node in the same document" })]),
        h("li", {}, [
          h("span", { text: "\u2264500 nodes, \u22641500 edges, \u22641 MiB document" }),
        ]),
        h("li", {}, [
          h("span", {
            text: "empty roleKeys means project-wide; a non-empty list restricts the node to those task roles",
          }),
        ]),
      ]),
      h("p", {
        class: "card__sub",
        text: "Imported text is data. It is stored, filtered and rendered, and is never executed or treated as an instruction. Publishing project knowledge does not approve or advance any verification specification.",
      }),
    ]),
  ]);
}

/** @param {string|null} tab */
export function renderKnowledgeGraph(tab) {
  return {
    title: "Knowledge",
    lede: "What the project has published, and who each part of it is addressed to.",
    wide: true,
    body: tab === "import" ? importTab() : graphTab(),
  };
}

export const KNOWLEDGE_GRAPH_TABS = /** @type {[string,string][]} */ ([
  ["graph", "Graph"],
  ["import", "Import"],
]);
