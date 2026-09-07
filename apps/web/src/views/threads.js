/**
 * Threads.
 *
 * Deliberately a navigable unavailable surface and nothing more. No message
 * list, no composer, no send affordance: the repository has no message, thread,
 * author, delivery or unread entity, and building one here would be inventing a
 * messaging subsystem rather than an interface for an existing product. A
 * composer that cannot send is worse than no composer, because it implies
 * persistence that does not exist.
 */
import { h } from "../lib/dom.js";
import { capabilityReason } from "../data/source.js";
import { unavailablePanel } from "../components.js";

export function renderThreads() {
  return {
    title: "Threads",
    lede: "Conversation alongside tasks and verification.",
    body: h("div", {}, [
      unavailablePanel({
        title: "Threads are not available",
        body: capabilityReason("threads"),
        detail:
          "No composer is shown because nothing here could send or store a message. Building a messaging subsystem is a product scope decision, not an interface gap.",
      }),
      h("div", { class: "notice", style: "margin-top:24px" }, [
        h("div", { class: "notice__body" }, [
          h("strong", { text: "What this surface would need first" }),
          h("span", {
            text: "A message and thread entity with authorship and ordering, a delivery and read-state model, and a decision on whether conversation belongs in Cocurrent at all — docs/PRD.md lists a dashboard among the pilot's non-goals.",
          }),
        ]),
      ]),
    ]),
  };
}
