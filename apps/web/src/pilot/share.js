/**
 * Files and shared notes.
 *
 * Two different acts, kept visibly apart:
 *  - UPLOADING puts bytes in the project's private store. A private upload is
 *    in nobody's context bundle, not even its uploader's.
 *  - SHARING is a separate PM/Admin publication, attributed to the sharer, and
 *    it is what makes a file eligible for audience-filtered context inclusion.
 *
 * File content is rendered as text only. `h()` refuses raw HTML by
 * construction, so an uploaded document cannot inject markup into this page.
 */
import { ctl, h, hf, hform, icon } from "../lib/dom.js";
import { api } from "../lib/api.js";
import { canPublish, projectId, user } from "../lib/store.js";
import {
  actionForm,
  asyncBlock,
  bytes,
  card,
  empty,
  errorBlock,
  field,
  when,
  audienceLabel,
} from "./ui.js";
import { pill } from "../components.js";

const ACCEPTED = ["text/plain", "text/markdown", "application/json"];
const MAX_BYTES = 262_144;
const EXT_TYPE = { txt: "text/plain", md: "text/markdown", json: "application/json" };

/** What the server will accept, decided before a byte leaves the browser. */
export function checkFile(file) {
  const ext = file.name.split(".").pop()?.toLowerCase() ?? "";
  const byExtension = EXT_TYPE[ext];
  if (!byExtension) {
    return {
      ok: false,
      reason: `Only .txt, .md and .json are accepted in this release. "${file.name}" is not one of them, so it was not uploaded.`,
    };
  }
  if (file.type && !ACCEPTED.includes(file.type.split(";")[0].trim())) {
    return {
      ok: false,
      reason: `The browser reports this file as ${file.type}, which the server does not accept. Nothing was uploaded.`,
    };
  }
  if (file.size > MAX_BYTES) {
    return {
      ok: false,
      reason: `${bytes(file.size)} is over the 256 KiB limit. Nothing was uploaded.`,
    };
  }
  return { ok: true, mediaType: byExtension };
}

/** @param {import("@cocurrent/contracts").PilotFile} file */
function shareForm(file, reload) {
  const roles = hf("input", {
    class: "control",
    name: "roleKeys",
    placeholder: "backend, reviewer",
    "aria-label": "Task roles",
    disabled: "disabled",
  });
  const kind = hf(
    "select",
    {
      class: "control",
      name: "kind",
      "aria-label": "Audience",
      onChange: (ev) => {
        roles.disabled = ctl(ev).value !== "roles";
      },
    },
    [
      h("option", { value: "project" }, ["Whole project"]),
      h("option", { value: "roles" }, ["Selected task roles"]),
    ],
  );
  const status = h("div", { class: "formstatus", role: "status", "aria-live": "polite" });
  const button = hf("button", { class: "btn btn--primary", type: "submit", text: "Share" });

  const form = hform({ class: "shareform" }, [kind, roles, button, status]);
  form.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    button.disabled = true;
    status.replaceChildren(h("span", { class: "formstatus__busy", text: "Sharing…" }));
    /** @type {import("@cocurrent/contracts").PilotAudience} */
    const audience =
      kind.value === "roles"
        ? {
            kind: "roles",
            // Split the typed list only. Trimming, lowercasing and bounds are
            // the server's single normalisation rule (normalisePilotTaskRole).
            roleKeys: roles.value
              .split(",")
              .map((role) => role.trim())
              .filter(Boolean),
          }
        : { kind: "project" };
    try {
      const receipt = await api.shareFile(file.projectId, file.id, audience);
      status.replaceChildren(
        h("span", {
          class: "formstatus__ok",
          text: `Shared by ${receipt.actor.username} (${receipt.actor.authority}). Project context revision is now ${receipt.contextRevision}.`,
        }),
      );
      // Only the server's stored state decides what the list shows next.
      reload();
    } catch (err) {
      status.replaceChildren(errorBlock(err, "Not shared"));
    } finally {
      button.disabled = false;
    }
  });
  return form;
}

/** @param {import("@cocurrent/contracts").PilotFile} file */
function filePreview(file) {
  const host = h("div", { class: "filepreview" });
  const pre = h("pre", { class: "bodytext", text: "Loading…" });
  host.append(pre);
  fetch(api.downloadPath(file.projectId, file.id), { credentials: "same-origin" })
    .then(async (res) => {
      if (!res.ok) {
        pre.textContent = `The server refused this download (HTTP ${res.status}).`;
        return;
      }
      const text = await res.text();
      // textContent, never innerHTML: an uploaded document is data.
      pre.textContent = text.slice(0, 4000) + (text.length > 4000 ? "\n…" : "");
    })
    .catch(() => {
      pre.textContent = "The dashboard could not reach the service.";
    });
  return host;
}

function filesPane() {
  const uploadStatus = h("div", { class: "formstatus", role: "status", "aria-live": "polite" });

  /** @type {any} */
  const list = asyncBlock({
    label: "Reading files.",
    pollMs: 5000,
    load: () => api.files(/** @type {string} */ (projectId())),
    render: (files, reload) => {
      if (files.length === 0) {
        return empty({
          title: "No files yet",
          body: "Upload a .txt, .md or .json file up to 256 KiB. It starts private — only you and a Product Admin can read it, and it enters nobody's context bundle until a PM or Admin shares it.",
        });
      }
      return h(
        "ul",
        { class: "filelist" },
        files.map((file) => {
          const mine = file.uploaderUserId === user()?.id;
          const details = h("div", { class: "filelist__body", hidden: "hidden" });
          return h("li", { class: "filelist__item" }, [
            h("div", { class: "filelist__head" }, [
              icon("book"),
              h("span", { class: "filelist__name", text: file.filename }),
              file.visibility === "shared"
                ? pill("ok", `Shared — ${audienceLabel(file.audience)}`)
                : pill("unknown", "Private upload"),
              h("span", {
                class: "filelist__meta",
                text: `${bytes(file.byteSize)} · ${file.mediaType}`,
              }),
              h("button", {
                class: "btn btn--ghost",
                type: "button",
                onClick: (ev) => {
                  const open = details.hidden;
                  details.hidden = !open;
                  ctl(ev).textContent = open ? "Hide" : "Preview";
                  if (open && details.childElementCount === 0) details.append(filePreview(file));
                },
                text: "Preview",
              }),
              h("a", { class: "btn btn--ghost", href: api.downloadPath(file.projectId, file.id) }, [
                "Download",
              ]),
            ]),
            h("dl", { class: "deflist deflist--grid" }, [
              h("dt", { text: "Uploaded by" }),
              h("dd", {
                text: `${file.uploaderUsername}${mine ? " (you)" : ""} · ${when(file.uploadedAt)}`,
              }),
              h("dt", { text: "Shared by" }),
              h("dd", {
                text: file.sharedByUsername
                  ? `${file.sharedByUsername} (${file.sharedByAuthority ?? "unknown authority"}) · ${when(file.sharedAt ?? "")}`
                  : "Not shared. It is in no context bundle.",
              }),
              h("dt", { text: "SHA-256" }),
              h("dd", { class: "mono", text: file.sha256 }),
            ]),
            canPublish() && file.visibility === "private" ? shareForm(file, reload) : null,
            details,
          ]);
        }),
      );
    },
  });

  const input = hf("input", {
    class: "control",
    type: "file",
    accept: ".txt,.md,.json,text/plain,text/markdown,application/json",
    "aria-label": "File to upload",
    onChange: async (ev) => {
      const file = ctl(ev).files?.[0];
      const control = ctl(ev);
      if (!file) return;
      const check = checkFile(file);
      if (!check.ok) {
        uploadStatus.replaceChildren(
          h("div", { class: "emptystate emptystate--error", role: "alert" }, [
            h("h3", { text: "Unsupported file" }),
            h("p", { text: check.reason }),
          ]),
        );
        control.value = "";
        return;
      }
      uploadStatus.replaceChildren(h("span", { class: "formstatus__busy", text: "Uploading…" }));
      try {
        const receipt = await api.uploadFile(/** @type {string} */ (projectId()), file);
        uploadStatus.replaceChildren(
          h("span", {
            class: "formstatus__ok",
            text: `Uploaded ${receipt.file.filename} — private until shared, so context revision is unchanged at ${receipt.contextRevision}. Digest ${receipt.file.sha256.slice(0, 16)}…`,
          }),
        );
        list.reload();
      } catch (err) {
        uploadStatus.replaceChildren(errorBlock(err, "Upload refused"));
      } finally {
        control.value = "";
      }
    },
  });

  return h("div", { class: "cardgrid cardgrid--stack" }, [
    card("Upload a file", [
      h("p", {
        class: "card__sub",
        text: "Plain text, Markdown or JSON, up to 256 KiB. The upload is private: only you and a Product Admin can read it, and it is in no context bundle until it is shared.",
      }),
      input,
      uploadStatus,
    ]),
    card("Project files", [list]),
  ]);
}

function notesPane() {
  /** @type {any} */
  const list = asyncBlock({
    label: "Reading notes.",
    pollMs: 5000,
    load: () => api.notes(/** @type {string} */ (projectId())),
    render: (notes) =>
      notes.length === 0
        ? empty({
            title: "No notes published",
            body: "A PM or Product Admin can publish a short note to the whole project or to selected task roles. A role-targeted note is not returned to members outside that audience.",
          })
        : h(
            "ul",
            { class: "notelist" },
            notes.map((note) =>
              h("li", { class: "notelist__item" }, [
                h("div", { class: "notelist__head" }, [
                  h("span", { class: "notelist__title", text: note.title }),
                  pill(
                    note.authorAuthority === "admin" ? "running" : "unknown",
                    `by ${note.authorAuthority}`,
                  ),
                  h("span", { class: "chip", text: audienceLabel(note.audience) }),
                ]),
                h("pre", { class: "bodytext", text: note.body }),
                h("p", {
                  class: "notelist__meta",
                  text: `${note.authorUsername} · ${when(note.createdAt)}`,
                }),
              ]),
            ),
          ),
  });

  const publisher = canPublish()
    ? card("Publish a note", [
        actionForm({
          title: "New note",
          note: "Published exactly as written, to the audience you choose. Publishing a note advances the project's context revision. It does not approve or advance any verification specification.",
          fields: [
            field({ label: "Title", name: "title", required: true }),
            field({ label: "Body", name: "body", required: true, hint: "Up to 8000 characters." }),
            field({
              label: "Audience",
              name: "kind",
              value: "project",
              options: [
                { value: "project", label: "Whole project" },
                { value: "roles", label: "Selected task roles" },
              ],
            }),
            field({
              label: "Task roles",
              name: "roleKeys",
              placeholder: "backend, reviewer",
              hint: 'Used only when the audience is "Selected task roles".',
            }),
          ],
          submitLabel: "Publish note",
          onSubmit: async (values) => {
            /** @type {import("@cocurrent/contracts").PilotAudience} */
            const audience =
              values.kind === "roles"
                ? {
                    kind: "roles",
                    roleKeys: (values.roleKeys ?? "")
                      .split(",")
                      .map((role) => role.trim())
                      .filter(Boolean),
                  }
                : { kind: "project" };
            const receipt = await api.createNote(/** @type {string} */ (projectId()), {
              title: values.title,
              body: values.body,
              audience,
            });
            list.reload();
            return `Published "${receipt.note.title}" to ${audienceLabel(receipt.note.audience).toLowerCase()} as ${receipt.actor.username} (${receipt.actor.authority}). Project context revision is now ${receipt.contextRevision}.`;
          },
        }),
      ])
    : null;

  return h(
    "div",
    { class: "cardgrid cardgrid--stack" },
    [publisher, card("Published notes", [list])].filter(Boolean),
  );
}

/** @param {string|null} tab */
export function renderShare(tab) {
  if (!projectId()) {
    return {
      title: "Files and notes",
      body: empty({ title: "No project selected", body: "Choose a project in the header." }),
    };
  }
  return {
    title: "Files and notes",
    lede: "Uploading is private. Sharing is a separate publication, attributed to whoever shared it, and only sharing makes a file eligible for a context bundle.",
    body: tab === "notes" ? notesPane() : filesPane(),
  };
}

export const SHARE_TABS = /** @type {[string,string][]} */ ([
  ["files", "Files"],
  ["notes", "Notes"],
]);
