/**
 * The application shell: one instance shared by every route.
 *
 * Identity, memberships and the project list come from the server's answer to
 * `GET /pilot/v1/auth/me`. Nothing here is a permission decision — hiding a
 * control that the server would refuse keeps the screen honest, and every
 * refusal the server does make is still rendered where it happens.
 */
import { ctl, h, hf, icon, initials } from "./lib/dom.js";
import { closeOverlay, openMenu } from "./lib/overlay.js";
import { href, ROUTES } from "./lib/router.js";
import { api } from "./lib/api.js";
import {
  clearSession,
  isAdmin,
  membership,
  memberships,
  projectId,
  selectProject,
  user,
} from "./lib/store.js";

const NAV_ICONS = {
  hierarchy: "user",
  knowledge: "book",
  context: "panel",
  proposals: "board",
  share: "folder",
  devices: "terminal",
  activity: "clock",
  setup: "gear",
};

const isMac = () =>
  /Mac|iPhone|iPad/.test(globalThis.navigator?.platform ?? globalThis.navigator?.userAgent ?? "");
export const modKeyLabel = () => (isMac() ? "⌘" : "Ctrl ");

function projectSelector() {
  const all = memberships();
  if (all.length === 0) {
    return h("span", { class: "projectpick projectpick--empty", text: "No project membership" });
  }
  const current = projectId();
  return h("label", { class: "projectpick" }, [
    h("span", { class: "sr-only", text: "Selected project" }),
    hf(
      "select",
      {
        class: "projectpick__select",
        onChange: (ev) => selectProject(ctl(ev).value),
      },
      all.map((m) =>
        h("option", { value: m.projectId, selected: m.projectId === current ? "selected" : null }, [
          `${m.organizationName} / ${m.projectName}`,
        ]),
      ),
    ),
  ]);
}

function topbar() {
  const me = user();
  const own = membership();

  return h("header", { class: "topbar" }, [
    h(
      "button",
      {
        class: "iconbtn navtoggle",
        type: "button",
        "aria-label": "Toggle navigation",
        "aria-expanded": document.body.dataset.nav === "open" ? "true" : "false",
        onClick: (e) => {
          const open = document.body.dataset.nav === "open";
          document.body.dataset.nav = open ? "closed" : "open";
          ctl(e).setAttribute("aria-expanded", String(!open));
        },
      },
      [icon("panel")],
    ),

    h("span", { class: "brand" }, [
      h("span", { class: "brand__mark", "aria-hidden": "true", text: "Co" }),
      h("span", { text: "Cocurrent" }),
    ]),

    projectSelector(),

    h("span", { class: "topbar__spacer" }),

    h("div", { class: "topbar__actions" }, [
      own
        ? h(
            "span",
            { class: "chip", title: "Your authority and task role in the selected project" },
            [
              `${own.authority === "pm" ? "PM" : "Member"}${own.taskRole ? ` · ${own.taskRole}` : ""}`,
            ],
          )
        : null,
      isAdmin() ? h("span", { class: "chip chip--admin", text: "Product Admin" }) : null,
      h(
        "button",
        {
          class: "userbtn",
          type: "button",
          "aria-haspopup": "menu",
          "aria-expanded": "false",
          onClick: (e) =>
            openMenu(ctl(e), {
              label: "Account",
              items: [
                {
                  label: "Sign out",
                  onSelect: async () => {
                    // Server-side invalidation first. Only then does the
                    // dashboard forget the session.
                    try {
                      await api.logout();
                    } finally {
                      clearSession();
                    }
                  },
                },
              ],
              note: me ? `Signed in as @${me.username}` : "",
            }),
        },
        [
          h("span", {
            class: "avatar",
            "aria-hidden": "true",
            text: initials(me?.displayName ?? "?"),
          }),
          h("span", { text: me?.displayName ?? "Unknown" }),
        ],
      ),
    ]),
  ]);
}

function sidebar(state) {
  const nav = h("nav", { class: "nav", "aria-label": "Sections" });
  for (const route of ROUTES) {
    if (route.id === "setup" && !isAdmin()) continue;
    nav.append(
      h(
        "a",
        {
          class: "nav__item",
          href: href(route.id, route.defaultTab ?? ""),
          "aria-current": state.route === route.id ? "page" : null,
        },
        [
          icon(/** @type {any} */ (NAV_ICONS[route.id] ?? "panel")),
          h("span", { class: "nav__label", text: route.label }),
        ],
      ),
    );
  }

  const own = membership();

  return h("aside", { class: "sidebar", "aria-label": "Workspace" }, [
    h("div", { class: "orgbtn orgbtn--static" }, [
      h("span", { class: "orgbtn__mark", "aria-hidden": "true", text: "Co" }),
      h("span", { class: "orgbtn__label", text: own?.organizationName ?? "No organization" }),
    ]),
    nav,
    h("div", { class: "sectionlabel" }, [h("span", { text: "Selected project" })]),
    h("div", { class: "sidebar__facts" }, [
      h("p", { text: own?.projectName ?? "None" }),
      h("p", {
        class: "sidebar__meta",
        text: own ? `You are ${own.authority}${own.taskRole ? ` · ${own.taskRole}` : ""}` : "",
      }),
    ]),
  ]);
}

/** @param {{route:string,tab:string|null,param:string|null}} state @param {any} view */
export function renderShell(root, state, view) {
  const main = h("main", { class: "main", id: "main", tabindex: "-1" });

  const page = h("div", { class: view.wide ? "page page--wide" : "page" }, [
    h("div", { class: "page__head" }, [
      h("div", { style: "flex:1 1 auto;min-width:0" }, [
        h("h1", { class: "page__title", text: view.title }),
      ]),
      view.action ?? null,
    ]),
    view.lede ? h("p", { class: "page__lede", text: view.lede }) : null,
    view.tabs ?? null,
    view.body,
  ]);
  main.append(page);

  root.replaceChildren(
    h("a", { class: "skip-link", href: "#main", text: "Skip to content" }),
    h("div", { class: "app" }, [topbar(), h("div", { class: "body" }, [sidebar(state), main])]),
  );
  return main;
}

/** Global keyboard shortcuts. */
export function installShortcuts() {
  document.addEventListener("keydown", (e) => {
    const target = e.target;
    const typing =
      target instanceof HTMLElement &&
      (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable);
    if (e.key === "Escape" && !typing) {
      if (closeOverlay()) return;
      if (document.body.dataset.nav === "open") document.body.dataset.nav = "closed";
    }
  });
}
