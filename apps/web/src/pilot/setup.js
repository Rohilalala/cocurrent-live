/**
 * Product Admin setup: organizations, projects, users and memberships.
 *
 * The first Product Admin is NOT created here. It is created by the server's
 * interactive bootstrap CLI, which reads the password from a TTY without echo.
 * This dashboard has no bootstrap path and invents no "first user is admin"
 * rule — if you cannot sign in, an admin has not been created yet.
 */
import { h } from "../lib/dom.js";
import { api } from "../lib/api.js";
import { isAdmin, refreshSession } from "../lib/store.js";
import { actionForm, asyncBlock, card, empty, field, when } from "./ui.js";
import { pill } from "../components.js";

function adminPanels() {
  /** @type {any} */
  let orgBlock;
  /** @type {any} */
  let projectBlock;
  /** @type {any} */
  let userBlock;

  const reloadAll = () => {
    orgBlock?.reload();
    projectBlock?.reload();
    userBlock?.reload();
    void refreshSession();
  };

  orgBlock = asyncBlock({
    label: "Reading organizations.",
    load: () => api.organizations(),
    render: (orgs) =>
      orgs.length === 0
        ? h("p", { class: "card__sub", text: "No organizations yet." })
        : h(
            "ul",
            { class: "plainlist" },
            orgs.map((o) =>
              h("li", {}, [
                h("span", { text: o.name }),
                h("span", { class: "plainlist__meta", text: when(o.createdAt) }),
              ]),
            ),
          ),
  });

  projectBlock = asyncBlock({
    label: "Reading projects.",
    load: () => api.projects(),
    render: (projects) =>
      projects.length === 0
        ? h("p", { class: "card__sub", text: "No projects yet." })
        : h(
            "ul",
            { class: "plainlist" },
            projects.map((p) =>
              h("li", {}, [
                h("span", { text: `${p.organizationName} / ${p.name}` }),
                h("span", {
                  class: "plainlist__meta",
                  text: `context revision ${p.contextRevision}`,
                }),
              ]),
            ),
          ),
  });

  userBlock = asyncBlock({
    label: "Reading users.",
    load: () => api.users(),
    render: (users) =>
      h(
        "ul",
        { class: "plainlist" },
        users.map((u) =>
          h("li", {}, [
            h("span", { text: `${u.displayName} (@${u.username})` }),
            u.isProductAdmin ? pill("running", "Product Admin") : null,
          ]),
        ),
      ),
  });

  const orgOptions = asyncBlock({
    label: "Reading organizations.",
    load: () => api.organizations(),
    render: (orgs) =>
      actionForm({
        title: "Create a project",
        fields: [
          field({
            label: "Organization",
            name: "organizationId",
            options: orgs.map((o) => ({ value: o.id, label: o.name })),
          }),
          field({ label: "Project name", name: "name", required: true }),
        ],
        submitLabel: "Create project",
        onSubmit: async (values) => {
          const project = await api.createProject(values.organizationId, values.name);
          reloadAll();
          return `Created "${project.name}" in ${project.organizationName}.`;
        },
      }),
  });

  const memberForm = asyncBlock({
    label: "Reading projects and users.",
    load: async () => ({ projects: await api.projects(), users: await api.users() }),
    render: ({ projects, users }) =>
      actionForm({
        title: "Add a project member",
        note: "Authority is a Product Admin decision. A PM may later change a member's task role, but never their authority.",
        fields: [
          field({
            label: "Project",
            name: "projectId",
            options: projects.map((p) => ({
              value: p.id,
              label: `${p.organizationName} / ${p.name}`,
            })),
          }),
          field({
            label: "User",
            name: "userId",
            options: users.map((u) => ({
              value: u.id,
              label: `${u.displayName} (@${u.username})`,
            })),
          }),
          field({
            label: "Authority",
            name: "authority",
            value: "member",
            options: [
              { value: "member", label: "member" },
              { value: "pm", label: "pm — may publish knowledge, notes and shares" },
            ],
          }),
          field({
            label: "Task role",
            name: "taskRole",
            placeholder: "backend",
            hint: "Decides which role-targeted knowledge, notes and files this person receives.",
          }),
        ],
        submitLabel: "Add member",
        onSubmit: async (values) => {
          const member = await api.addMember(values.projectId, {
            userId: values.userId,
            authority: /** @type {any} */ (values.authority),
            taskRole: values.taskRole,
          });
          reloadAll();
          return `Added ${member.displayName} as ${member.authority}${member.taskRole ? ` · ${member.taskRole}` : ""}.`;
        },
      }),
  });

  return h("div", { class: "cardgrid cardgrid--two" }, [
    card("Organizations", [
      actionForm({
        title: "Create an organization",
        fields: [field({ label: "Name", name: "name", required: true })],
        submitLabel: "Create organization",
        onSubmit: async (values) => {
          const org = await api.createOrganization(values.name);
          reloadAll();
          return `Created "${org.name}".`;
        },
      }),
      orgBlock,
    ]),
    card("Projects", [orgOptions, projectBlock]),
    card("Users", [
      actionForm({
        title: "Create a user",
        note: "The password is sent once, over the same origin, and is stored only as a scrypt verifier. It is never echoed back, logged or shown again.",
        fields: [
          field({ label: "Display name", name: "displayName", required: true }),
          field({ label: "Username", name: "username", required: true, autocomplete: "off" }),
          field({
            label: "Password",
            name: "password",
            type: "password",
            required: true,
            autocomplete: "new-password",
            hint: "12–256 characters.",
          }),
          field({
            label: "Product Admin",
            name: "isProductAdmin",
            value: "no",
            options: [
              { value: "no", label: "No" },
              { value: "yes", label: "Yes — full administration" },
            ],
          }),
        ],
        submitLabel: "Create user",
        onSubmit: async (values) => {
          const created = await api.createUser({
            username: values.username,
            password: values.password,
            displayName: values.displayName,
            isProductAdmin: values.isProductAdmin === "yes",
          });
          reloadAll();
          return `Created @${created.username}.`;
        },
      }),
      userBlock,
    ]),
    card("Memberships", [memberForm]),
  ]);
}

export function renderSetup() {
  return {
    title: "Setup",
    lede: "Organizations, projects, accounts and memberships. Product Admin only.",
    wide: true,
    body: isAdmin()
      ? adminPanels()
      : empty({
          title: "Product Admin only",
          body: "Creating organizations, projects, users and memberships is a Product Admin action. The server refuses these calls for anyone else, so they are not offered here.",
        }),
  };
}
