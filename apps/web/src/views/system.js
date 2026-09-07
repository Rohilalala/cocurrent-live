/** Settings. */
import { h } from "../lib/dom.js";
import { capabilities, TRANSPORT } from "../data/source.js";
import { defList, notice, pill, unavailablePanel } from "../components.js";

export function renderSettings() {
  const caps = capabilities();
  const sceneryOn = document.body.dataset.scenery === "placeholder";

  return {
    title: "Settings",
    lede: "Local view preferences and this build's integration state.",
    body: h("div", {}, [
      h("section", { style: "margin-bottom:32px" }, [
        h("h2", { style: "font-size:15px;margin:0 0 12px", text: "View" }),
        h("label", { style: "display:flex;align-items:center;gap:10px;cursor:pointer" }, [
          h("input", {
            type: "checkbox",
            ...(sceneryOn ? { checked: "checked" } : {}),
            onChange: (e) => {
              document.body.dataset.scenery = e.currentTarget.checked ? "placeholder" : "off";
            },
          }),
          h("span", { text: "Show scenic layer placeholder" }),
        ]),
        h("p", {
          class: "card__sub",
          style: "margin:6px 0 0",
          text: "The approved scenic asset is a photograph that has not been supplied. Nothing has been substituted for it; this toggle only shows a labelled placeholder band. The layout is designed to be complete without scenery.",
        }),
      ]),

      h("section", { style: "margin-bottom:32px" }, [
        h("h2", { style: "font-size:15px;margin:0 0 12px", text: "Server connection" }),
        h("div", { style: "display:flex;align-items:center;gap:10px;margin-bottom:12px" }, [
          pill("review", "Transport unresolved"),
        ]),
        notice({ reason: TRANSPORT.summary, detail: TRANSPORT.detail }),
        h("p", { class: "card__sub", style: "margin:12px 0 0" }, [
          h("span", { text: "A concrete minimal integration proposal is prepared for review in " }),
          h("code", { text: TRANSPORT.proposal }),
          h("span", { text: "." }),
        ]),
      ]),

      h("section", { style: "margin-bottom:32px" }, [
        h("h2", { style: "font-size:15px;margin:0 0 12px", text: "Readiness probes" }),
        defList([
          ["Liveness", "Not queried from the browser"],
          ["Readiness", "Not queried from the browser"],
        ]),
        h("p", {
          class: "card__sub",
          style: "margin:8px 0 0",
          text: "The server exposes real liveness and readiness probes, but this build makes no network request at all until a transport is approved.",
        }),
      ]),

      h("section", {}, [
        h("h2", { style: "font-size:15px;margin:0 0 12px", text: "Capabilities" }),
        h(
          "div",
          { class: "card__rows" },
          caps.map((c) =>
            h("div", { class: "row", style: "align-items:flex-start" }, [
              h("span", { class: "row__k mono", style: "flex:0 0 160px", text: c.id }),
              h("span", { style: "flex:1 1 auto;color:var(--text-secondary)", text: c.reason }),
              pill("unknown", "Unavailable"),
            ]),
          ),
        ),
      ]),
    ]),
  };
}

export function renderIdentityUnavailable() {
  return unavailablePanel({
    title: "No signed-in identity",
    body: "Membership, role and device identity are resolved server-side and are not implemented at this checkpoint.",
  });
}
