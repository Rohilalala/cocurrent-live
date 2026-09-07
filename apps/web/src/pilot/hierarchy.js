/**
 * Organization → project → membership.
 *
 * Every node here comes from `GET /pilot/v1/projects/:id/hierarchy` for a
 * project the server agreed to show this caller. Memberships for the same
 * person are linked by `userId` so one human reads as one human, while each
 * project assignment stays a separate node with its own authority and task
 * role — the two facts are never merged.
 */
import { h, icon } from "../lib/dom.js";
import { api } from "../lib/api.js";
import { graphSurface } from "../lib/graph.js";
import { isAdmin, memberships, selectProject } from "../lib/store.js";
import { actionForm, asyncBlock, card, empty, field, when } from "./ui.js";
import { pill } from "../components.js";

/** @typedef {import("@cocurrent/contracts").PilotHierarchy} Hierarchy */

/** @param {string} authority */
const authorityPill = (authority) =>
  pill(authority === "pm" ? "running" : "unknown", authority === "pm" ? "PM" : "Member");

/** Load every hierarchy the caller may read, so cross-project identity is real. */
async function loadAll() {
  const projects = await api.projects();
  /** @type {Hierarchy[]} */
  const hierarchies = [];
  for (const p of projects) {
    // Sequential on purpose: a demo has a handful of projects and a burst of
    // parallel requests buys nothing but a noisier server log.
    hierarchies.push(await api.hierarchy(p.id));
  }
  return hierarchies;
}

/**
 * @param {readonly Hierarchy[]} all
 * @returns {{nodes:any[], edges:any[], byId:Map<string,any>}}
 */
function buildGraph(all) {
  const nodes = [];
  const edges = [];
  const byId = new Map();
  /** @type {Map<string,{name:string}>} */
  const orgs = new Map();

  for (const hierarchy of all) orgs.set(hierarchy.organization.id, hierarchy.organization);

  for (const [id, org] of orgs) {
    const nodeId = `org:${id}`;
    nodes.push({ id: nodeId, label: org.name, sublabel: "Organization", level: 0, kind: "org" });
    byId.set(nodeId, { type: "organization", organization: org });
  }

  for (const hierarchy of all) {
    const projectNodeId = `project:${hierarchy.project.id}`;
    nodes.push({
      id: projectNodeId,
      label: hierarchy.project.name,
      sublabel: `Context revision ${hierarchy.project.contextRevision}`,
      badge: `${hierarchy.pms.length + hierarchy.members.length}`,
      level: 1,
      kind: "project",
    });
    byId.set(projectNodeId, { type: "project", hierarchy });
    edges.push({
      id: `e:${projectNodeId}`,
      source: `org:${hierarchy.organization.id}`,
      target: projectNodeId,
    });

    for (const member of [...hierarchy.pms, ...hierarchy.members]) {
      const memberNodeId = `member:${hierarchy.project.id}:${member.memberId}`;
      nodes.push({
        id: memberNodeId,
        label: member.displayName,
        sublabel: member.taskRole || "no task role",
        badge: member.authority === "pm" ? "PM" : "",
        level: 2,
        kind: member.authority === "pm" ? "pm" : "member",
      });
      byId.set(memberNodeId, { type: "member", member, hierarchy });
      edges.push({ id: `e:${memberNodeId}`, source: projectNodeId, target: memberNodeId });
    }
  }
  return { nodes, edges, byId };
}

/** Every assignment this person holds, across the projects we could read. */
function assignmentsFor(all, userId) {
  const out = [];
  for (const hierarchy of all) {
    for (const m of [...hierarchy.pms, ...hierarchy.members]) {
      if (m.userId === userId) out.push({ member: m, hierarchy });
    }
  }
  return out;
}

/** @param {readonly Hierarchy[]} all @param {any} selection @param {()=>void} reload */
function detailPanel(all, selection, reload) {
  if (!selection) {
    return h("aside", { class: "detail" }, [
      h("p", {
        class: "detail__hint",
        text: "Select a node to see who it is and what they may do.",
      }),
    ]);
  }

  if (selection.type === "organization") {
    return h("aside", { class: "detail" }, [
      h("h2", { class: "detail__title", text: selection.organization.name }),
      h("p", { class: "detail__kind", text: "Organization" }),
      h("dl", { class: "deflist" }, [
        h("dt", { text: "Created" }),
        h("dd", { text: when(selection.organization.createdAt) }),
      ]),
    ]);
  }

  if (selection.type === "project") {
    const p = selection.hierarchy.project;
    return h("aside", { class: "detail" }, [
      h("h2", { class: "detail__title", text: p.name }),
      h("p", { class: "detail__kind", text: "Project" }),
      h("dl", { class: "deflist" }, [
        h("dt", { text: "Organization" }),
        h("dd", { text: p.organizationName }),
        h("dt", { text: "Context revision" }),
        h("dd", { class: "mono", text: String(p.contextRevision) }),
        h("dt", { text: "Task roles in use" }),
        h("dd", { text: selection.hierarchy.taskRoles.join(", ") || "none yet" }),
        h("dt", { text: "People" }),
        h("dd", {
          text: `${selection.hierarchy.pms.length} PM, ${selection.hierarchy.members.length} member`,
        }),
      ]),
      h(
        "button",
        {
          class: "btn",
          type: "button",
          onClick: () => selectProject(p.id),
        },
        ["Make this the selected project"],
      ),
    ]);
  }

  const { member, hierarchy } = selection;
  const assignments = assignmentsFor(all, member.userId);
  const own = memberships().find((m) => m.projectId === hierarchy.project.id);
  const mayEditRole = isAdmin() || own?.authority === "pm";
  const mayEditAuthority = isAdmin();

  return h("aside", { class: "detail" }, [
    h("h2", { class: "detail__title", text: member.displayName }),
    h("p", { class: "detail__kind", text: `@${member.username}` }),
    h("div", { class: "chips" }, [
      authorityPill(member.authority),
      h("span", { class: "chip", text: member.taskRole || "no task role" }),
    ]),
    h("dl", { class: "deflist" }, [
      h("dt", { text: "Project" }),
      h("dd", { text: hierarchy.project.name }),
      h("dt", { text: "Membership id" }),
      h("dd", { class: "mono", text: member.memberId }),
      h("dt", { text: "Paired devices" }),
      h("dd", { text: String(member.deviceCount) }),
    ]),

    assignments.length > 1
      ? h("div", { class: "detail__section" }, [
          h("h3", { class: "detail__subtitle", text: "Other project assignments" }),
          h(
            "ul",
            { class: "plainlist" },
            assignments
              .filter((a) => a.hierarchy.project.id !== hierarchy.project.id)
              .map((a) =>
                h("li", {}, [
                  h("span", { text: a.hierarchy.project.name }),
                  h("span", {
                    class: "plainlist__meta",
                    text: `${a.member.authority} · ${a.member.taskRole || "no task role"}`,
                  }),
                ]),
              ),
          ),
        ])
      : null,

    h(
      "a",
      {
        class: "btn btn--block",
        href: `#/context/${encodeURIComponent(hierarchy.project.id)}/${encodeURIComponent(member.memberId)}`,
      },
      [icon("book"), h("span", { text: "Inspect the context they receive" })],
    ),

    mayEditRole
      ? actionForm({
          title: "Change assignment",
          note: mayEditAuthority
            ? "Product Admin may change both fields."
            : "A PM may change the task role only. Authority is a Product Admin action and the server refuses it here.",
          fields: [
            field({
              label: "Task role",
              name: "taskRole",
              value: member.taskRole,
              placeholder: "backend",
              hint: "Lowercased by the server. Drives which knowledge this person receives.",
            }),
            ...(mayEditAuthority
              ? [
                  field({
                    label: "Authority",
                    name: "authority",
                    value: member.authority,
                    options: [
                      { value: "member", label: "member" },
                      { value: "pm", label: "pm" },
                    ],
                  }),
                ]
              : []),
          ],
          submitLabel: "Save assignment",
          onSubmit: async (values) => {
            /** @type {{taskRole?:string, authority?:import("@cocurrent/contracts").PilotAuthority}} */
            const body = {};
            if (values.taskRole !== undefined && values.taskRole !== member.taskRole) {
              body.taskRole = values.taskRole;
            }
            if (mayEditAuthority && values.authority && values.authority !== member.authority) {
              body.authority = /** @type {any} */ (values.authority);
            }
            if (Object.keys(body).length === 0) return "Nothing changed.";
            const updated = await api.patchMember(hierarchy.project.id, member.memberId, body);
            // Only after the server accepted: refetch so the graph shows the
            // stored state, never the state we hoped for.
            reload();
            return `Saved. Server reports ${updated.authority} · ${updated.taskRole || "no task role"}.`;
          },
        })
      : h("p", {
          class: "detail__hint",
          text: "You may not change this assignment. Only a Product Admin, or the project's PM for task roles, can.",
        }),
  ]);
}

/** @param {readonly Hierarchy[]} all */
function membershipTable(all, onSelect) {
  const rows = [];
  for (const hierarchy of all) {
    for (const member of [...hierarchy.pms, ...hierarchy.members]) {
      rows.push(
        h(
          "tr",
          {
            class: "datatable__row",
            tabindex: "0",
            onClick: () => onSelect(`member:${hierarchy.project.id}:${member.memberId}`),
          },
          [
            h("td", {}, [
              h("span", { text: member.displayName }),
              h("span", { class: "datatable__sub", text: `@${member.username}` }),
            ]),
            h("td", { text: hierarchy.organization.name }),
            h("td", { text: hierarchy.project.name }),
            h("td", {}, [authorityPill(member.authority)]),
            h("td", { text: member.taskRole || "—" }),
            h("td", { class: "mono", text: String(member.deviceCount) }),
          ],
        ),
      );
    }
  }
  return h("table", { class: "datatable" }, [
    h("caption", { class: "sr-only", text: "Project memberships" }),
    h("thead", {}, [
      h("tr", {}, [
        h("th", { scope: "col", text: "Person" }),
        h("th", { scope: "col", text: "Organization" }),
        h("th", { scope: "col", text: "Project" }),
        h("th", { scope: "col", text: "Authority" }),
        h("th", { scope: "col", text: "Task role" }),
        h("th", { scope: "col", text: "Devices" }),
      ]),
    ]),
    h("tbody", {}, rows),
  ]);
}

export function renderHierarchy() {
  /** @type {string|null} */
  let selectedId = null;

  const body = asyncBlock({
    label: "Reading the project hierarchy.",
    pollMs: 5000,
    load: loadAll,
    render: (all, reload) => {
      if (all.length === 0) {
        return empty({
          title: "No projects visible",
          body: "You are signed in but the server returned no project you may see. A Product Admin adds you to one.",
        });
      }
      const { nodes, edges, byId } = buildGraph(all);
      const wrap = h("div", { class: "split" });
      const draw = () => {
        const graph = graphSurface({
          nodes,
          edges,
          selectedId,
          label: "Organization, project and membership hierarchy",
          onSelect: (id) => {
            selectedId = id;
            draw();
          },
        });
        wrap.replaceChildren(
          h("div", { class: "split__main" }, [
            graph,
            card("All memberships", [
              membershipTable(all, (id) => {
                selectedId = id;
                draw();
              }),
            ]),
          ]),
          detailPanel(all, selectedId ? byId.get(selectedId) : null, reload),
        );
      };
      draw();
      return wrap;
    },
  });

  return {
    title: "Hierarchy",
    lede: "Who belongs to which project, with what authority and which task role. Selecting a person opens their assignment and a link to the context they receive.",
    wide: true,
    body,
  };
}
