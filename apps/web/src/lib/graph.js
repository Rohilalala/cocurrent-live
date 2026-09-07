/**
 * A small SVG graph surface: deterministic layout, pan, zoom, fit and select.
 *
 * ponytail: no layout library and no graph database. Positions are computed by
 * a layered sweep over data the server already ordered, so the same input
 * always draws the same picture and a screenshot is reproducible.
 *
 * This module draws only what it is given. It never invents a node, an edge or
 * a relationship, and it never hides one it was handed.
 */

const NS = "http://www.w3.org/2000/svg";

/** @typedef {{id:string,label:string,sublabel?:string,badge?:string,kind?:string,level:number}} GraphNode */
/** @typedef {{id:string,source:string,target:string,label?:string}} GraphEdge */
/** @typedef {{x:number,y:number,w:number,h:number}} Box */

const NODE_W = 188;
const NODE_H = 56;
const GAP_X = 44;
const GAP_Y = 84;

/** @param {string} label @param {string} title @param {() => void} onClick */
function controlButton(label, title, onClick) {
  const el = document.createElement("button");
  el.type = "button";
  el.className = "graph__ctl";
  el.textContent = label;
  el.title = title;
  el.setAttribute("aria-label", title);
  el.addEventListener("click", onClick);
  return el;
}

/** @param {string} tag @param {Record<string,string|number>} attrs */
function svg(tag, attrs) {
  const el = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  return el;
}

/**
 * Lay nodes out in horizontal bands by `level`, centred, in the order given.
 * @param {readonly GraphNode[]} nodes
 * @returns {Map<string, Box>}
 */
export function layout(nodes) {
  /** @type {Map<number, GraphNode[]>} */
  const bands = new Map();
  for (const n of nodes) {
    const band = bands.get(n.level);
    if (band) band.push(n);
    else bands.set(n.level, [n]);
  }
  const levels = [...bands.keys()].toSorted((a, b) => a - b);
  const widest = Math.max(1, ...levels.map((l) => (bands.get(l) ?? []).length));
  const totalW = widest * NODE_W + (widest - 1) * GAP_X;

  /** @type {Map<string, Box>} */
  const boxes = new Map();
  levels.forEach((level, rowIndex) => {
    const row = bands.get(level) ?? [];
    const rowW = row.length * NODE_W + (row.length - 1) * GAP_X;
    const startX = (totalW - rowW) / 2;
    row.forEach((n, i) => {
      boxes.set(n.id, {
        x: startX + i * (NODE_W + GAP_X),
        y: rowIndex * (NODE_H + GAP_Y),
        w: NODE_W,
        h: NODE_H,
      });
    });
  });
  return boxes;
}

/** @param {Map<string, Box>} boxes */
function extent(boxes) {
  if (boxes.size === 0) return { x: 0, y: 0, w: 320, h: 200 };
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const b of boxes.values()) {
    minX = Math.min(minX, b.x);
    minY = Math.min(minY, b.y);
    maxX = Math.max(maxX, b.x + b.w);
    maxY = Math.max(maxY, b.y + b.h);
  }
  const pad = 32;
  return { x: minX - pad, y: minY - pad, w: maxX - minX + pad * 2, h: maxY - minY + pad * 2 };
}

/** Truncate for display only; the detail panel always shows the full value. */
function clip(text, max) {
  const s = String(text ?? "");
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/**
 * @param {{nodes:readonly GraphNode[], edges:readonly GraphEdge[],
 *          selectedId?:string|null, onSelect?:(id:string)=>void,
 *          label:string}} spec
 */
export function graphSurface(spec) {
  const boxes = layout(spec.nodes);
  const view = extent(boxes);

  const root = document.createElement("div");
  root.className = "graph";

  const canvas = svg("svg", {
    class: "graph__svg",
    viewBox: `${view.x} ${view.y} ${view.w} ${view.h}`,
    role: "group",
    "aria-label": spec.label,
  });

  const defs = svg("defs", {});
  const marker = svg("marker", {
    id: "graph-arrow",
    viewBox: "0 0 8 8",
    refX: 7,
    refY: 4,
    markerWidth: 7,
    markerHeight: 7,
    orient: "auto-start-reverse",
  });
  marker.append(svg("path", { d: "M0 1 L7 4 L0 7 z", class: "graph__arrow" }));
  defs.append(marker);
  canvas.append(defs);

  const edgeLayer = svg("g", { class: "graph__edges" });
  const nodeLayer = svg("g", { class: "graph__nodes" });
  canvas.append(edgeLayer, nodeLayer);

  for (const e of spec.edges) {
    const a = boxes.get(e.source);
    const b = boxes.get(e.target);
    if (!a || !b) continue; // never draw a half-known relationship
    const x1 = a.x + a.w / 2;
    const y1 = a.y + a.h;
    const x2 = b.x + b.w / 2;
    const y2 = b.y;
    const mid = (y1 + y2) / 2;
    const path = svg("path", {
      class: "graph__edge",
      d: `M${x1} ${y1} C ${x1} ${mid}, ${x2} ${mid}, ${x2} ${y2}`,
      "marker-end": "url(#graph-arrow)",
    });
    edgeLayer.append(path);
    if (e.label) {
      const t = svg("text", {
        class: "graph__edgelabel",
        x: (x1 + x2) / 2,
        y: mid - 2,
        "text-anchor": "middle",
      });
      t.textContent = clip(e.label, 22);
      edgeLayer.append(t);
    }
  }

  for (const n of spec.nodes) {
    const b = boxes.get(n.id);
    if (!b) continue;
    const g = svg("g", {
      class: "graph__node",
      tabindex: "0",
      role: "button",
      transform: `translate(${b.x} ${b.y})`,
      "aria-label": `${n.label}${n.sublabel ? `, ${n.sublabel}` : ""}`,
    });
    if (n.kind) g.dataset.kind = n.kind;
    if (spec.selectedId === n.id) g.dataset.selected = "true";
    g.append(svg("rect", { class: "graph__box", width: b.w, height: b.h, rx: 8 }));

    const title = svg("text", { class: "graph__title", x: 12, y: 22 });
    title.textContent = clip(n.label, 24);
    g.append(title);

    if (n.sublabel) {
      const sub = svg("text", { class: "graph__sub", x: 12, y: 40 });
      sub.textContent = clip(n.sublabel, 28);
      g.append(sub);
    }
    if (n.badge) {
      const badge = svg("text", {
        class: "graph__badge",
        x: b.w - 12,
        y: 22,
        "text-anchor": "end",
      });
      badge.textContent = clip(n.badge, 12);
      g.append(badge);
    }

    const select = () => spec.onSelect?.(n.id);
    g.addEventListener("click", select);
    g.addEventListener("keydown", (ev) => {
      const key = /** @type {KeyboardEvent} */ (ev).key;
      if (key === "Enter" || key === " ") {
        ev.preventDefault();
        select();
      }
    });
    nodeLayer.append(g);
  }

  /* pan / zoom ---------------------------------------------------------- */
  let box = { ...view };
  const apply = () => canvas.setAttribute("viewBox", `${box.x} ${box.y} ${box.w} ${box.h}`);
  const fit = () => {
    box = { ...view };
    apply();
  };
  /** @param {number} factor */
  const zoom = (factor, cx = box.x + box.w / 2, cy = box.y + box.h / 2) => {
    const w = Math.min(view.w * 6, Math.max(view.w / 8, box.w * factor));
    const h = w * (view.h / view.w);
    box = { x: cx - (cx - box.x) * (w / box.w), y: cy - (cy - box.y) * (h / box.h), w, h };
    apply();
  };

  canvas.addEventListener("wheel", (ev) => {
    ev.preventDefault();
    zoom(ev.deltaY > 0 ? 1.12 : 0.89);
  });

  /** @type {{x:number,y:number}|null} */
  let dragFrom = null;
  canvas.addEventListener("pointerdown", (ev) => {
    if (/** @type {Element} */ (ev.target).closest(".graph__node")) return;
    dragFrom = { x: ev.clientX, y: ev.clientY };
    canvas.setPointerCapture(ev.pointerId);
    root.dataset.panning = "true";
  });
  canvas.addEventListener("pointermove", (ev) => {
    if (!dragFrom) return;
    const rect = canvas.getBoundingClientRect();
    const scale = box.w / Math.max(1, rect.width);
    box = {
      ...box,
      x: box.x - (ev.clientX - dragFrom.x) * scale,
      y: box.y - (ev.clientY - dragFrom.y) * scale,
    };
    dragFrom = { x: ev.clientX, y: ev.clientY };
    apply();
  });
  const endPan = () => {
    dragFrom = null;
    delete root.dataset.panning;
  };
  canvas.addEventListener("pointerup", endPan);
  canvas.addEventListener("pointercancel", endPan);

  const controls = document.createElement("div");
  controls.className = "graph__controls";
  controls.append(
    controlButton("−", "Zoom out", () => zoom(1.25)),
    controlButton("+", "Zoom in", () => zoom(0.8)),
    controlButton("Fit", "Fit to view", fit),
  );

  root.append(canvas, controls);
  return root;
}
