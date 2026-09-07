/**
 * Context inspector — what a specific member's session would receive.
 *
 * Everything on this screen is the server's answer to
 * `GET /pilot/v1/projects/:id/context-preview?memberId=…`. The rendered text is
 * printed exactly as received; the selection rules are NOT reimplemented here,
 * so the inspector cannot disagree with what a device is actually served.
 *
 * A preview proves what the server WOULD deliver. It is not evidence that a
 * Claude session read, understood or followed it, and nothing here says so.
 */
import { ctl, h, hf, icon } from "../lib/dom.js";
import { api } from "../lib/api.js";
import { isAdmin, membership, projectId, user } from "../lib/store.js";
import { asyncBlock, card, empty, when } from "./ui.js";
import { pill } from "../components.js";

/** @param {import("@cocurrent/contracts").PilotInclusionReason} reason */
export function reasonText(reason) {
  switch (reason.rule) {
    case "project_wide":
      return "Published to the whole project.";
    case "role_match":
      return `Addressed to task role "${reason.roleKey}".`;
    case "relationship_endpoints_included":
      return "Both ends of this relationship are in the bundle.";
    case "note_audience_project":
      return "Note published to the whole project.";
    case "note_audience_role":
      return `Note addressed to task role "${reason.roleKey}".`;
    case "file_shared_project":
      return "File shared with the whole project.";
    case "file_shared_role":
      return `File shared with task role "${reason.roleKey}".`;
    default:
      // An unknown rule is shown verbatim rather than guessed at.
      return String(/** @type {{rule:string}} */ (reason).rule);
  }
}

const KIND_LABEL = {
  knowledge: "Knowledge",
  relationship: "Relationship",
  note: "Note",
  "file-excerpt": "File excerpt",
};

/** @param {import("@cocurrent/contracts").PilotContextBundle} bundle */
function itemList(bundle) {
  return h(
    "ul",
    { class: "itemlist" },
    bundle.items.map((item) =>
      h("li", { class: "itemlist__item" }, [
        h("div", { class: "itemlist__head" }, [
          h("span", { class: "itemlist__kind", text: KIND_LABEL[item.kind] ?? item.kind }),
          h("span", { class: "itemlist__title", text: item.title }),
          pill(item.authority === "admin" ? "running" : "unknown", `by ${item.authority}`),
          item.truncated ? pill("review", "shortened") : null,
        ]),
        h("p", { class: "itemlist__why", text: reasonText(item.inclusionReason) }),
        h("p", { class: "itemlist__src mono", text: item.sourceRef }),
      ]),
    ),
  );
}

/** @param {import("@cocurrent/contracts").PilotContextPreview} preview */
function renderPreview(preview, reload) {
  const bundle = preview.bundle;
  const rendered = h("pre", { class: "renderedcontext", text: bundle.renderedContext });

  const copy = h("button", {
    class: "btn",
    type: "button",
    onClick: async (ev) => {
      const button = ctl(ev);
      try {
        await navigator.clipboard.writeText(bundle.renderedContext);
        button.textContent = "Copied";
      } catch {
        // Clipboard permission is not guaranteed. Select the text instead so
        // the user can copy it themselves rather than see a silent no-op.
        const range = document.createRange();
        range.selectNodeContents(rendered);
        const sel = globalThis.getSelection();
        sel?.removeAllRanges();
        sel?.addRange(range);
        button.textContent = "Selected — press copy";
      }
      globalThis.setTimeout(() => {
        button.textContent = "Copy context";
      }, 2500);
    },
    text: "Copy context",
  });

  return h("div", { class: "inspector" }, [
    h("div", { class: "inspector__head" }, [
      h("div", {}, [
        h("h2", { class: "inspector__who", text: preview.subject.displayName }),
        h("p", { class: "inspector__sub", text: `@${preview.subject.username}` }),
      ]),
      h("div", { class: "chips" }, [
        pill(
          preview.subject.authority === "pm" ? "running" : "unknown",
          preview.subject.authority === "pm" ? "PM" : "Member",
        ),
        h("span", { class: "chip", text: bundle.taskRole || "no task role" }),
      ]),
      h("div", { class: "inspector__actions" }, [
        hf("button", { class: "btn", type: "button", onClick: reload, text: "Refresh" }),
        copy,
      ]),
    ]),

    h("dl", { class: "deflist deflist--grid" }, [
      h("dt", { text: "Context revision" }),
      h("dd", { class: "mono", text: String(bundle.contextRevision) }),
      h("dt", { text: "Bundle hash" }),
      h("dd", { class: "mono", text: bundle.bundleHash }),
      h("dt", { text: "Rendered characters" }),
      h("dd", { class: "mono", text: `${bundle.renderedCharacters} of 8000` }),
      h("dt", { text: "Included items" }),
      h("dd", { class: "mono", text: String(bundle.items.length) }),
      h("dt", { text: "Generated" }),
      h("dd", { text: when(preview.generatedAt) }),
    ]),

    h("div", { class: "notice notice--inline", role: "note" }, [
      icon("alert"),
      h("div", { class: "notice__body" }, [
        h("strong", { text: "This is what the server would deliver." }),
        h("span", {
          text: "It is not a claim that a Claude session has received, read or followed it. Delivery to a device is a separate event, shown under Sessions.",
        }),
      ]),
    ]),

    card("Rendered context", [rendered]),

    card(`Included items (${bundle.items.length})`, [
      bundle.items.length
        ? itemList(bundle)
        : h("p", { class: "card__sub", text: "Nothing is authorized for this member yet." }),
    ]),

    card(
      `Optional items omitted (${bundle.omittedOptionalItems.length})`,
      bundle.omittedOptionalItems.length
        ? [
            h("p", {
              class: "card__sub",
              text: "Knowledge, relationships and notes are mandatory and are never dropped. Only file excerpts are optional, and each one omitted is named here with an id the member may retrieve.",
            }),
            h(
              "ul",
              { class: "plainlist" },
              bundle.omittedOptionalItems.map((o) =>
                h("li", {}, [
                  h("span", { text: `${KIND_LABEL[o.kind] ?? o.kind}: ${o.title}` }),
                  h("span", {
                    class: "plainlist__meta mono",
                    text: `${o.sourceRef}${o.fileId ? ` · file ${o.fileId}` : ""} · ${o.reason}`,
                  }),
                ]),
              ),
            ),
          ]
        : [
            h("p", {
              class: "card__sub",
              text: "Nothing was omitted. The whole authorized bundle fits the render budget.",
            }),
          ],
    ),
  ]);
}

/**
 * @param {string[]} params `[projectId?, memberId?]`, or empty for self.
 */
export function renderInspector(params) {
  const pid = params[0] || projectId();
  const requestedMemberId = params[1] ?? null;

  if (!pid) {
    return {
      title: "Context inspector",
      body: empty({
        title: "No project selected",
        body: "Choose a project in the header. Membership in a project is what makes a context bundle exist.",
      }),
    };
  }

  const body = h("div", {});

  // The member list is only readable by someone the server lets read it. A
  // plain member sees themselves; the picker simply does not appear.
  const mayInspectOthers = isAdmin() || membership()?.authority === "pm";

  const mount = (memberId) => {
    const block = asyncBlock({
      label: "Building the context preview.",
      load: () => api.contextPreview(pid, memberId),
      render: (preview, reload) => renderPreview(preview, reload),
    });
    const existing = body.querySelector(".inspector-slot");
    if (existing) existing.replaceChildren(block);
  };

  const slot = h("div", { class: "inspector-slot" });

  const picker = asyncBlock({
    label: "Reading members.",
    load: () => api.hierarchy(pid),
    render: (hierarchy) => {
      const all = [...hierarchy.pms, ...hierarchy.members];
      const me = all.find((m) => m.userId === user()?.id) ?? null;
      const selectable = mayInspectOthers ? all : me ? [me] : [];
      const initial = requestedMemberId ?? me?.memberId ?? selectable[0]?.memberId ?? null;

      if (!initial) {
        return empty({
          title: "No membership here",
          body: "You are not a member of this project, so there is no context bundle to inspect.",
        });
      }

      const select = hf(
        "select",
        {
          class: "control",
          "aria-label": "Member to inspect",
          disabled: selectable.length <= 1 ? "disabled" : null,
          onChange: (ev) => mount(ctl(ev).value),
        },
        selectable.map((m) =>
          h("option", { value: m.memberId, selected: m.memberId === initial ? "selected" : null }, [
            `${m.displayName} — ${m.authority} · ${m.taskRole || "no task role"}`,
          ]),
        ),
      );

      // Defer so `slot` is in the tree before the preview lands in it.
      globalThis.queueMicrotask(() => mount(initial));

      return h("div", { class: "toolbar" }, [
        h("span", { class: "toolbar__label", text: "Inspecting" }),
        select,
        mayInspectOthers
          ? null
          : h("span", {
              class: "toolbar__count",
              text: "A member may inspect only their own context.",
            }),
      ]);
    },
  });

  body.append(picker, slot);

  return {
    title: "Context inspector",
    lede: "The exact context the server would hand a member's paired session, with the rule that admitted every item.",
    wide: true,
    body,
  };
}
