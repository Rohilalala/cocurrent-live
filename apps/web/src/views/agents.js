/** Agents: Create / Shared / Runs. */
import { h, icon } from "../lib/dom.js";
import { openDrawer, openMenu } from "../lib/overlay.js";
import * as fx from "../data/fixtures.js";
import { capabilityReason, resolve } from "../data/source.js";
import {
  avatarFor,
  bindingPill,
  candidatePill,
  defList,
  notice,
  pill,
  row,
  unavailablePanel,
  withResult,
  authorityOf,
} from "../components.js";
import { renderRunDetail } from "./run-detail.js";

/**
 * The four independent facts a native-client card must show.
 *
 * They are deliberately all `unknown`. Detection is not implemented anywhere in
 * the repository: nothing resolves an executable, reads a version, checks
 * authentication or confirms a binding. Presence of a binary on PATH would
 * establish only the first of these four, so a single "Connected" state would
 * be a false claim. No version, status, presence or last-check time is ever
 * hard-coded here, in any mode.
 */
const CLIENT_FACTS = /** @type {const} */ ([
  ["installed", "Installed", "An executable is resolvable at an absolute path."],
  [
    "authenticated",
    "Authenticated",
    "The client reports a usable credential. Cocurrent never reads a native token file.",
  ],
  ["compatible", "Compatible", "The client's reported version satisfies a declared minimum."],
  ["bound", "Bound", "A worktree binding exists for this device and session."],
]);

/** Supported pilot targets are Claude Code and Codex CLI (docs/DECISIONS.md D06). */
const NATIVE_CLIENTS = /** @type {const} */ ([
  { id: "claude-code", name: "Claude Code", supported: true },
  { id: "codex-cli", name: "Codex CLI", supported: true },
  {
    id: "cursor",
    name: "Cursor",
    supported: false,
    unsupportedReason:
      "Cursor is not a supported client in this pilot. It appears in no source file, and docs/DECISIONS.md D06 names Claude Code and Codex CLI on macOS and Linux as the first targets.",
  },
]);

function clientCard(client) {
  const head = h("div", { class: "card__head" }, [
    h("span", { class: "avatar", "aria-hidden": "true" }, [icon("terminal")]),
    h("div", { style: "flex:1 1 auto;min-width:0" }, [
      h("h3", { class: "card__title", text: client.name }),
      h("span", {
        class: "card__sub",
        text: client.supported ? "Supported pilot target" : "Not a supported client",
      }),
    ]),
    client.supported ? pill("unknown", "Unknown") : pill("unknown", "Unsupported"),
  ]);

  if (!client.supported) {
    return h("article", { class: "card" }, [
      head,
      h("div", { class: "notice notice--inline" }, [
        h("div", { class: "notice__body" }, [h("span", { text: client.unsupportedReason })]),
      ]),
    ]);
  }

  const facts = h("div", { class: "card__rows", role: "list" });
  for (const [, label, detail] of CLIENT_FACTS) {
    facts.append(
      h("div", { class: "row", role: "listitem", title: detail }, [
        h("span", { class: "row__k", text: label }),
        pill("unknown", "Unknown"),
      ]),
    );
  }

  return h("article", { class: "card" }, [
    head,
    facts,
    h("p", {
      class: "card__sub",
      style: "margin:0",
      text: "Last checked: never. Detection has not run.",
    }),
    h("div", { class: "card__foot" }, [
      h(
        "button",
        {
          class: "btn btn--block",
          type: "button",
          onClick: (e) =>
            showUnavailable(e.currentTarget, "harnessDetection", "Detect this client"),
        },
        [icon("refresh"), h("span", { text: "Detect" })],
      ),
    ]),
  ]);
}

/** @param {HTMLElement} anchor */
function showUnavailable(anchor, capabilityId, label) {
  openMenu(anchor, {
    label,
    items: [{ label: "Not available", disabled: true }],
    note: capabilityReason(capabilityId),
  });
}

function sessionCard(session, onOpen) {
  return h("article", { class: "card" }, [
    h("div", { class: "card__head" }, [
      avatarFor(session.owner),
      h("div", { style: "flex:1 1 auto;min-width:0" }, [
        h("h3", { class: "card__title card__title--mono", text: session.label }),
        h("span", { class: "card__sub", text: `${session.owner} · ${session.client}` }),
      ]),
      bindingPill(session.bindingState),
    ]),
    h("div", { class: "card__rows" }, [
      row("Project", session.project),
      row("Task", session.task),
      row("Device", session.device),
      row("Approved revision", `spec ${session.specRevision} · intent ${session.intentRevision}`),
      row("Verification setup", session.setupState === "ready" ? "Ready" : "Setup required"),
    ]),
    session.bindingState === "context_stale"
      ? h("div", { class: "notice notice--inline" }, [
          icon("alert"),
          h("div", { class: "notice__body" }, [
            h("strong", { text: "Context is stale" }),
            h("span", {
              text: "The approved specification advanced after this context was issued. Refresh the context in the native session before editing further. Cocurrent cannot stop an editor that is already running.",
            }),
          ]),
        ])
      : null,
    h("div", { class: "card__foot", style: "display:flex;gap:8px" }, [
      h("a", { class: "btn", href: `${globalThis.location.search}#/context/${session.id}` }, [
        icon("external"),
        h("span", { text: "Approved context" }),
      ]),
      h("button", { class: "btn btn--ghost", type: "button", onClick: () => onOpen(session) }, [
        h("span", { text: "Detail" }),
      ]),
    ]),
  ]);
}

function openSessionDrawer(session) {
  openDrawer({
    title: session.label,
    subtitle: `${session.owner} · ${session.client}`,
    build(body) {
      body.append(
        h("section", { class: "drawer__section" }, [
          h("h3", { text: "Binding" }),
          defList([
            ["Session id", session.id, true],
            ["Binding state", session.bindingState],
            ["Device", session.device],
            ["Project", session.project],
            ["Approved spec revision", String(session.specRevision)],
            ["Intent revision", String(session.intentRevision)],
            ["Verification setup", session.setupState],
          ]),
        ]),
        h("section", { class: "drawer__section" }, [
          h("h3", { text: "Lifecycle actions" }),
          notice({
            reason: "Pause, resume, handoff and finish are not available.",
            detail: capabilityReason("taskMutation"),
          }),
        ]),
      );
    },
  });
}

function createTab() {
  const wrap = h("div");
  const sessions = resolve("agents", fx.sessions);

  wrap.append(
    h("div", { class: "toolbar" }, [
      h("div", { class: "field" }, [
        h("span", { class: "field__icon" }, [icon("search")]),
        h("input", {
          type: "search",
          placeholder: "Filter sessions…",
          "aria-label": "Filter sessions",
          onInput: (e) => filterCards(list, e.currentTarget.value),
        }),
      ]),
      h(
        "button",
        {
          class: "btn",
          type: "button",
          onClick: (e) => showUnavailable(e.currentTarget, "harnessDetection", "Rescan devices"),
        },
        [icon("refresh"), h("span", { text: "Rescan" })],
      ),
    ]),
  );

  const list = h("div", { class: "cardgrid" });
  wrap.append(
    h("h2", { style: "font-size:15px;margin:0 0 12px", text: "Your sessions" }),
    withResult(
      sessions,
      (rows) => {
        for (const s of rows) {
          const card = sessionCard(s, openSessionDrawer);
          card.dataset.search =
            `${s.label} ${s.owner} ${s.project} ${s.bindingState}`.toLowerCase();
          list.append(card);
        }
        return list;
      },
      {
        unavailableTitle: "No sessions to show",
        empty: () =>
          unavailablePanel({ title: "No sessions", body: "No bound session was returned." }),
      },
    ),
  );

  wrap.append(
    h("h2", { style: "font-size:15px;margin:32px 0 4px", text: "Native clients on this device" }),
    h("p", {
      class: "page__lede",
      style: "margin-bottom:12px",
      text: "Installed, authenticated, compatible and bound are four separate facts. Detection is not implemented, so all four are unknown.",
    }),
    h(
      "div",
      { class: "cardgrid" },
      NATIVE_CLIENTS.map((c) => clientCard(c)),
    ),
  );
  return wrap;
}

function filterCards(container, query) {
  const q = String(query ?? "")
    .trim()
    .toLowerCase();
  let shown = 0;
  for (const card of Array.from(container.children)) {
    if (!(card instanceof HTMLElement) || !card.dataset.search) continue;
    const match = q === "" || card.dataset.search.includes(q);
    card.hidden = !match;
    if (match) shown += 1;
  }
  let empty = container.parentElement?.querySelector("[data-filter-empty]");
  if (shown === 0 && q !== "") {
    if (!empty) {
      empty = unavailablePanel({ title: "No matches", body: `Nothing matches “${query}”.` });
      empty.setAttribute("data-filter-empty", "");
      container.after(empty);
    }
  } else empty?.remove();
}

function sharedTab() {
  return h("div", {}, [
    h("div", { class: "notice", style: "margin-bottom:24px" }, [
      h("div", { class: "notice__body" }, [
        h("strong", { text: "Shared session profiles" }),
        h("span", {
          text: "A shared profile would let teammates reuse the same session settings. Sharing would never include provider credentials and would never grant remote execution to another user.",
        }),
      ]),
    ]),
    unavailablePanel({
      title: "Sharing is not available",
      body: capabilityReason("agents"),
      detail:
        "No agent configuration entity exists, so there is nothing to share and no sharing contract to honour.",
    }),
  ]);
}

const rowsFor = (items) =>
  items.map((r) => {
    const el = h(
      "button",
      {
        class: `runrow${r.current ? "" : " runrow--superseded"}`,
        type: "button",
        onClick: () =>
          openDrawer({
            title: r.taskTitle,
            subtitle: `attempt #${r.attemptOrdinal}`,
            build: (body) => renderRunDetail(body, r),
          }),
      },
      [
        candidatePill(r.status),
        h("span", { class: "runrow__body" }, [
          h("span", { class: "runrow__title", text: r.taskTitle }),
          h("span", {
            class: "runrow__sub",
            text: `${r.taskId} · attempt #${r.attemptOrdinal} · authority: ${authorityOf(r.status)}`,
          }),
        ]),
        h("span", { class: "runrow__ids" }, [
          h("span", { class: "mono", style: "display:block", text: r.candidateDigest }),
          h("span", { style: "display:block", text: r.durationLabel ?? "—" }),
        ]),
      ],
    );
    el.dataset.search = `${r.taskTitle} ${r.candidateDigest} ${r.status}`.toLowerCase();
    return el;
  });

const runSection = (title, note, items) =>
  h("section", { style: "margin-bottom:28px" }, [
    h("h2", { style: "font-size:15px;margin:0 0 4px", text: title }),
    h("p", { class: "page__lede", style: "margin-bottom:12px", text: note }),
    ...items,
  ]);

function runsTab() {
  const wrap = h("div");
  const runs = resolve("liveStatus", fx.runs);

  const list = h("div", { class: "runlist" });
  const summary = h("p", { class: "card__sub", style: "margin:0", role: "status" });

  wrap.append(
    h("div", { class: "toolbar" }, [
      h("div", { class: "field" }, [
        h("span", { class: "field__icon" }, [icon("search")]),
        h("input", {
          type: "search",
          placeholder: "Filter runs…",
          "aria-label": "Filter runs",
          onInput: (e) => filterCards(list, e.currentTarget.value),
        }),
      ]),
      summary,
    ]),
  );

  wrap.append(
    withResult(
      runs,
      (rows) => {
        const current = rows.filter((r) => r.current);
        const historical = rows.filter((r) => !r.current);
        summary.textContent = `${current.length} current, ${historical.length} historical`;

        list.append(
          runSection(
            "Current evidence",
            "Evidence for the latest candidate of each task.",
            rowsFor(current),
          ),
          runSection(
            "Historical and superseded",
            "Kept for audit. A superseded pass is not a current pass.",
            rowsFor(historical),
          ),
        );
        return list;
      },
      { unavailableTitle: "No verification evidence" },
    ),
  );
  return wrap;
}

/** @param {string|null} tab */
export function renderAgents(tab) {
  const body = tab === "shared" ? sharedTab() : tab === "runs" ? runsTab() : createTab();
  return {
    title: "Agents",
    lede: "Pair and manage native coding sessions you run yourself. Cocurrent supplies approved context before you edit and checks your saved source while you work. It never launches or drives a session for you.",
    action: h(
      "button",
      {
        class: "btn btn--primary",
        type: "button",
        onClick: (e) => showUnavailable(e.currentTarget, "agents", "New session"),
      },
      [icon("plus"), h("span", { text: "New session" })],
    ),
    body,
  };
}
