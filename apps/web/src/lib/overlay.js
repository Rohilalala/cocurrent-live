/** Menus and drawers: focus trapping, Escape dismissal, focus return. */
import { h, icon } from "./dom.js";

let openOverlay = null;

/** @returns {boolean} true if something was closed */
export function closeOverlay() {
  if (!openOverlay) return false;
  const { nodes, restoreTo, onClose } = openOverlay;
  openOverlay = null;
  for (const n of nodes) n.remove();
  document.removeEventListener("keydown", onKeydown, true);
  document.removeEventListener("mousedown", onPointerDown, true);
  if (restoreTo && document.contains(restoreTo)) restoreTo.focus();
  onClose?.();
  return true;
}

function onKeydown(e) {
  if (!openOverlay) return;
  if (e.key === "Escape") {
    e.stopPropagation();
    e.preventDefault();
    closeOverlay();
    return;
  }
  if (e.key !== "Tab" || !openOverlay.trap) return;
  const focusables = focusableIn(openOverlay.panel);
  if (focusables.length === 0) return;
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  const active = document.activeElement;
  if (e.shiftKey && (active === first || !openOverlay.panel.contains(active))) {
    e.preventDefault();
    last.focus();
  } else if (!e.shiftKey && active === last) {
    e.preventDefault();
    first.focus();
  }
}

function onPointerDown(e) {
  if (!openOverlay) return;
  if (openOverlay.panel.contains(e.target)) return;
  if (openOverlay.anchor && openOverlay.anchor.contains(e.target)) return;
  closeOverlay();
}

/** @param {HTMLElement} root */
export function focusableIn(root) {
  return /** @type {HTMLElement[]} */ (
    Array.from(
      root.querySelectorAll(
        'a[href], button:not([disabled]), input:not([disabled]), select, textarea, [tabindex]:not([tabindex="-1"])',
      ),
    ).filter(
      (el) =>
        el instanceof HTMLElement &&
        el.offsetParent !== null &&
        el.getAttribute("aria-disabled") !== "true",
    )
  );
}

/**
 * Anchored menu.
 * @param {HTMLElement} anchor
 * @param {{label:string, items:{label:string, detail?:string, disabled?:boolean, onSelect?:()=>void}[], note?:string}} spec
 */
export function openMenu(anchor, spec) {
  closeOverlay();
  const panel = h("div", { class: "menu", role: "menu", "aria-label": spec.label }, [
    ...spec.items.map((it) =>
      h(
        "button",
        {
          class: "menu__item",
          type: "button",
          role: "menuitem",
          "aria-disabled": it.disabled ? "true" : null,
          title: it.disabled && it.detail ? it.detail : null,
          onClick: () => {
            if (it.disabled) return;
            closeOverlay();
            it.onSelect?.();
          },
        },
        [h("span", { text: it.label })],
      ),
    ),
    spec.note ? h("div", { class: "menu__sep" }) : null,
    spec.note ? h("p", { class: "menu__note", text: spec.note }) : null,
  ]);
  document.body.append(panel);
  const r = anchor.getBoundingClientRect();
  const top = Math.min(r.bottom + 6, globalThis.innerHeight - panel.offsetHeight - 8);
  const left = Math.min(Math.max(8, r.left), globalThis.innerWidth - panel.offsetWidth - 8);
  panel.style.top = `${Math.max(8, top)}px`;
  panel.style.left = `${left}px`;
  anchor.setAttribute("aria-expanded", "true");
  openOverlay = {
    nodes: [panel],
    panel,
    anchor,
    trap: false,
    restoreTo: anchor,
    onClose: () => anchor.setAttribute("aria-expanded", "false"),
  };
  document.addEventListener("keydown", onKeydown, true);
  document.addEventListener("mousedown", onPointerDown, true);
  focusableIn(panel)[0]?.focus();
  return panel;
}

/**
 * Modal drawer.
 * @param {{title:string, subtitle?:string, build:(body:HTMLElement)=>void, restoreTo?:HTMLElement|null}} spec
 */
export function openDrawer(spec) {
  closeOverlay();
  const restoreTo =
    spec.restoreTo ??
    (document.activeElement instanceof HTMLElement ? document.activeElement : null);
  const scrim = h("div", { class: "scrim" });
  const titleId = "drawer-title";
  const closeBtn = h(
    "button",
    { class: "iconbtn", type: "button", "aria-label": "Close", onClick: () => closeOverlay() },
    [icon("close")],
  );
  const body = h("div", { class: "drawer__body" });
  const panel = h(
    "div",
    { class: "drawer", role: "dialog", "aria-modal": "true", "aria-labelledby": titleId },
    [
      h("div", { class: "drawer__head" }, [
        h("div", { style: "flex:1 1 auto;min-width:0" }, [
          h("h2", { class: "drawer__title", id: titleId, text: spec.title }),
          spec.subtitle
            ? h("p", { class: "card__sub", style: "margin:4px 0 0", text: spec.subtitle })
            : null,
        ]),
        closeBtn,
      ]),
      body,
    ],
  );
  spec.build(body);
  document.body.append(scrim, panel);
  openOverlay = {
    nodes: [scrim, panel],
    panel,
    anchor: null,
    trap: true,
    restoreTo,
    onClose: null,
  };
  document.addEventListener("keydown", onKeydown, true);
  document.addEventListener("mousedown", onPointerDown, true);
  (focusableIn(panel)[0] ?? closeBtn).focus();
  return panel;
}

export function isOverlayOpen() {
  return openOverlay !== null;
}
