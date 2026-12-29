# Cocurrent shared instructions

## The vision

From the product owner, 2026-12-29. Every product decision is measured against this.

People keep the same apps, the same coding agents and the same way of working, wherever they write code. Cocurrent is a safety layer underneath that nobody notices. You should not be able to tell whether it is there, **except when there is a conflict**.

It prevents work that is done twice and work that overlaps, and so saves tokens and time. A conflict is any of these:

1. **The same work twice.** Two people build the same thing.
2. **The same place.** Two people change the same code.
3. **It does not fit together.** Each part works alone, but one breaks what the other relies on.
4. **Two directions.** Two people take decisions that cannot both be right.

What follows from it:

- On a normal day nobody types a Cocurrent command. It starts and stops by itself.
- While all is well it shows nothing and adds nothing to the agent's conversation.
- It speaks in three cases only: a conflict, something a person has to approve, or when it is not protecting right now. Silence must never be mistaken for safety, so being switched off or cut off is said, in one line, once.
- It never stops a prompt, a tool or a save. It tells the people involved what clashes, where, with whose work, and what they can do.
- It is not tied to an editor, an agent or a programming language.
- It makes no AI calls of its own. Where judgement is needed, the developer's own agent judges, and only when related work exists.
- Setup is one command and one approval.
- A room shows a pass only for work that was really tested together.

This is the target, not a description of today. Claims about what works now, saved tokens included, need evidence. Where an older document or rule disagrees with this section, this section decides what to build next; the code's current rules hold until a reviewed change replaces them.

## Rules for working here

Read and follow [AGENTS.md](AGENTS.md), [START-HERE.md](START-HERE.md), your assigned prompt, and the directory AGENTS.md for every path you edit. This pointer intentionally avoids a second divergent set of rules. Your durable project memory is under coordination/agents/<your-id>/; no chat transcript is required.
