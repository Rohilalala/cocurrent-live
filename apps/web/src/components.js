/** Shared presentational components and the state vocabulary. */
import { h, icon, initials } from "./lib/dom.js";
import {
  AUTHORITATIVE_STATES,
  NON_AUTHORITATIVE_STATES,
  PRE_EXECUTION_STATES,
} from "./data/source.js";

/** Status never depends on colour alone: every pill carries a text label. */
const CANDIDATE_TONE = {
  queued: "unknown",
  assembling: "unknown",
  conflict: "error",
  checking: "running",
  passed: "ok",
  failed: "error",
  cancelled: "unknown",
  superseded: "stale",
  incomplete: "review",
  setup_required: "review",
};
const CANDIDATE_LABEL = {
  queued: "Queued",
  assembling: "Assembling",
  conflict: "Conflict",
  checking: "Checking",
  passed: "Passed",
  failed: "Failed",
  cancelled: "Cancelled",
  superseded: "Superseded",
  incomplete: "Incomplete",
  setup_required: "Setup required",
};
const BINDING_TONE = {
  ready: "unknown",
  active: "running",
  paused: "unknown",
  context_stale: "review",
  agent_done: "ok",
  unbound: "unknown",
};
const BINDING_LABEL = {
  ready: "Ready",
  active: "Active",
  paused: "Paused",
  context_stale: "Context stale",
  agent_done: "Session done",
  unbound: "Unbound",
};
const WORKFLOW_TONE = { pending: "unknown", running: "running", review: "review", done: "ok" };
const WORKFLOW_LABEL = { pending: "Pending", running: "Running", review: "Review", done: "Done" };

/** @param {string} tone @param {string} label @param {Record<string,unknown>} [extra] */
export function pill(tone, label, extra) {
  return h("span", { class: `pill pill--${tone}`, ...extra }, [
    h("span", { class: "pill__dot" }),
    h("span", { text: label }),
  ]);
}
export function candidatePill(status) {
  return pill(CANDIDATE_TONE[status] ?? "unknown", CANDIDATE_LABEL[status] ?? String(status));
}
export function bindingPill(state) {
  return pill(BINDING_TONE[state] ?? "unknown", BINDING_LABEL[state] ?? String(state));
}
export function workflowPill(state) {
  return pill(WORKFLOW_TONE[state] ?? "unknown", WORKFLOW_LABEL[state] ?? String(state));
}
export const workflowLabel = (s) => WORKFLOW_LABEL[s] ?? String(s);

/** Authority class for a candidate status — the honest answer to "is this verified?". */
export function authorityOf(status) {
  if (AUTHORITATIVE_STATES.includes(status)) return "authoritative";
  if (PRE_EXECUTION_STATES.includes(status)) return "pre-execution";
  if (NON_AUTHORITATIVE_STATES.includes(status)) return "non-authoritative";
  return "coverage-limited";
}

/** @param {{title:string, body:string, detail?:string, actions?:Node[]}} spec */
export function unavailablePanel(spec) {
  return h("div", { class: "emptystate", role: "status" }, [
    h("h3", { text: spec.title }),
    h("p", { text: spec.body }),
    spec.detail
      ? h("p", {
          style: "margin-top:8px;font-size:12px;color:var(--text-tertiary)",
          text: spec.detail,
        })
      : null,
    spec.actions?.length
      ? h(
          "div",
          { style: "margin-top:16px;display:flex;gap:8px;justify-content:center" },
          spec.actions,
        )
      : null,
  ]);
}

export function loadingPanel(label) {
  return h("div", { class: "emptystate", role: "status", "aria-live": "polite" }, [
    h("h3", { text: "Loading" }),
    h("p", { text: label ?? "Reading records." }),
  ]);
}

export function errorPanel(reason, detail) {
  return h("div", { class: "emptystate", role: "alert" }, [
    h("h3", { text: reason }),
    detail ? h("p", { text: detail }) : null,
  ]);
}

/** @param {{reason:string, detail?:string}} r */
export function notice(r) {
  return h("div", { class: "notice" }, [
    icon("alert"),
    h("div", { class: "notice__body" }, [
      h("strong", { text: r.reason }),
      r.detail ? h("span", { text: r.detail }) : null,
    ]),
  ]);
}

/**
 * Render a Result from data/source.js into either content or the correct state
 * panel. Views never branch on availability themselves.
 * @param {import("./data/source.js").Result} result
 * @param {(value:any)=>Node} render
 * @param {{unavailableTitle?:string, empty?:()=>Node}} [opts]
 */
export function withResult(result, render, opts) {
  if (result.kind === "loading") return loadingPanel();
  if (result.kind === "error") return errorPanel(result.reason, result.detail);
  if (result.kind === "unavailable") {
    return unavailablePanel({
      title: opts?.unavailableTitle ?? "Not available",
      body: result.reason,
      detail: result.detail,
    });
  }
  const v = result.value;
  if (Array.isArray(v) && v.length === 0 && opts?.empty) return opts.empty();
  return render(v);
}

export function avatarFor(name, small) {
  return h("span", {
    class: small ? "avatar avatar--sm" : "avatar",
    title: name,
    "aria-hidden": "true",
    text: initials(name),
  });
}

/** @param {string[]} names */
export function avatarStack(names, max = 3) {
  const shown = names.slice(0, max);
  const rest = names.length - shown.length;
  return h("span", { class: "avatarstack", role: "img", "aria-label": names.join(", ") }, [
    ...shown.map((n) => avatarFor(n, true)),
    rest > 0
      ? h("span", { class: "avatar avatar--sm", "aria-hidden": "true", text: `+${rest}` })
      : null,
  ]);
}

export function row(k, v, mono) {
  return h("div", { class: "row" }, [
    h("span", { class: "row__k", text: k }),
    h("span", {
      class: `row__v${mono ? " row__v--mono" : ""}`,
      text: v ?? "—",
      title: v ?? "Not available",
    }),
  ]);
}

export function defList(pairs) {
  const dl = h("dl", { class: "deflist" });
  for (const [k, v, mono] of pairs) {
    dl.append(h("dt", { text: k }));
    dl.append(h("dd", { class: mono ? "mono" : null, text: v ?? "—" }));
  }
  return dl;
}

/** Fixture banner. Any screen showing fixture values must display this. */
export function fixtureBanner() {
  return h("div", { class: "fixturebar", role: "note" }, [
    icon("alert"),
    h("span", {
      text: "Demo fixtures. These values are illustrative, are not records, and are never sent or stored. Remove ?fixtures=on to see real availability.",
    }),
  ]);
}
