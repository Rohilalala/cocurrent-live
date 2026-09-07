/**
 * Knowledge.
 *
 * Built from the earlier reference renders (Home, with search, For me / Team,
 * a brief and cited evidence). Two rules shape it:
 *
 *  - The brief is a DETERMINISTIC digest of approved records and current
 *    findings, in the render order docs/CONTEXT-ENGINE.md fixes. It is not a
 *    model summary: no model API, background inference or transcript reading is
 *    introduced anywhere.
 *  - Approving context is not a web action. Only the designated lead approves,
 *    through a native interactive confirmation bound to the proposal digest, so
 *    this surface shows approval state and never offers an approve control.
 *
 * Search submit and source upload are separate affordances with separate
 * destinations; neither is wired to a backend that does not exist.
 */
import { h, icon } from "../lib/dom.js";
import { openDrawer, openMenu } from "../lib/overlay.js";
import * as fx from "../data/fixtures.js";
import { capabilityReason, resolve } from "../data/source.js";
import { defList, notice, unavailablePanel, withResult } from "../components.js";

const TABS = /** @type {const} */ ([
  ["home", "Home", "The current brief and its cited evidence."],
  ["explore", "Explore", "Browse the approved requirement graph by kind and relation."],
  ["library", "Library", "Stored source documents that records cite."],
  ["skills", "Skills", "The command families a native client exposes."],
  ["review", "Review", "Proposals awaiting the designated lead's approval."],
  ["sources", "Sources", "The declared source manifest and its digests."],
]);

function evidenceDrawer(item, restoreTo) {
  openDrawer({
    title: item.title,
    subtitle: `Citation [${item.n}]`,
    restoreTo,
    build: (body) => {
      body.append(
        h("section", { class: "drawer__section" }, [
          h("h3", { text: "Provenance" }),
          defList([
            ["Source id", item.sourceId, true],
            ["Anchor", item.anchor, true],
            ["Digest", item.sha256, true],
            ["Access", item.state === "available" ? "Readable" : "Not retrievable"],
          ]),
        ]),
        item.state === "available"
          ? h("section", { class: "drawer__section" }, [
              h("h3", { text: "Content" }),
              notice({
                reason: "Stored source content cannot be read from a browser yet.",
                detail:
                  "Source bytes are addressed by digest. A read path for them is declared in specs/openapi.json but no route is registered, so nothing serves the content.",
              }),
            ])
          : h("section", { class: "drawer__section" }, [
              h("h3", { text: "Missing evidence" }),
              notice({
                reason: "This citation does not resolve.",
                detail:
                  "The anchor is not present in the declared source manifest. An unresolved citation is a validation failure, not an empty result.",
              }),
            ]),
      );
    },
  });
}

function homeTab() {
  const result = resolve("knowledge", fx.knowledge);
  return withResult(
    result,
    (k) => {
      const wrap = h("div");

      wrap.append(
        h("div", { class: "toolbar" }, [
          h("div", { class: "field" }, [
            h("span", { class: "field__icon" }, [icon("search")]),
            h("input", {
              type: "search",
              placeholder: "Search across approved records…",
              "aria-label": "Search knowledge",
            }),
          ]),
          h(
            "button",
            {
              class: "btn",
              type: "button",
              "aria-label": "Submit search",
              onClick: (e) =>
                openMenu(e.currentTarget, {
                  label: "Search",
                  items: [{ label: "Not available", disabled: true }],
                  note: capabilityReason("search"),
                }),
            },
            [icon("arrowRight")],
          ),
          h(
            "button",
            {
              class: "btn",
              type: "button",
              onClick: (e) =>
                openMenu(e.currentTarget, {
                  label: "Add a source",
                  items: [{ label: "Not available", disabled: true }],
                  note: capabilityReason("knowledge"),
                }),
            },
            [icon("plus"), h("span", { text: "Add source" })],
          ),
        ]),
      );

      const brief = h("section", { style: "margin-bottom:32px" }, [
        h("div", { style: "display:flex;align-items:baseline;gap:12px;margin-bottom:4px" }, [
          h("h2", { style: "font-size:15px;margin:0", text: "Your brief" }),
          h("span", { class: "page__spacer" }),
          h("span", { class: "card__sub", text: "Last composed: never" }),
          h(
            "button",
            {
              class: "btn btn--ghost",
              type: "button",
              onClick: (e) =>
                openMenu(e.currentTarget, {
                  label: "Refresh brief",
                  items: [{ label: "Not available", disabled: true }],
                  note: capabilityReason("liveContext"),
                }),
            },
            [icon("refresh"), h("span", { text: "Refresh" })],
          ),
        ]),
        h("p", {
          class: "page__lede",
          text: "A deterministic digest of approved records and current findings, in the fixed render order. Not a generated summary.",
        }),
      ]);

      for (const item of k.briefItems) {
        brief.append(
          h("p", { style: "margin:0 0 10px" }, [
            h("strong", { text: `${item.label}: ` }),
            h("span", { text: item.text }),
            ...item.citations.map((n) =>
              h(
                "button",
                {
                  class: "chip",
                  type: "button",
                  style: "margin-left:6px",
                  "aria-label": `Open cited evidence ${n}`,
                  onClick: (e) => {
                    const found = k.evidence.find((x) => x.n === n);
                    if (found) evidenceDrawer(found, e.currentTarget);
                  },
                },
                [h("span", { text: `[${n}]` })],
              ),
            ),
          ]),
        );
      }
      wrap.append(brief);

      const list = h("div", { class: "card__rows" });
      for (const e of k.evidence) {
        list.append(
          h("div", { class: "row" }, [
            h("span", { class: "row__k" }, [
              h(
                "button",
                {
                  class: "btn btn--ghost",
                  type: "button",
                  style: "height:auto;padding:2px 4px",
                  onClick: (ev) => evidenceDrawer(e, ev.currentTarget),
                },
                [h("span", { text: `[${e.n}] ${e.title}` })],
              ),
            ]),
            h("span", {
              class: "row__v row__v--mono",
              text: e.state === "available" ? e.sourceId : "unresolved",
            }),
          ]),
        );
      }
      wrap.append(
        h("section", {}, [
          h("h2", {
            style:
              "font-size:12px;text-transform:uppercase;letter-spacing:.06em;color:var(--text-tertiary)",
            text: "Cited evidence",
          }),
          list,
        ]),
        h("div", { style: "margin-top:24px" }, [
          notice({
            reason: "Approving context is not a web action.",
            detail:
              "Only the designated lead approves a specification revision, through a native interactive confirmation bound to the exact proposal digest. This surface shows approval state and never offers an approve control.",
          }),
        ]),
      );
      return wrap;
    },
    { unavailableTitle: "Knowledge is not available" },
  );
}

/** @param {string|null} tab */
export function renderKnowledge(tab) {
  const active = TABS.find(([id]) => id === tab) ?? TABS[0];
  const body =
    active[0] === "home"
      ? homeTab()
      : unavailablePanel({
          title: `${active[1]} is not available`,
          body: active[2],
          detail: capabilityReason("knowledge"),
        });
  return {
    title: "Knowledge",
    lede: "Approved records, their provenance and the evidence that cites them.",
    body,
  };
}

export const KNOWLEDGE_TABS = TABS;
