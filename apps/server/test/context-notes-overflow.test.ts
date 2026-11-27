import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PILOT_RENDER_LIMIT_CHARS } from "@cocurrent/contracts";
import type { RequirementsGraph } from "@cocurrent/context";
import { describe, expect, test } from "vitest";
import {
  buildContextBundle,
  fewestNotes,
  type ContextNoteSource,
  type ContextSources,
} from "../src/pilot/context.js";
import { PilotError } from "../src/pilot/errors.js";

/**
 * Owner decision (2026-11-26): too many PM notes never block a prompt. When the notes do not all
 * fit, the newest that fit are delivered whole, in their usual order, and one line says how many
 * were left out and where to read them. The approved context is never dropped or cut: alone over
 * the limit, it still refuses.
 */

const DEMO = JSON.parse(
  readFileSync(join(import.meta.dirname, "../../../demo/graph.json"), "utf8"),
) as RequirementsGraph;

const LINE = (left: number, of: number) =>
  left === of
    ? `Left out for space: all ${String(of)} notes; not even the newest fits what this context leaves (no note is cut). Read them on the Shared page of the Cocurrent dashboard, where a PM can retire old ones.`
    : `Left out for space: the ${String(left)} oldest of ${String(of)} notes (no note is cut). Read them on the Shared page of the Cocurrent dashboard, where a PM can retire old ones.`;

/** A PM's project-wide note, n-th in time. */
const pmNote = (
  n: number,
  body: string,
  authority: "pm" | "engineer" = "pm",
): ContextNoteSource => ({
  id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
  title: `Note ${String(n)}`,
  body,
  audienceKind: "project",
  audienceRoleKeys: [],
  authorAuthority: authority,
  createdAt: new Date(Date.UTC(2026, 10, 1, 0, n)).toISOString(),
});

/** About 640 characters, distinct per note, so a cut or a mix-up is visible. */
const loadBody = (n: number) => `note-${String(n)}-start ${"p".repeat(610)} note-${String(n)}-end`;

function sources(
  notes: readonly ContextNoteSource[],
  approved: ContextSources["approved"] = { revision: 3, graph: structuredClone(DEMO) },
): ContextSources {
  return { projectId: "p1", contextRevision: 7, knowledge: null, approved, notes, files: [] };
}

const member = { memberId: "m1", taskRole: "backend" };
const build = (s: ContextSources, inRoom = false) =>
  buildContextBundle(s, inRoom ? { ...member, inRoom } : member);
const noteIds = (b: ReturnType<typeof build>) =>
  b.items.filter((i) => i.kind === "note").map((i) => i.id);
const omittedIds = (b: ReturnType<typeof build>) =>
  b.omittedOptionalItems.filter((o) => o.kind === "note").map((o) => o.id);

describe("PM notes beyond the context budget", () => {
  test("(a) the load test's eleven 640-character notes deliver the newest that fit, whole, in order, with a count line", () => {
    const notes = Array.from({ length: 11 }, (_, i) => pmNote(i + 1, loadBody(i + 1)));
    const bundle = build(sources(notes));
    expect(bundle.renderedCharacters).toBeLessThanOrEqual(PILOT_RENDER_LIMIT_CHARS);
    expect(bundle.renderedCharacters).toBe(bundle.renderedContext.length);

    const kept = noteIds(bundle);
    const left = 11 - kept.length;
    expect(left).toBeGreaterThan(0);
    expect(kept.length).toBeGreaterThan(0);
    // The newest ones, in the existing (oldest-first) order; the oldest are the ones left out.
    expect(kept).toEqual(notes.slice(left).map((n) => n.id));
    expect(omittedIds(bundle)).toEqual(notes.slice(0, left).map((n) => n.id));
    expect(bundle.omittedOptionalItems.slice(0, left)).toEqual(
      notes.slice(0, left).map((n) => ({
        id: n.id,
        kind: "note",
        title: n.title,
        sourceRef: `note:${n.id}`,
        reason: "render_budget",
        fileId: null,
      })),
    );
    // Every delivered note is whole; nothing of a left-out note appears.
    for (const n of notes.slice(left)) expect(bundle.renderedContext).toContain(n.body);
    for (let n = 1; n <= left; n += 1) {
      expect(bundle.renderedContext).not.toContain(`note-${String(n)}-start`);
    }
    const positions = notes.slice(left).map((n) => bundle.renderedContext.indexOf(n.body));
    expect(positions).toEqual(positions.toSorted((a, b) => a - b));
    // One plain line under the heading, before the notes.
    expect(bundle.renderedContext).toContain(
      `## Shared by teammates, not approved context\n\n${LINE(left, 11)}\n\n### Note ${String(left + 1)}\n`,
    );
    // The approved context is all there.
    expect(bundle.items.filter((i) => i.kind === "approved")).toHaveLength(DEMO.nodes.length);
  });

  test("(a) the same inputs give the same text and hash, whatever order the notes arrive in", () => {
    const notes = Array.from({ length: 11 }, (_, i) => pmNote(i + 1, loadBody(i + 1)));
    const a = build(sources(notes));
    const b = build(sources(notes.toReversed()));
    expect(b.renderedContext).toBe(a.renderedContext);
    expect(b.bundleHash).toBe(a.bundleHash);
    expect(b.omittedOptionalItems).toEqual(a.omittedOptionalItems);
  });

  test("(b) exactly at the limit every note is delivered; one character over, the oldest is left out and counted", () => {
    const probe = [pmNote(1, "a".repeat(3_000)), pmNote(2, "b".repeat(3_000))];
    const room = PILOT_RENDER_LIMIT_CHARS - build(sources(probe, null)).renderedCharacters;
    const exact = [pmNote(1, "a".repeat(3_000)), pmNote(2, "b".repeat(3_000 + room))];
    const at = build(sources(exact, null));
    expect(at.renderedCharacters).toBe(PILOT_RENDER_LIMIT_CHARS);
    expect(noteIds(at)).toEqual(exact.map((n) => n.id));
    expect(at.omittedOptionalItems).toEqual([]);
    expect(at.renderedContext).not.toContain("Left out for space");

    const over = [pmNote(1, "a".repeat(3_000)), pmNote(2, "b".repeat(3_000 + room + 1))];
    const one = build(sources(over, null));
    expect(one.renderedCharacters).toBeLessThanOrEqual(PILOT_RENDER_LIMIT_CHARS);
    expect(noteIds(one)).toEqual([over[1]?.id]);
    expect(omittedIds(one)).toEqual([over[0]?.id]);
    expect(one.renderedContext).toContain(LINE(1, 2));
    expect(one.renderedContext).toContain(over[1]?.body);
    expect(one.renderedContext).not.toContain("aaaa");
  });

  test("(b) once notes are left out, the newest note that exactly fills what the heading and the line leave arrives; one character more and it is left out, and the older ones with it", () => {
    const heading = "## Shared by teammates, not approved context\n\n";
    const base = build(sources([], null)).renderedCharacters;
    const overhead =
      build(sources([pmNote(2, "")], null)).renderedCharacters - base - heading.length;
    // The line is reserved at its longest wording ("all 2 notes ...").
    const room = PILOT_RENDER_LIMIT_CHARS - base - heading.length - `${LINE(2, 2)}\n\n`.length;
    const newest = (extra: number) => pmNote(2, "n".repeat(room - overhead + extra));

    const exact = build(sources([pmNote(1, "a".repeat(3_000)), newest(0)], null));
    expect(exact.renderedCharacters).toBe(
      PILOT_RENDER_LIMIT_CHARS - (LINE(2, 2).length - LINE(1, 2).length),
    );
    expect(noteIds(exact)).toEqual([newest(0).id]);
    expect(exact.renderedContext).toContain(LINE(1, 2));

    const over = build(sources([pmNote(1, "a".repeat(3_000)), newest(1)], null));
    expect(over.renderedCharacters).toBeLessThanOrEqual(PILOT_RENDER_LIMIT_CHARS);
    expect(noteIds(over)).toEqual([]);
    expect(omittedIds(over)).toEqual([pmNote(1, "").id, newest(1).id]);
    expect(over.renderedContext).toContain(LINE(2, 2));
    expect(over.renderedContext).not.toContain("nnnn");
    expect(over.renderedContext).not.toContain("aaaa");
  });

  test("(c) selection stops at the first note that does not fit: a newest note too long leaves out the older ones too, never cut, and the line says so", () => {
    const huge = `huge-start ${"h".repeat(7_900)} huge-end`;
    const notes = [pmNote(1, "older small note"), pmNote(2, "middle small note"), pmNote(3, huge)];
    const bundle = build(sources(notes));
    expect(bundle.renderedCharacters).toBeLessThanOrEqual(PILOT_RENDER_LIMIT_CHARS);
    expect(omittedIds(bundle)).toEqual(notes.map((n) => n.id));
    expect(noteIds(bundle)).toEqual([]);
    expect(bundle.renderedContext).toContain(LINE(3, 3));
    // A long note in the middle: the newer one arrives, the long one and every older one do not.
    const middle = build(
      sources([pmNote(1, "older small note"), pmNote(2, huge), pmNote(3, "newest")]),
    );
    expect(noteIds(middle)).toEqual([pmNote(3, "").id]);
    expect(middle.renderedContext).toContain(LINE(2, 3));
    expect(bundle.renderedContext).not.toContain("huge-start");
    expect(bundle.renderedContext).not.toContain("hhhh");

    const alone = build(sources([pmNote(1, huge)]));
    expect(noteIds(alone)).toEqual([]);
    expect(alone.renderedContext).toContain(LINE(1, 1));
    expect(alone.renderedContext).not.toContain("huge-start");
  });

  test("(d) the approved context alone over the limit still refuses, and notes are not blamed", () => {
    const big = structuredClone(DEMO);
    for (const n of big.nodes) n.description = `${n.description} ${"detail ".repeat(200)}`;
    let thrown: unknown;
    try {
      // A note longer than any approved record must still not be named as a cause.
      build(sources([pmNote(1, "n".repeat(6_000))], { revision: 9, graph: big }));
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(PilotError);
    expect(thrown).toMatchObject({ code: "CONTEXT_TOO_LARGE" });
    const details = (thrown as PilotError).details.join(" ");
    expect(details).toMatch(/approved records/);
    expect(details).not.toMatch(/note/);
  });

  test("(d) approved context that fits is never shortened to make room for notes", () => {
    const without = build(sources([]));
    const notes = Array.from({ length: 30 }, (_, i) => pmNote(i + 1, loadBody(i + 1)));
    const withNotes = build(sources(notes));
    expect(withNotes.renderedContext.startsWith(without.renderedContext)).toBe(true);
    expect(withNotes.items.filter((i) => i.kind !== "note")).toEqual(without.items);
  });

  test("(d) when not even the heading and the count line fit, no note text is shown and every note is still accounted for", () => {
    const g = structuredClone(DEMO);
    const base = build(sources([], { revision: 3, graph: g })).renderedCharacters;
    const first = g.nodes[0];
    if (first === undefined) throw new Error("no node");
    // Room for a short share (about 180 characters) but not for the heading and the count line.
    first.description += "z".repeat(PILOT_RENDER_LIMIT_CHARS - base - 185);
    const tight = build(
      sources([pmNote(1, "x"), pmNote(2, "y"), pmNote(3, "z", "engineer")], {
        revision: 3,
        graph: g,
      }),
    );
    expect(tight.renderedCharacters).toBeLessThanOrEqual(PILOT_RENDER_LIMIT_CHARS);
    // The section goes as a whole: no teammate's share appears where the PM count cannot.
    expect(tight.renderedContext).not.toContain("## Shared by teammates");
    expect(noteIds(tight)).toEqual([]);
    expect(omittedIds(tight)).toHaveLength(3);
  });

  test("(f) once older notes are left out, one more note still delivers: it arrives and the count moves", () => {
    const eleven = Array.from({ length: 11 }, (_, i) => pmNote(i + 1, loadBody(i + 1)));
    const before = build(sources(eleven));
    const twelve = [...eleven, pmNote(12, loadBody(12))];
    const after = build(sources(twelve));
    expect(noteIds(after).at(-1)).toBe(twelve[11]?.id);
    expect(after.renderedContext).toContain(loadBody(12));
    const leftBefore = omittedIds(before).length;
    expect(omittedIds(after)).toHaveLength(leftBefore + 1);
    expect(after.renderedContext).toContain(LINE(leftBefore + 1, 12));
    expect(after.bundleHash).not.toBe(before.bundleHash);
  });

  test("in a room the pilot bundle fits its notes the same way", () => {
    const notes = Array.from({ length: 14 }, (_, i) => pmNote(i + 1, loadBody(i + 1)));
    const bundle = build(sources(notes), true);
    expect(bundle.renderedCharacters).toBeLessThanOrEqual(PILOT_RENDER_LIMIT_CHARS);
    expect(bundle.items.some((i) => i.kind === "approved")).toBe(false);
    const left = omittedIds(bundle).length;
    expect(left).toBeGreaterThan(0);
    expect(bundle.renderedContext).toContain(LINE(left, 14));
  });

  test("engineers' shares stay optional behind the PM notes and are never counted in the PM line", () => {
    const notes = [
      ...Array.from({ length: 11 }, (_, i) => pmNote(i + 1, loadBody(i + 1))),
      pmNote(20, "an engineer tip", "engineer"),
    ];
    const bundle = build(sources(notes));
    expect(bundle.renderedCharacters).toBeLessThanOrEqual(PILOT_RENDER_LIMIT_CHARS);
    const left = omittedIds(bundle).filter((id) => id !== notes[11]?.id).length;
    expect(bundle.renderedContext).toContain(LINE(left, 11));
    expect(bundle.renderedContext.match(/## Shared by teammates/g)).toHaveLength(1);
  });
});

describe("a caller's cap for the optional part (a room session's budget)", () => {
  const notes = Array.from({ length: 3 }, (_, i) => pmNote(i + 1, loadBody(i + 1)));
  const capped = (cap: number, s = sources(notes, null)) =>
    buildContextBundle(s, { ...member, inRoom: true }, cap);

  test("nothing about notes is mandatory under a cap: too little room leaves the whole section out, still named in the omissions", () => {
    const required = capped(0);
    expect(noteIds(required)).toEqual([]);
    expect(omittedIds(required)).toEqual(notes.map((n) => n.id));
    expect(required.renderedContext).not.toContain("## Shared by teammates");
    expect(required.renderedContext).not.toContain("Left out for space");

    // Exactly the heading and the line: the section shows, with no note in it.
    const heading = "## Shared by teammates, not approved context\n\n";
    const reserve = `${LINE(3, 3)}\n\n`.length;
    const lineOnly = capped(required.renderedCharacters + heading.length + reserve);
    expect(lineOnly.renderedContext).toContain(LINE(3, 3));
    expect(lineOnly.renderedCharacters).toBeLessThanOrEqual(
      required.renderedCharacters + heading.length + reserve,
    );
    // One character less: the section goes whole.
    const none = capped(required.renderedCharacters + heading.length + reserve - 1);
    expect(none.renderedContext).toBe(required.renderedContext);
    expect(none.bundleHash).toBe(required.bundleHash);

    // Room for the newest note too: it arrives, the line counts the rest.
    const all = capped(PILOT_RENDER_LIMIT_CHARS);
    const block = (all.renderedCharacters - required.renderedCharacters - heading.length) / 3;
    const one = capped(required.renderedCharacters + heading.length + reserve + block);
    expect(noteIds(one)).toEqual([notes[2]?.id]);
    expect(one.renderedContext).toContain(LINE(2, 3));
    expect(one.bundleHash).not.toBe(required.bundleHash);
  });

  test("every section heading is counted, so a second share or a shortened second excerpt never passes the cap", () => {
    const extras: ContextSources = {
      ...sources([pmNote(1, "tip one", "engineer"), pmNote(2, "s".repeat(400), "engineer")], null),
      files: ["a", "b"].map((id) => ({
        id: `f-${id}`,
        filename: `${id}.md`,
        audienceKind: "project" as const,
        audienceRoleKeys: [],
        sharedByAuthority: "pm" as const,
        excerpt: id.repeat(900),
      })),
    };
    const base = capped(0, extras).renderedCharacters;
    for (let cap = base; cap <= base + 2_600; cap += 7) {
      expect(capped(cap, extras).renderedCharacters, String(cap)).toBeLessThanOrEqual(cap);
    }
  });

  test("teammates' shares and file excerpts take only what the cap leaves, as notes do", () => {
    const withExtras: ContextSources = {
      ...sources([pmNote(1, "x".repeat(300)), pmNote(2, "an engineer tip", "engineer")], null),
      files: [
        {
          id: "f1",
          filename: "setup.md",
          audienceKind: "project",
          audienceRoleKeys: [],
          sharedByAuthority: "pm",
          excerpt: "x".repeat(600),
        },
      ],
    };
    const open = capped(PILOT_RENDER_LIMIT_CHARS, withExtras);
    expect(open.items.map((i) => i.kind).toSorted()).toEqual(["file-excerpt", "note", "note"]);
    // Exactly the required part and the count line: no room left for anything optional.
    const tight = capped(capped(0, withExtras).renderedCharacters, withExtras);
    expect(tight.items).toEqual([]);
    expect(tight.omittedOptionalItems.map((o) => o.kind).toSorted()).toEqual([
      "file-excerpt",
      "note",
      "note",
    ]);
  });

  test("a cap is never a reason to refuse, and never raises the 8,000-character ceiling", () => {
    expect(() => capped(-5_000)).not.toThrow();
    const big = structuredClone(DEMO);
    for (const n of big.nodes) n.description = `${n.description} ${"detail ".repeat(200)}`;
    expect(() =>
      buildContextBundle(sources(notes, { revision: 9, graph: big }), member, 50_000),
    ).toThrow(PilotError);
    const wide = capped(
      50_000,
      sources(
        Array.from({ length: 20 }, (_, i) => pmNote(i + 1, loadBody(i + 1))),
        null,
      ),
    );
    expect(wide.renderedCharacters).toBeLessThanOrEqual(PILOT_RENDER_LIMIT_CHARS);
  });
});

describe("the PM's figure: the session that receives the fewest", () => {
  test("fewest delivered first; among those, the one with the most notes; null when nothing is left out", () => {
    const many = Array.from({ length: 20 }, (_, i) => pmNote(i + 1, loadBody(i + 1)));
    const pm = new Set(many.map((n) => n.id));
    const none = buildContextBundle(sources(many.slice(0, 1), null), member, 0);
    const lots = buildContextBundle(sources(many, null), member, 0);
    const some = buildContextBundle(sources(many, null), member);
    const all = buildContextBundle(sources(many.slice(0, 2), null), member);
    expect(fewestNotes([all], pm)).toBeNull();
    // "0 of 1" and "0 of 20": the larger total is the one reported, whatever the order.
    expect(fewestNotes([none, lots, some, all], pm)).toEqual({ delivered: 0, total: 20 });
    expect(fewestNotes([lots, none, some, all], pm)).toEqual({ delivered: 0, total: 20 });
    const kept = some.items.filter((i) => i.kind === "note").length;
    expect(kept).toBeGreaterThan(0);
    expect(fewestNotes([some, all], pm)).toEqual({ delivered: kept, total: 20 });
  });
});
