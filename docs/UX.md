# Command UX and findings

The pilot has no required web UI. Its experience is the native agent's command output and context. Keep the human oriented with task, approved revision, affected contract and next action. Use ordinary terms: context ready, needs clarification, source changed, checks running, conflict, checks failed, current pass, stale result, setup required.

After define: `Task: task.ui — account email form. Spec: 1. Loaded: ctr.email, ac.email, con.lead. Scope: apps/frontend/**. Context ready; starting implementation. Verification setup: ready.` If setup is missing, say so separately. Do not add implementation jargon like outbox or pg-boss to this user flow.

For ambiguity: show the two plausible approved tasks and the distinguishing goal; ask only which task the human means. For overlap: name the other session/task and the contested path; offer narrower scope or a single owner. For a contract revision: show current/proposed interface difference, impacted consumers, source provenance and exact review identity.

Status separates current evidence from historical results. A candidate pass lists included sessions, coverage and excluded/manual criteria. Failure output is short with a reference to bounded logs; context carries the relevant finding, not an entire test transcript. Deduplicate repeated warnings until their evidence changes.

Voice/ElevenLabs, a timeline dashboard and a visual graph can be added later. They must not be prerequisites for importing context, defining tasks or receiving live findings in this version.
