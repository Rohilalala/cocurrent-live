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
import { api } from "../lib/api.js";
import { graphSurface } from "../lib/graph.js";
import { canPublish, projectId } from "../lib/store.js";
import { asyncBlock, card, empty, errorBlock, empty as emptyState, when } from "./ui.js";

const KINDS = ["requirement", "component", "contract", "task", "decision", "document"];

/** A labelled, obviously synthetic starting document. */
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

function importTab() {
  const status = h("div", { class: "importstatus", role: "status", "aria-live": "polite" });
  const chosen = h("p", { class: "import__chosen", text: "No file chosen." });
  const submit = hf("button", {
    class: "btn btn--primary",
    type: "button",
    text: "Publish import",
    disabled: "disabled",
  });
  /** @type {import("@cocurrent/contracts").PilotKnowledgeImport|null} */
  let parsed = null;

  const input = hf("input", {
    class: "control",
    type: "file",
    accept: "application/json,.json",
    "aria-label": "Knowledge JSON document",
    onChange: async (ev) => {
      const file = ctl(ev).files?.[0];
      parsed = null;
      submit.disabled = true;
      status.replaceChildren();
      if (!file) {
        chosen.textContent = "No file chosen.";
        return;
      }
      chosen.textContent = `${file.name} — ${file.size} bytes`;
      const text = await file.text();
      try {
        parsed = JSON.parse(text);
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
      submit.disabled = false;
      status.replaceChildren(
        h("p", {
          class: "formstatus__ok",
          text: "Parses as JSON. The server validates the schema, bounds and edge endpoints when you publish.",
        }),
      );
    },
  });

  submit.addEventListener("click", async () => {
    const id = projectId();
    if (!id || !parsed) return;
    submit.disabled = true;
    status.replaceChildren(h("p", { class: "formstatus__busy", text: "Publishing…" }));
    try {
      const result = await api.importKnowledge(id, parsed);
      status.replaceChildren(
        h("div", { class: "notice notice--inline", role: "status" }, [
          icon("check"),
          h("div", { class: "notice__body" }, [
            h("strong", {
              text: `Published revision ${result.revision.revision}.`,
            }),
            h("span", {
              text: `${result.revision.nodeCount} nodes, ${result.revision.edgeCount} edges. Project context revision is now ${result.contextRevision}.`,
            }),
          ]),
        ]),
      );
    } catch (err) {
      // No revision is shown. A rejected import published nothing.
      status.replaceChildren(errorBlock(err, "Import rejected — nothing was published"));
    } finally {
      submit.disabled = false;
    }
  });

  if (!canPublish()) {
    return emptyState({
      title: "Importing needs PM authority",
      body: "Only a project PM or a Product Admin may publish project knowledge. You can read what has been published on the Graph tab.",
    });
  }

  return h("div", { class: "cardgrid" }, [
    card(
      "Import a knowledge document",
      [
        h("p", {
          class: "card__sub",
          text: "A JSON document matching the shared import schema. The whole document is accepted or rejected together; a rejected import changes nothing and publishes no revision.",
        }),
        h("div", { class: "notice notice--inline", role: "note" }, [
          icon("alert"),
          h("div", { class: "notice__body" }, [
            h("strong", { text: "This replaces the visible graph; it does not add to it." }),
            h("span", {
              text: "An import publishes a NEW revision whose nodes and edges are the whole graph from then on. Anything you leave out of this document stops being current. Earlier revisions are immutable and stay in the history below — nothing is deleted — but to keep an existing node you must include it in this file.",
            }),
          ]),
        ]),
        input,
        chosen,
        h("div", { class: "actionform__foot" }, [submit]),
        status,
      ],
      hf("button", {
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
        h("li", {}, [h("span", { text: "≤500 nodes, ≤1500 edges, ≤1 MiB document" })]),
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
