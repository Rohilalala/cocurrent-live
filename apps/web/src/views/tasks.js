/**
 * Tasks board.
 *
 * The four columns are a TASK WORKFLOW vocabulary. They are not verification
 * candidate statuses, and this view never maps one onto the other: a card shows
 * its workflow position and, separately, the status of its verification
 * candidate if it has one. No approved mapping between the two exists.
 *
 * The supplied render clips its fourth column with no way to reach it. Here the
 * board scrolls horizontally in its own container with a visible affordance,
 * sticky column headers, keyboard column navigation, and column identity and
 * counts that survive every breakpoint.
 */
import { h, icon } from "../lib/dom.js";
import { openDrawer, openMenu } from "../lib/overlay.js";
import * as fx from "../data/fixtures.js";
import { capabilityReason, resolve, TASK_WORKFLOW_STATE } from "../data/source.js";
import {
  candidatePill,
  defList,
  withResult,
  workflowLabel,
  workflowPill,
  avatarFor,
} from "../components.js";

const SOURCE_LABEL = { board: "Board", thread: "Thread", pr: "PR", knowledge: "Knowledge" };

function taskCard(task, runsById, onOpen) {
  const run = task.candidateId ? runsById.get(task.candidateId) : null;
  const el = h(
    "button",
    {
      class: `taskcard${task.workflow === "done" ? " taskcard--done" : ""}`,
      type: "button",
      "aria-label": `${task.title}. Workflow ${workflowLabel(task.workflow)}. ${run ? `Verification ${run.status}.` : "No verification candidate."}`,
      onClick: (e) => onOpen(task, run, e.currentTarget),
    },
    [
      h("span", { class: "taskcard__title", text: task.title }),
      h("span", { class: "chips" }, [
        h("span", { class: "chip", text: task.priority }),
        h("span", { class: "chip", text: SOURCE_LABEL[task.source] ?? task.source }),
      ]),
      run
        ? h("span", { style: "display:flex" }, [candidatePill(run.status)])
        : h("span", { class: "card__sub", text: "No verification candidate" }),
      h("span", { class: "taskcard__meta" }, [
        h("span", { class: "mono", text: task.project }),
        avatarFor(task.owner, true),
      ]),
    ],
  );
  el.dataset.search = `${task.title} ${task.priority} ${task.project} ${task.owner}`.toLowerCase();
  el.dataset.workflow = task.workflow;
  return el;
}

function openTaskDrawer(task, run, restoreTo) {
  openDrawer({
    title: task.title,
    subtitle: `${task.id} · ${task.project}`,
    restoreTo,
    build(body) {
      body.append(
        h("section", { class: "drawer__section" }, [
          h("h3", { text: "Workflow" }),
          h("div", { style: "display:flex;gap:8px;align-items:center;margin-bottom:12px" }, [
            workflowPill(task.workflow),
          ]),
          defList([
            ["Task id", task.id, true],
            ["Priority", task.priority],
            ["Source", SOURCE_LABEL[task.source] ?? task.source],
            ["Project", task.project],
            ["Owner", task.owner],
            ["Last snapshot", task.lastSnapshotLabel],
          ]),
          h("p", {
            class: "card__sub",
            style: "margin:8px 0 0",
            text: "Task priority (P1–P3) is a task-level field. It is a different domain from requirement priority (must/should/could) on graph nodes, and neither is derived from the other.",
          }),
        ]),
        h("section", { class: "drawer__section" }, [
          h("h3", { text: "Verification" }),
          run
            ? h("div", {}, [
                h("div", { style: "display:flex;gap:8px;margin-bottom:12px" }, [
                  candidatePill(run.status),
                ]),
                defList([
                  ["Candidate digest", run.candidateDigest, true],
                  ["Attempt", `${run.attemptId} (#${run.attemptOrdinal})`, true],
                  ["Current evidence", run.current ? "Yes" : "No — superseded"],
                  ["Excluded sessions", (run.excludedSessions ?? []).join(", ") || "none", true],
                ]),
                h("p", {
                  class: "card__sub",
                  style: "margin:8px 0 0",
                  text: "Workflow position and verification status are separate facts. A task in Done does not assert a current pass.",
                }),
              ])
            : h("p", {
                class: "card__sub",
                style: "margin:0",
                text: "This task has no verification candidate.",
              }),
        ]),
        h("section", { class: "drawer__section" }, [
          h("h3", { text: "Change status" }),
          h(
            "button",
            {
              class: "btn",
              type: "button",
              onClick: (e) =>
                openMenu(e.currentTarget, {
                  label: "Move task",
                  items: TASK_WORKFLOW_STATE.map((s) => ({
                    label: `Move to ${workflowLabel(s)}`,
                    disabled: true,
                    detail: capabilityReason("taskMutation"),
                  })),
                  note: capabilityReason("taskMutation"),
                }),
            },
            [h("span", { text: "Move task…" }), icon("chevron")],
          ),
          h("p", {
            class: "card__sub",
            style: "margin:8px 0 0",
            text: "Transitions are presented as a menu rather than drag-and-drop so every move is keyboard-operable and explicit.",
          }),
        ]),
      );
    },
  });
}

export function renderTasks() {
  const tasksResult = resolve("tasks", fx.tasks);
  const runsResult = resolve("liveStatus", fx.runs);
  const runsById = new Map(
    runsResult.kind === "ok" ? runsResult.value.map((r) => [r.candidateDigest, r]) : [],
  );

  const scroller = h("div", {
    class: "board__scroller",
    tabindex: "0",
    role: "region",
    "aria-label": "Task board, scrolls horizontally",
  });
  const board = h("div", { class: "board" });
  const status = h("p", { class: "board__hint", role: "status", "aria-live": "polite" });

  /** One column pitch: column width plus the gap between columns. */
  const COLUMN_STEP = 280;
  const scrollBoard = (dir) => scroller.scrollBy({ left: dir * COLUMN_STEP, behavior: "smooth" });
  const leftBtn = h(
    "button",
    {
      class: "iconbtn",
      type: "button",
      "aria-label": "Scroll columns left",
      onClick: () => scrollBoard(-1),
    },
    [icon("arrowLeft")],
  );
  const rightBtn = h(
    "button",
    {
      class: "iconbtn",
      type: "button",
      "aria-label": "Scroll columns right",
      onClick: () => scrollBoard(1),
    },
    [icon("arrowRight")],
  );

  const body = h("div", {}, [
    h("div", { style: "padding:0 var(--space-11)" }, [
      h("div", { class: "toolbar" }, [
        h("div", { class: "field" }, [
          h("span", { class: "field__icon" }, [icon("search")]),
          h("input", {
            type: "search",
            id: "task-filter",
            placeholder: "Search tasks…",
            "aria-label": "Search tasks",
            onInput: (e) => applyFilter(e.currentTarget.value),
          }),
        ]),
        h(
          "button",
          {
            class: "btn",
            type: "button",
            onClick: () => {
              const input = /** @type {HTMLInputElement|null} */ (
                document.getElementById("task-filter")
              );
              if (input) {
                input.value = "";
                applyFilter("");
                input.focus();
              }
            },
          },
          [h("span", { text: "Clear" })],
        ),
      ]),
    ]),
  ]);

  const content = withResult(
    tasksResult,
    (tasks) => {
      const wrap = h("div");
      for (const state of TASK_WORKFLOW_STATE) {
        const items = tasks.filter((t) => t.workflow === state);
        const list = h("div", { class: "boardcol__list", role: "list" });
        for (const t of items) {
          list.append(h("div", { role: "listitem" }, [taskCard(t, runsById, openTaskDrawer)]));
        }
        if (items.length === 0) {
          list.append(h("p", { class: "card__sub", style: "padding:8px 2px", text: "No tasks." }));
        }
        const headingId = `col-${state}`;
        board.append(
          h(
            "section",
            { class: "boardcol", "aria-labelledby": headingId, dataset: { column: state } },
            [
              h("div", { class: "boardcol__head" }, [
                h("span", {
                  class: "pill__dot",
                  style: `background:var(--status-${state === "pending" ? "unknown" : state === "running" ? "running" : state === "review" ? "review" : "ok"}-dot)`,
                }),
                h("h2", {
                  class: "boardcol__name",
                  id: headingId,
                  style: "font-size:13px;margin:0",
                  text: workflowLabel(state),
                }),
                h("span", {
                  class: "boardcol__count",
                  dataset: { count: state },
                  text: String(items.length),
                }),
              ]),
              list,
            ],
          ),
        );
      }
      board.append(h("div", { class: "scrollfade", "aria-hidden": "true" }));
      scroller.append(board);

      wrap.append(h("div", { class: "board__nav" }, [leftBtn, rightBtn, status]), scroller);
      // The scroller is not in the document yet, so its scrollWidth is not
      // meaningful until after mount.
      requestAnimationFrame(updateHint);
      scroller.addEventListener("scroll", updateHint, { passive: true });
      globalThis.addEventListener("resize", updateHint, { passive: true });
      return wrap;
    },
    { unavailableTitle: "No tasks to show" },
  );

  body.append(content);

  function updateHint() {
    if (!scroller.isConnected) return;
    const total = scroller.scrollWidth - scroller.clientWidth;
    const right = total - scroller.scrollLeft;
    const scrollable = total > 4;
    status.textContent = !scrollable
      ? "All columns visible."
      : right > 4
        ? "More columns to the right — scroll, or use the arrows and arrow keys."
        : "End of the board — scroll left for earlier columns.";
    // Arrows stay in the tab order but announce that there is nothing to scroll.
    leftBtn.setAttribute("aria-disabled", scroller.scrollLeft > 4 ? "false" : "true");
    rightBtn.setAttribute("aria-disabled", right > 4 ? "false" : "true");
    scroller.setAttribute("tabindex", scrollable ? "0" : "-1");
  }

  function applyFilter(query) {
    const q = String(query ?? "")
      .trim()
      .toLowerCase();
    for (const state of TASK_WORKFLOW_STATE) {
      const col = board.querySelector(`[data-column="${state}"]`);
      if (!col) continue;
      let shown = 0;
      let total = 0;
      for (const card of /** @type {HTMLElement[]} */ (
        Array.from(col.querySelectorAll(".taskcard"))
      )) {
        total += 1;
        const match = q === "" || (card.dataset.search ?? "").includes(q);
        const item = card.parentElement;
        if (item) item.hidden = !match;
        if (match) shown += 1;
      }
      // Column identity and its true total are preserved; the filter only
      // annotates, so a filtered board never looks like a smaller board.
      const badge = /** @type {HTMLElement|null} */ (col.querySelector(`[data-count="${state}"]`));
      if (badge) {
        badge.textContent = q === "" ? String(total) : `${shown}/${total}`;
        badge.title = q === "" ? `${total} tasks` : `${shown} of ${total} tasks match the filter`;
      }
    }
  }

  scroller.addEventListener("keydown", (e) => {
    if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
    if (e.target !== scroller) return;
    e.preventDefault();
    scrollBoard(e.key === "ArrowRight" ? 1 : -1);
  });

  return {
    title: "Tasks",
    lede: "Workflow position for each task. Verification status is shown separately on each card, because a task's workflow column and a verification candidate's status are different facts.",
    action: h(
      "button",
      {
        class: "btn btn--primary",
        type: "button",
        onClick: (e) =>
          openMenu(e.currentTarget, {
            label: "New task",
            items: [{ label: "Not available", disabled: true }],
            note: capabilityReason("tasks"),
          }),
      },
      [icon("plus"), h("span", { text: "New task" })],
    ),
    body,
    wide: true,
  };
}
