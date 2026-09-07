/**
 * Proposals: propose a change, review it, and publish the decision.
 *
 * Four states, kept visibly distinct because they mean different things:
 *   pending    — submitted, nobody has reviewed it;
 *   accepted   — a reviewer agreed. NOT published. Nothing in any context
 *                bundle reads an accepted proposal;
 *   published  — the accepted decision was written as a decision NOTE. It did
 *                not rewrite the knowledge graph and approved no verification
 *                specification;
 *   rejected   — terminal, with the reviewer's recorded reason.
 *
 * A proposal records the project state it was WRITTEN against and, separately,
 * the state each reviewer actually read. When the project has moved since the
 * last review, publication stays blocked until a human reviews it again against
 * the current revision — this screen never resubmits against a newer revision
 * on the author's behalf.
 */
import { h, hf, icon } from "../lib/dom.js";
import { api, ApiError } from "../lib/api.js";
import { canPublish, projectId } from "../lib/store.js";
import { actionForm, asyncBlock, card, empty, errorBlock, field, when } from "./ui.js";
import { pill } from "../components.js";

const STATE_TONE = {
  pending: "unknown",
  accepted: "review",
  published: "ok",
  rejected: "error",
};
export const STATE_LABEL = {
  pending: "Pending review",
  accepted: "Accepted — not published",
  published: "Published as a decision note",
  rejected: "Rejected",
};

/** Split a typed list. Trimming and lowercasing roles is the server's rule. */
const split = (raw, sep) =>
  (raw ?? "")
    .split(sep)
    .map((part) => part.trim())
    .filter(Boolean);

/** @param {import("@cocurrent/contracts").PilotProposal} p */
const statePill = (p) => pill(STATE_TONE[p.state] ?? "unknown", STATE_LABEL[p.state] ?? p.state);

/**
 * The revision the last review actually read, or null if never reviewed.
 * @param {import("@cocurrent/contracts").PilotProposal} p
 */
function lastReviewedAgainst(p) {
  const last = p.reviews.at(-1);
  return last ? last.reviewedAgainstContextRevision : null;
}

/**
 * @param {import("@cocurrent/contracts").PilotProposal} p
 * @param {number} currentRevision
 */
export function staleForPublication(p, currentRevision) {
  const reviewed = lastReviewedAgainst(p);
  return reviewed !== null && reviewed !== currentRevision;
}

/** @param {import("@cocurrent/contracts").PilotProposal} p */
function reviewHistory(p) {
  if (p.reviews.length === 0) {
    return h("p", { class: "card__sub", text: "No review recorded yet." });
  }
  return h(
    "ul",
    { class: "plainlist" },
    p.reviews.map((r) =>
      h("li", {}, [
        h("span", {
          text: `${r.decision === "accept" ? "Accepted" : "Rejected"} by ${r.reviewerUsername} (${r.reviewerAuthority})${r.reason ? ` — ${r.reason}` : ""}`,
        }),
        h("span", {
          class: "plainlist__meta mono",
          text: `read revision ${r.reviewedAgainstContextRevision} · ${when(r.createdAt)}`,
        }),
      ]),
    ),
  );
}

/**
 * @param {import("@cocurrent/contracts").PilotProposal} p
 * @param {number} currentRevision
 * @param {() => void} reload
 */
function reviewerActions(p, currentRevision, reload) {
  if (!canPublish()) {
    return h("p", {
      class: "detail__hint",
      text: "Reviewing is a PM or Product Admin action. You can follow this proposal's state and the reasons recorded on it.",
    });
  }
  if (p.state === "published" || p.state === "rejected") {
    return h("p", {
      class: "detail__hint",
      text: "This proposal is in a terminal state. The server refuses a further review on it.",
    });
  }

  const stale = staleForPublication(p, currentRevision);
  const status = h("div", { class: "formstatus", role: "status", "aria-live": "polite" });

  /** One in-flight request at a time; a second click cannot double-submit. */
  const guard = (buttons, fn) => async () => {
    for (const b of buttons) b.disabled = true;
    status.replaceChildren(h("span", { class: "formstatus__busy", text: "Working…" }));
    try {
      await fn();
      status.replaceChildren();
      reload();
    } catch (err) {
      const conflict = err instanceof ApiError && err.code === "CONFLICT";
      status.replaceChildren(
        errorBlock(
          err,
          conflict ? "Project state changed — nothing was recorded" : "The server refused this",
        ),
      );
      if (conflict) {
        status.append(
          h("p", {
            class: "card__sub",
            text: "The project moved while this was open. Reload the proposal and review it again against the revision that is current now; nothing is resubmitted for you.",
          }),
        );
      }
      for (const b of buttons) b.disabled = false;
    }
  };

  const reason = hf("input", {
    class: "control",
    "aria-label": "Reason",
    placeholder: "Reason (required to reject, recorded on accept)",
  });
  const accept = hf("button", {
    class: "btn",
    type: "button",
    text: stale ? "Review again against the current revision" : "Accept",
  });
  const reject = hf("button", { class: "btn", type: "button", text: "Reject" });

  accept.addEventListener(
    "click",
    guard([accept, reject], () =>
      api.reviewProposal(p.projectId, p.id, {
        decision: "accept",
        reason: reason.value.trim() || undefined,
        reviewedAgainstContextRevision: currentRevision,
      }),
    ),
  );
  reject.addEventListener("click", async () => {
    if (!reason.value.trim()) {
      status.replaceChildren(
        h("span", {
          class: "formstatus__ok",
          text: "A rejection needs a reason. It is recorded on the proposal.",
        }),
      );
      reason.focus();
      return;
    }
    await guard([accept, reject], () =>
      api.reviewProposal(p.projectId, p.id, {
        decision: "reject",
        reason: reason.value.trim(),
        reviewedAgainstContextRevision: currentRevision,
      }),
    )();
  });

  const publisher =
    p.state === "accepted"
      ? card("Publish the decision", [
          stale
            ? h("div", { class: "notice notice--inline", role: "alert" }, [
                icon("alert"),
                h("div", { class: "notice__body" }, [
                  h("strong", {
                    text: "Publication is blocked: the project moved since this was reviewed.",
                  }),
                  h("span", {
                    text: `The last review read revision ${lastReviewedAgainst(p)}; the project is now at ${currentRevision}. Review it again above, against what is current, before publishing.`,
                  }),
                ]),
              ])
            : null,
          actionForm({
            title: "Publish as a decision note",
            note: "This writes a note recording the decision. It does not rewrite project knowledge, and it approves no verification specification. Changing the graph is the separate knowledge import.",
            fields: [
              field({
                label: "Note title",
                name: "title",
                value: `Decision: ${p.title}`,
                required: true,
                disabled: stale,
              }),
              field({
                label: "Note body",
                name: "body",
                value: p.requestedChange,
                required: true,
                hint: "Edit before publishing. This exact text is what members will read.",
                disabled: stale,
              }),
              field({
                label: "Audience",
                name: "kind",
                value: "project",
                disabled: stale,
                options: [
                  { value: "project", label: "Whole project" },
                  { value: "roles", label: "Selected task roles" },
                ],
              }),
              field({
                label: "Task roles",
                name: "roleKeys",
                placeholder: "backend, reviewer",
                disabled: stale,
                hint: 'Used only when the audience is "Selected task roles".',
              }),
            ],
            submitLabel: "Publish decision note",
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
              try {
                const result = await api.publishProposal(p.projectId, p.id, {
                  note: { title: values.title, body: values.body, audience },
                  expectedContextRevision: currentRevision,
                });
                reload();
                return `Published decision note ${result.note?.id ?? ""} — project context revision is now ${result.contextRevision}.`;
              } catch (err) {
                if (err instanceof ApiError && err.code === "CONFLICT") {
                  reload();
                  throw new ApiError(
                    "CONFLICT",
                    "The project moved before this could be published. Nothing was published and the proposal is still accepted, not published. Review it again against the current revision first.",
                    { requestId: err.requestId ?? undefined, status: 409 },
                  );
                }
                throw err;
              }
            },
          }),
        ])
      : null;

  return h("div", { class: "detail__section" }, [
    h("h3", { class: "detail__subtitle", text: stale ? "Refreshed review" : "Review" }),
    stale
      ? h("p", {
          class: "detail__hint",
          text: "This was accepted against an older revision. Only an explicit human review against the current revision unblocks publication.",
        })
      : null,
    reason,
    h("div", { class: "actionform__foot" }, [accept, reject, status]),
    publisher,
  ]);
}

/**
 * @param {import("@cocurrent/contracts").PilotProposal} p
 * @param {number} currentRevision
 * @param {() => void} reload
 */
function proposalDetail(p, currentRevision, reload) {
  const movedSinceWritten = p.baseContextRevision !== currentRevision;
  return h("aside", { class: "detail" }, [
    h("h2", { class: "detail__title", text: p.title }),
    h("p", {
      class: "detail__kind",
      text: `${p.authorUsername} · ${p.authorTaskRole || "no task role"} · submitted from the ${p.submittedVia === "device" ? "connector" : "dashboard"} · ${when(p.createdAt)}`,
    }),
    h("div", { class: "chips" }, [statePill(p)]),

    h("div", { class: "detail__section" }, [
      h("h3", { class: "detail__subtitle", text: "Requested change" }),
      h("pre", { class: "bodytext", text: p.requestedChange }),
      h("h3", { class: "detail__subtitle", text: "Rationale" }),
      h("pre", { class: "bodytext", text: p.rationale }),
      p.expectedImpact
        ? h("div", {}, [
            h("h3", { class: "detail__subtitle", text: "Expected impact" }),
            h("pre", { class: "bodytext", text: p.expectedImpact }),
          ])
        : null,
    ]),

    h("dl", { class: "deflist deflist--grid" }, [
      h("dt", { text: "Affected sources" }),
      h("dd", {
        class: "mono",
        text: p.affectedSourceRefs.length ? p.affectedSourceRefs.join(", ") : "none recorded",
      }),
      h("dt", { text: "Written against" }),
      h("dd", {
        class: "mono",
        text: `context revision ${p.baseContextRevision}${p.baseKnowledgeRevision === null ? "" : `, knowledge revision ${p.baseKnowledgeRevision}`}`,
      }),
      h("dt", { text: "Project is now at" }),
      h("dd", { class: "mono", text: `context revision ${currentRevision}` }),
      h("dt", { text: "Baseline" }),
      h("dd", {
        text: movedSinceWritten
          ? "The project has changed since this was written."
          : "Unchanged since this was written.",
      }),
      p.publishedNoteId ? h("dt", { text: "Published note" }) : null,
      p.publishedNoteId
        ? h("dd", {
            class: "mono",
            text: `${p.publishedNoteId} · context revision ${p.publishedContextRevision}`,
          })
        : null,
    ]),

    p.unresolvedQuestions.length
      ? h("div", { class: "detail__section" }, [
          h("h3", { class: "detail__subtitle", text: "Unresolved questions" }),
          h(
            "ul",
            { class: "plainlist" },
            p.unresolvedQuestions.map((q) => h("li", {}, [h("span", { text: q })])),
          ),
        ])
      : null,

    h("div", { class: "detail__section" }, [
      h("h3", { class: "detail__subtitle", text: "Review history" }),
      reviewHistory(p),
    ]),

    reviewerActions(p, currentRevision, reload),
  ]);
}

function submitForm(reload) {
  return card("Propose a change", [
    actionForm({
      title: "New proposal",
      note: "Any member of this project may propose. Submitting records the project revision you wrote it against; it publishes nothing and enters no context bundle.",
      fields: [
        field({ label: "Title", name: "title", required: true }),
        field({ label: "Requested change", name: "requestedChange", required: true }),
        field({ label: "Rationale", name: "rationale", required: true }),
        field({ label: "Expected impact", name: "expectedImpact" }),
        field({
          label: "Affected source references",
          name: "affectedSourceRefs",
          placeholder: "knowledge:rev:3#req-checkout, note:abc",
          hint: "Comma separated.",
        }),
        field({
          label: "Unresolved questions",
          name: "unresolvedQuestions",
          placeholder: "One per line is not supported; separate with a semicolon.",
          hint: "Semicolon separated.",
        }),
      ],
      submitLabel: "Submit proposal",
      onSubmit: async (values) => {
        const result = await api.createProposal(/** @type {string} */ (projectId()), {
          title: values.title,
          requestedChange: values.requestedChange,
          rationale: values.rationale,
          expectedImpact: values.expectedImpact || undefined,
          affectedSourceRefs: split(values.affectedSourceRefs, ","),
          unresolvedQuestions: split(values.unresolvedQuestions, ";"),
        });
        reload();
        return `Submitted. It is ${result.proposal.state}, written against context revision ${result.proposal.baseContextRevision}.`;
      },
    }),
  ]);
}

/** @param {string[]} params */
export function renderProposals(params) {
  const pid = projectId();
  if (!pid) {
    return {
      title: "Proposals",
      body: empty({ title: "No project selected", body: "Choose a project in the header." }),
    };
  }
  let selectedId = params[0] ?? null;

  const body = asyncBlock({
    label: "Reading proposals.",
    pollMs: 5000,
    load: async () => {
      const [proposals, projects] = [await api.proposals(pid), await api.projects()];
      const project = projects.find((p) => p.id === pid);
      return { proposals, contextRevision: project?.contextRevision ?? 0 };
    },
    render: ({ proposals, contextRevision }, reload) => {
      const wrap = h("div", {});
      const draw = () => {
        const selected = proposals.find((p) => p.id === selectedId) ?? proposals[0] ?? null;
        selectedId = selected?.id ?? null;
        wrap.replaceChildren(
          h("div", { class: "split" }, [
            h("div", { class: "split__main" }, [
              card(
                `Proposals (${proposals.length})`,
                proposals.length === 0
                  ? [
                      h("p", {
                        class: "card__sub",
                        text: "Nothing has been proposed in this project. A member proposes from here or from their connector; you see only the proposals you are authorized to read.",
                      }),
                    ]
                  : [
                      h(
                        "ul",
                        { class: "proposallist" },
                        proposals.map((p) =>
                          h(
                            "li",
                            {
                              class: "proposallist__item",
                              dataset: { selected: p.id === selectedId ? "true" : "false" },
                            },
                            [
                              hf("button", {
                                class: "proposallist__button",
                                type: "button",
                                onClick: () => {
                                  selectedId = p.id;
                                  draw();
                                },
                                text: p.title,
                              }),
                              h("div", { class: "proposallist__meta" }, [
                                statePill(p),
                                h("span", {
                                  text: `${p.authorUsername} · ${when(p.createdAt)}`,
                                }),
                                staleForPublication(p, contextRevision) && p.state === "accepted"
                                  ? pill("review", "Needs a refreshed review")
                                  : null,
                              ]),
                            ],
                          ),
                        ),
                      ),
                    ],
              ),
              submitForm(reload),
            ]),
            selected
              ? proposalDetail(selected, contextRevision, reload)
              : h("aside", { class: "detail" }, [
                  h("p", { class: "detail__hint", text: "No proposal selected." }),
                ]),
          ]),
        );
      };
      draw();
      return wrap;
    },
  });

  return {
    title: "Proposals",
    lede: "Proposed changes, who reviewed them against which revision, and the decision notes that were published. Accepted is not published.",
    wide: true,
    body,
  };
}
