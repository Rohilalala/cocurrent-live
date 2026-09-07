/** Entry point: session -> route -> view -> shell. */
import { h } from "./lib/dom.js";
import { closeOverlay } from "./lib/overlay.js";
import { href, HOME_ROUTE, parse, ROUTES, start } from "./lib/router.js";
import { installShortcuts, renderShell } from "./shell.js";
import { refreshSession, status, subscribe } from "./lib/store.js";
import { errorBlock, runCleanups } from "./pilot/ui.js";
import { renderLogin } from "./pilot/login.js";
import { rememberReturnPath } from "./pilot/return-path.js";
import { renderHierarchy } from "./pilot/hierarchy.js";
import { KNOWLEDGE_GRAPH_TABS, renderKnowledgeGraph } from "./pilot/knowledge.js";
import { renderInspector } from "./pilot/inspector.js";
import { renderShare, SHARE_TABS } from "./pilot/share.js";
import { DEVICE_TABS, renderDevices } from "./pilot/devices.js";
import { ACTIVITY_TABS, renderActivity } from "./pilot/activity.js";
import { renderProposals } from "./pilot/proposals.js";
import { renderSetup } from "./pilot/setup.js";

/** @param {string} route @param {string|null} active @param {[string,string][]} tabs */
function tabStrip(route, active, tabs) {
  return h(
    "div",
    { class: "tabs", role: "tablist", "aria-label": "Sections" },
    tabs.map(([id, label]) =>
      h(
        "a",
        {
          class: "tabs__tab",
          role: "tab",
          href: href(route, id),
          "aria-selected": active === id ? "true" : "false",
        },
        [h("span", { text: label })],
      ),
    ),
  );
}

/** @param {{route:string,tab:string|null,param:string|null,params:string[]}} state */
function viewFor(state) {
  switch (state.route) {
    case "knowledge": {
      const v = renderKnowledgeGraph(state.tab);
      v.tabs = tabStrip("knowledge", state.tab, KNOWLEDGE_GRAPH_TABS);
      return v;
    }
    case "context":
      return renderInspector(state.params);
    case "proposals":
      return renderProposals(state.params);
    case "share": {
      const v = renderShare(state.tab);
      v.tabs = tabStrip("share", state.tab, SHARE_TABS);
      return v;
    }
    case "devices": {
      const v = renderDevices(state.tab);
      v.tabs = tabStrip("devices", state.tab, DEVICE_TABS);
      return v;
    }
    case "activity": {
      const v = renderActivity(state.tab);
      v.tabs = tabStrip("activity", state.tab, ACTIVITY_TABS);
      return v;
    }
    case "setup":
      return renderSetup();
    default:
      return renderHierarchy();
  }
}

/** @param {HTMLElement} root */
function draw(root) {
  runCleanups();
  closeOverlay();
  const state = parse(globalThis.location.hash);

  if (status() !== "signed-in") {
    // Keep where the user was headed — a pairing link must survive the login.
    rememberReturnPath(globalThis.location.hash);
    root.replaceChildren(renderLogin(() => draw(root)));
    document.title = "Sign in · Cocurrent";
    return;
  }

  if (globalThis.innerWidth <= 820) document.body.dataset.nav = "closed";
  const view = viewFor(state);
  const main = renderShell(root, state, view);
  const label = ROUTES.find((r) => r.id === state.route)?.label ?? "Cocurrent";
  document.title = `${label} · Cocurrent`;
  main.scrollTop = 0;
}

async function boot() {
  const root = document.getElementById("root");
  if (!root) throw new Error("#root is missing");
  installShortcuts();

  root.replaceChildren(
    h("div", { class: "bootstate", role: "status" }, [h("p", { text: "Connecting…" })]),
  );

  try {
    await refreshSession();
  } catch (err) {
    // The service is unreachable or broken. Say so; do not fall back to a
    // pretend signed-in state.
    root.replaceChildren(
      h("div", { class: "bootstate" }, [errorBlock(err, "Cannot reach Cocurrent")]),
    );
    return;
  }

  subscribe(() => draw(root));
  start(() => draw(root));
  if (!globalThis.location.hash) globalThis.location.replace(href(HOME_ROUTE));
}

void boot();
