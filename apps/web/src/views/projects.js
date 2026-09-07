/** Projects. */
import { h, icon } from "../lib/dom.js";
import { openDrawer, openMenu } from "../lib/overlay.js";
import * as fx from "../data/fixtures.js";
import { capabilityReason, resolve } from "../data/source.js";
import { avatarStack, defList, notice, pill, unavailablePanel, withResult } from "../components.js";

function projectCard(project) {
  return h("article", { class: "card" }, [
    h("div", { class: "card__head" }, [
      h("span", {
        class: "dotitem__swatch",
        style: `background:${project.swatch};border-radius:50%;width:26px;height:26px`,
        "aria-hidden": "true",
      }),
      h("div", { style: "flex:1 1 auto;min-width:0" }, [
        h("h3", { class: "card__title card__title--mono", text: project.name }),
        h("span", { class: "card__sub", text: project.version }),
      ]),
      pill("unknown", "Unknown"),
    ]),
    h("p", { class: "card__sub", style: "margin:0", text: project.description }),
    h("div", { style: "display:flex;align-items:center;gap:12px" }, [
      avatarStack(project.members),
      h("span", { class: "page__spacer" }),
      h("span", { class: "card__sub", text: `${project.openTasks} open tasks` }),
    ]),
    h("div", { class: "card__foot", style: "display:flex;align-items:center;gap:8px" }, [
      icon("branch"),
      h("span", { class: "mono", style: "flex:1 1 auto;font-size:12px", text: project.gitRef }),
      h(
        "button",
        {
          class: "btn btn--ghost",
          type: "button",
          onClick: () =>
            openDrawer({
              title: project.name,
              subtitle: project.version,
              build: (body) =>
                body.append(
                  h("section", { class: "drawer__section" }, [
                    h("h3", { text: "Project" }),
                    defList([
                      ["Project id", project.id, true],
                      ["Git ref", project.gitRef, true],
                      ["Open tasks", String(project.openTasks)],
                      ["Health", "Unknown"],
                    ]),
                  ]),
                  h("section", { class: "drawer__section" }, [
                    h("h3", { text: "Fields without a backing column" }),
                    notice({
                      reason: "Version, description, members and task count are not stored.",
                      detail:
                        "The projects table holds id, name, lead_member_id, active_spec_revision, configuration_revision and epoch_id. The remaining fields shown here need an approved contract before they can be real.",
                    }),
                  ]),
                ),
            }),
        },
        [h("span", { text: "Detail" })],
      ),
    ]),
  ]);
}

export function renderProjects() {
  const result = resolve("projects", fx.projects);
  const grid = h("div", { class: "cardgrid" });
  const body = withResult(
    result,
    (rows) => {
      for (const p of rows) grid.append(projectCard(p));
      return grid;
    },
    {
      unavailableTitle: "No projects to show",
      empty: () =>
        unavailablePanel({ title: "No projects", body: "No project record was returned." }),
    },
  );

  return {
    title: "Projects",
    lede: "Projects bound to this workspace.",
    action: h(
      "button",
      {
        class: "btn btn--primary",
        type: "button",
        onClick: (e) =>
          openMenu(e.currentTarget, {
            label: "New project",
            items: [{ label: "Not available", disabled: true }],
            note: `${capabilityReason("projects")} Pairing also happens in a terminal, never in a web form, so no credential is ever collected here.`,
          }),
      },
      [icon("plus"), h("span", { text: "New project" })],
    ),
    body,
  };
}
