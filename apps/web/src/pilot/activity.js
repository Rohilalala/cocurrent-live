/**
 * Audit events, and observed session activity.
 *
 * `recentActivity` says one thing only: how long ago the server last received
 * an event for a session. It is not a process state. A paused laptop, a dropped
 * tunnel, a killed connector and a finished session are indistinguishable from
 * the server's side, so nothing here says "online", "idle" or "offline", and a
 * missing event is labelled as missing information rather than as an exit.
 */
import { h, icon } from "../lib/dom.js";
import { api } from "../lib/api.js";
import { projectId } from "../lib/store.js";
import { asyncBlock, empty, when } from "./ui.js";
import { pill } from "../components.js";

const ACTION_LABEL = {
  "user.created": "created a user",
  "organization.created": "created an organization",
  "project.created": "created a project",
  "member.added": "added a project member",
  "member.role_changed": "changed a task role",
  "member.authority_changed": "changed a membership authority",
  "knowledge.imported": "published a knowledge revision",
  "note.published": "published a note",
  "file.uploaded": "uploaded a file",
  "file.shared": "shared a file",
  "file.downloaded": "downloaded a file",
  "device.pairing_requested": "requested a device pairing",
  "device.pairing_approved": "approved a device pairing",
  "device.credential_issued": "issued a device credential",
  "device.revoked": "revoked a device",
  "context.delivered": "was delivered a context bundle",
  "context.inspected": "inspected a context bundle",
  "session.started": "reported a session start",
  "session.context_prepared": "reported preparing a context bundle",
  "session.ended": "reported a session end",
};

/** Recency of the last RECEIVED event. Never a claim about a running process. */
export const RECENCY = {
  recent: { tone: "running", label: "Event received in the last 30s" },
  earlier: { tone: "review", label: "Last event within 5 minutes" },
  none: { tone: "unknown", label: "No recent event — status unknown" },
  ended: { tone: "ok", label: "End reported by the connector" },
};

function detailText(detail) {
  const entries = Object.entries(detail ?? {});
  if (entries.length === 0) return "";
  return entries.map(([k, v]) => `${k}: ${v}`).join(" · ");
}

function auditPane() {
  return asyncBlock({
    label: "Reading the audit log.",
    pollMs: 5000,
    load: () => api.activity(/** @type {string} */ (projectId()), 50),
    render: (page) =>
      page.events.length === 0
        ? empty({
            title: "No events yet",
            body: "Membership changes, knowledge publications, notes, file shares and device actions appear here as they happen.",
          })
        : h(
            "ul",
            { class: "eventlist" },
            page.events.map((event) =>
              h("li", { class: "eventlist__item" }, [
                h("span", { class: "eventlist__time", text: when(event.createdAt) }),
                h("span", { class: "eventlist__actor", text: event.actorLabel }),
                h("span", {
                  class: "eventlist__action",
                  text: ACTION_LABEL[event.action] ?? event.action,
                }),
                h("span", { class: "eventlist__subject mono", text: event.subjectRef }),
                h("span", { class: "eventlist__detail", text: detailText(event.detail) }),
              ]),
            ),
          ),
  });
}

function sessionsPane() {
  return asyncBlock({
    label: "Reading session activity.",
    pollMs: 5000,
    load: () => api.sessions(/** @type {string} */ (projectId())),
    render: (page) => {
      if (page.sessions.length === 0) {
        return empty({
          title: "No sessions observed",
          body: "A paired connector reports session events as it runs. Nothing has been received for this project — which means no information, not that no session is running.",
        });
      }
      return h("div", {}, [
        h("p", {
          class: "card__sub",
          text: `Project context revision ${page.contextRevision} at ${when(page.serverTime)} (server clock).`,
        }),
        h(
          "ul",
          { class: "sessionlist" },
          page.sessions.map((s) => {
            const recency = RECENCY[s.recentActivity] ?? RECENCY.none;
            return h("li", { class: "sessionlist__item" }, [
              h("div", { class: "sessionlist__head" }, [
                icon("terminal"),
                h("span", { class: "sessionlist__device", text: s.deviceName }),
                h("span", { class: "sessionlist__who", text: s.username }),
                pill(recency.tone, recency.label),
                s.contextStale === true ? pill("review", "Prepared context is out of date") : null,
                s.client ? h("span", { class: "chip", text: s.client }) : null,
              ]),
              h("dl", { class: "deflist deflist--grid" }, [
                h("dt", { text: "Last event" }),
                h("dd", {
                  text: `${s.lastEvent} · received ${when(s.lastEventReceivedAt)} (server clock)`,
                }),
                h("dt", { text: "Client reported" }),
                h("dd", {
                  text: s.lastObservedAt
                    ? `${when(s.lastObservedAt)} — client clock, display only`
                    : "not reported",
                }),
                h("dt", { text: "Current authorized context" }),
                h("dd", {
                  class: "mono",
                  text: `${s.currentTaskRole || "no task role"} · rev ${s.currentContextRevision} · ${s.currentBundleHash.slice(0, 16)}…`,
                }),
                h("dt", { text: "Prepared for this session" }),
                h("dd", {
                  class: "mono",
                  text: s.preparedBundleHash
                    ? `${s.preparedTaskRole || "no task role"} · rev ${s.preparedContextRevision} · ${s.preparedBundleHash.slice(0, 16)}… · ${when(s.preparedAt ?? "")}`
                    : "nothing prepared reported",
                }),
                h("dt", { text: "Session started" }),
                h("dd", { text: when(s.startedAt) }),
                h("dt", { text: "Ended" }),
                h("dd", {
                  text: s.endedAt ? when(s.endedAt) : "no end reported",
                }),
              ]),
              h("p", {
                class: "sessionlist__caveat",
                text: "A reported preparation means the connector says it injected that bundle. It is not evidence that Claude read, understood or followed it.",
              }),
            ]);
          }),
        ),
      ]);
    },
  });
}

/** @param {string|null} tab */
export function renderActivity(tab) {
  if (!projectId()) {
    return {
      title: "Activity",
      body: empty({ title: "No project selected", body: "Choose a project in the header." }),
    };
  }
  return {
    title: "Activity",
    lede: "What the server recorded, and when it last heard from a paired session.",
    wide: true,
    body: tab === "sessions" ? sessionsPane() : auditPane(),
  };
}

export const ACTIVITY_TABS = /** @type {[string,string][]} */ ([
  ["audit", "Audit log"],
  ["sessions", "Sessions"],
]);
