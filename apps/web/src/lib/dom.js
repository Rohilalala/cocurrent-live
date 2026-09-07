/** Minimal DOM helpers. No framework: the interface needs no dependency. */

/**
 * @param {string} tag
 * @param {Record<string, unknown>} [props]
 * @param {(Node|string|null|undefined|false)[]} [kids]
 * @returns {HTMLElement}
 */
export function h(tag, props, kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === "class") el.className = String(v);
    else if (k === "style") el.style.cssText = String(v);
    else if (k === "text") el.textContent = String(v);
    else if (k === "html") throw new Error("h(): raw html is not allowed");
    else if (k.startsWith("on") && typeof v === "function") {
      el.addEventListener(k.slice(2).toLowerCase(), /** @type {EventListener} */ (v));
    } else if (k === "dataset") {
      for (const [dk, dv] of Object.entries(/** @type {Record<string,string>} */ (v)))
        el.dataset[dk] = dv;
    } else el.setAttribute(k, String(v));
  }
  for (const kid of kids ?? []) {
    if (kid === null || kid === undefined || kid === false) continue;
    el.append(typeof kid === "string" ? document.createTextNode(kid) : kid);
  }
  return el;
}

/**
 * A form control this code drives: it reads `value`/`files` and sets
 * `disabled`. `h()` returns a plain HTMLElement, which is right for structure
 * but wrong for the handful of nodes whose form properties we touch, so this
 * names that narrow case once instead of casting at every call site.
 * @typedef {HTMLElement & {value:string, disabled:boolean, checked:boolean,
 *   files:FileList|null, reset:() => void}} FormEl
 */

/** `h()` for a form control. Same behaviour, narrower type. @returns {FormEl} */
export function hf(tag, props, kids) {
  return /** @type {any} */ (h(tag, props, kids));
}

/** `h()` for a <form>. @returns {HTMLFormElement} */
export function hform(props, kids) {
  return /** @type {any} */ (h("form", props, kids));
}

/** The form control an event fired on. @param {Event} ev @returns {FormEl} */
export function ctl(ev) {
  return /** @type {any} */ (ev.currentTarget);
}

/** @param {HTMLElement} el @param {(Node|string|null|undefined|false)[]} kids */
export function fill(el, kids) {
  el.replaceChildren();
  for (const kid of kids) {
    if (kid === null || kid === undefined || kid === false) continue;
    el.append(typeof kid === "string" ? document.createTextNode(kid) : kid);
  }
  return el;
}

/** Inline SVG icons, drawn from paths so no icon dependency is needed. */
const ICON_PATHS = /** @type {const} */ ({
  search: "M11 11 15 15M7 12.5A5.5 5.5 0 1 0 7 1.5a5.5 5.5 0 0 0 0 11Z",
  bell: "M8 2a4 4 0 0 0-4 4v3l-1 2h10l-1-2V6a4 4 0 0 0-4-4ZM6.5 13a1.5 1.5 0 0 0 3 0",
  gear: "M8 10a2 2 0 1 0 0-4 2 2 0 0 0 0 4ZM8 1.5v1.6M8 12.9v1.6M14.5 8h-1.6M3.1 8H1.5M12.6 3.4l-1.1 1.1M4.5 11.5l-1.1 1.1M12.6 12.6l-1.1-1.1M4.5 4.5 3.4 3.4",
  plus: "M8 3.5v9M3.5 8h9",
  chevron: "m4.5 6.5 3.5 3.5 3.5-3.5",
  panel: "M2.5 3.5h11v9h-11zM6.5 3.5v9",
  terminal: "m3.5 5.5 2.5 2.5-2.5 2.5M8.5 11h4",
  user: "M8 8.5a2.75 2.75 0 1 0 0-5.5 2.75 2.75 0 0 0 0 5.5ZM3 13.5c.6-2.2 2.5-3.4 5-3.4s4.4 1.2 5 3.4",
  board: "M2.5 3.5h4v9h-4zM9.5 3.5h4v5h-4z",
  book: "M3.5 3h6a2 2 0 0 1 2 2v8H5.5a2 2 0 0 1-2-2z",
  hash: "M6 2.5 4.5 13.5M11 2.5 9.5 13.5M2.5 6h11M2.5 10h11",
  folder: "M2.5 4.5h4l1.2 1.5h5.8v6h-11z",
  clock: "M8 4v4l2.5 1.5M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12Z",
  refresh: "M13 8a5 5 0 1 1-1.6-3.7M13 2.5V6h-3.5",
  close: "m4 4 8 8M12 4l-8 8",
  external: "M6.5 3.5h-3v9h9v-3M9.5 2.5h4v4M13 3l-5.5 5.5",
  arrowLeft: "m7 3.5-4.5 4.5 4.5 4.5M2.5 8h11",
  arrowRight: "m9 3.5 4.5 4.5-4.5 4.5M13.5 8h-11",
  check: "m3.5 8.5 3 3 6-6",
  alert: "M8 5v4M8 11.4v.1M8 2 1.5 14h13z",
  link: "M6.5 9.5 9.5 6.5M6 4.5 7.5 3a2.5 2.5 0 1 1 3.5 3.5L9.5 8M6.5 8 5 9.5A2.5 2.5 0 1 0 8.5 13L10 11.5",
  branch:
    "M5 3.5v9M11 3.5v2a3 3 0 0 1-3 3H5M5 3.5a1.2 1.2 0 1 0 0-.1zM11 3.5a1.2 1.2 0 1 0 0-.1zM5 12.5a1.2 1.2 0 1 0 0-.1z",
});

/** @param {keyof typeof ICON_PATHS} name @param {number} [size] */
export function icon(name, size = 16) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.4");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  svg.style.flex = "0 0 auto";
  const p = document.createElementNS("http://www.w3.org/2000/svg", "path");
  p.setAttribute("d", ICON_PATHS[name]);
  svg.append(p);
  return svg;
}

/** Initials for an avatar. Never derives meaning; presentation only. */
export function initials(name) {
  return String(name)
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]?.toUpperCase() ?? "")
    .join("");
}
