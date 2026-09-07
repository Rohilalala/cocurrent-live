/**
 * Approved context for a session.
 *
 * This is the half of Cocurrent that runs before any editing: whether a session
 * may start, what blocks it, which approved revision it is bound to, the bundle
 * identity, and the mandatory records the agent must have loaded.
 *
 * `canStart` is decided by the server and only by the server. This view renders
 * the decision and its reasons; it never computes one, and it never offers a
 * control that would override one.
 */
import { h, icon } from "../lib/dom.js";
import * as fx from "../data/fixtures.js";
import { capabilityReason, fixturesEnabled, resolve } from "../data/source.js";
import { defList, notice, pill, withResult } from "../components.js";

/** docs/INTENT-LIFECYCLE.md:6 — the nine documented preconditions. */
const PRECONDITIONS = [
  "Authenticated member and bound worktree",
  "An approved specification",
  "Unambiguous task mapping",
  "All referenced IDs valid",
  "Task prerequisites satisfied",
  "Mandatory context complete",
  "No unresolved exclusive scope overlap",
  "Current revision",
  "Supported context delivery",
];

/** @param {string|null} sessionId */
export function renderContext(sessionId) {
  if (!sessionId) {
    const sessions = resolve("agents", fx.sessions);
    const body = withResult(
      sessions,
      (rows) =>
        h(
          "div",
          { class: "cardgrid" },
          rows.map((s) =>
            h(
              "a",
              {
                class: "card",
                href: `${globalThis.location.search}#/context/${s.id}`,
                style: "text-decoration:none;color:inherit",
              },
              [
                h("h3", { class: "card__title card__title--mono", text: s.label }),
                h("span", { class: "card__sub", text: `${s.owner} · ${s.project}` }),
              ],
            ),
          ),
        ),
      { unavailableTitle: "No sessions to show" },
    );
    return {
      title: "Approved context",
      lede: "Choose a session to inspect the context it is bound to.",
      body,
    };
  }

  const result = fixturesEnabled()
    ? { kind: /** @type {const} */ ("ok"), value: fx.contextBundle(sessionId), fixture: true }
    : { kind: /** @type {const} */ ("unavailable"), reason: capabilityReason("liveContext") };

  const body = withResult(
    result,
    (b) => {
      const blocked = b.blockedReasons.length > 0;
      return h("div", {}, [
        h("div", { style: "display:flex;align-items:center;gap:12px;margin-bottom:16px" }, [
          b.canStart ? pill("ok", "canStart: true") : pill("review", "canStart: false"),
          h("span", {
            class: "card__sub",
            text: b.canStart
              ? "Every mandatory precondition is satisfied."
              : "At least one precondition is unmet.",
          }),
        ]),

        blocked
          ? h("section", { style: "margin-bottom:24px" }, [
              ...b.blockedReasons.map((r) => notice({ reason: r.code, detail: r.message })),
              h("p", {
                class: "card__sub",
                style: "margin:8px 0 0",
                text: "Refresh the context from the native session before editing further. Cocurrent reports a stale context; it cannot stop an editor that is already running.",
              }),
            ])
          : null,

        h("section", { style: "margin-bottom:24px" }, [
          h("h2", { style: "font-size:15px;margin:0 0 12px", text: "Bundle identity" }),
          defList([
            ["Session", b.sessionId, true],
            ["Task", b.taskId, true],
            ["Approved spec revision", String(b.approvedSpecRevision)],
            ["Intent revision", String(b.intentRevision)],
            ["Bundle hash", b.bundleHash, true],
            ["Epoch", b.epochId, true],
            ["Scope", b.scope.join(", "), true],
          ]),
        ]),

        h("section", { style: "margin-bottom:24px" }, [
          h("h2", { style: "font-size:15px;margin:0 0 4px", text: "Mandatory context" }),
          h("p", {
            class: "page__lede",
            text: "These records must be loaded before the first edit. Mandatory content is never silently truncated.",
          }),
          h(
            "div",
            { class: "chips" },
            b.mandatoryIds.map((id) => h("span", { class: "chip mono", text: id })),
          ),
          b.deferredIds.length
            ? h("div", { style: "margin-top:12px" }, [
                h("p", {
                  class: "card__sub",
                  style: "margin:0 0 6px",
                  text: "Deferred (not mandatory for this task):",
                }),
                h(
                  "div",
                  { class: "chips" },
                  b.deferredIds.map((id) => h("span", { class: "chip mono", text: id })),
                ),
              ])
            : null,
        ]),

        h("section", { style: "margin-bottom:24px" }, [
          h("h2", { style: "font-size:15px;margin:0 0 4px", text: "Render order" }),
          h("p", {
            class: "page__lede",
            text: "Context is rendered in a fixed order so the same records always read the same way.",
          }),
          h(
            "ol",
            { style: "margin:0;padding-left:20px;color:var(--text-secondary)" },
            b.renderedOrder.map((s) => h("li", { text: s })),
          ),
        ]),

        h("section", { style: "margin-bottom:24px" }, [
          h("h2", { style: "font-size:15px;margin:0 0 12px", text: "Preconditions" }),
          h(
            "div",
            { class: "card__rows" },
            PRECONDITIONS.map((p) =>
              h("div", { class: "row" }, [
                h("span", { class: "row__k", text: p }),
                pill("unknown", "Not reported"),
              ]),
            ),
          ),
          h("p", {
            class: "card__sub",
            style: "margin:8px 0 0",
            text: "Per-precondition results are not carried on the current bundle shape. Only the overall canStart decision and its blocking reasons are returned.",
          }),
        ]),

        b.findings.length
          ? h("section", {}, [
              h("h2", { style: "font-size:15px;margin:0 0 12px", text: "Live findings" }),
              ...b.findings.map((f) =>
                notice({
                  reason: `${f.severity}: ${f.summary}`,
                  detail: `${f.category} · ${f.affectedIds.join(", ")}`,
                }),
              ),
            ])
          : null,
      ]);
    },
    { unavailableTitle: "Approved context is not available" },
  );

  return {
    title: "Approved context",
    lede: "What this session is allowed to start from, and why.",
    action: h("a", { class: "btn", href: `${globalThis.location.search}#/agents/create` }, [
      icon("arrowLeft"),
      h("span", { text: "Sessions" }),
    ]),
    body,
  };
}
