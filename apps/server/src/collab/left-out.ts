import type { Pool } from "pg";
import { appendEvent } from "./events.js";

/**
 * The one line a participant is given when a saved file of theirs is first left out: which, what
 * that means and what to do. An event addressed to them alone, so it reaches their conversation
 * once, through the delivery. It holds the path and the reason, never anything of the content.
 *
 * Told at the save for a file a comparison would read; a picture or other binary one only when a
 * check went without it (a check that needs no checking of it never says so).
 */

type Queryable = { query: Pool["query"] };
export interface LeftOut {
  readonly path: string;
  readonly reason: string;
}

const SAYS: Readonly<Record<string, readonly [what: string, action: string]>> = {
  credential_content: [
    "looks like it holds a password or key, so the room does not have your version of it",
    "Take the secret out and save.",
  ],
  file_too_large: [
    "is over 1 MB, so the room does not have your version of it",
    "Make it smaller or split it, or add it to .gitignore if it is new and not part of the project.",
  ],
  unreadable: ["cannot be read, so the room does not have it", "Check its permissions and save."],
  symlink: ["is a link, which cannot be sent", "Put a real file there if the room needs it."],
  submodule: [
    "is a submodule that differs from the starting commit, which cannot be sent",
    "Put it back if the room does not need the change.",
  ],
};
/** Which is told first when one line stands for several. */
const FIRST = ["credential_content", "unreadable", "file_too_large"];

/** A path for one line: no control or direction characters, and its end when it is long. */
const shown = (path: string): string => {
  const plain = path.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, "?");
  return plain.length <= 60 ? plain : `...${plain.slice(-57)}`;
};

function line(files: readonly LeftOut[], atCheck: boolean): string {
  const [first] = files.toSorted(
    (a, b) => ((FIRST.indexOf(a.reason) + 4) % 4) - ((FIRST.indexOf(b.reason) + 4) % 4),
  ) as [LeftOut];
  const more = files.length > 1 ? ` (${String(files.length - 1)} more left out)` : "";
  if (atCheck) {
    return `The check ran without ${shown(first.path)}: pictures and other binary files cannot be sent. If it needs no checking, whoever maintains the check can list it under "ignored".${more}`;
  }
  const [what, action] = SAYS[first.reason.replace("baseline_", "")] ?? [
    "cannot be sent",
    "Run: cocurrent-pilot status",
  ];
  return `Left out of your save: ${shown(first.path)} ${what}. ${action}${more}`;
}

/** Must run inside `withRoomLock`. */
export async function sayLeftOut(
  db: Queryable,
  roomId: string,
  participantId: string,
  revision: number,
  files: readonly LeftOut[],
  atCheck = false,
): Promise<void> {
  if (files.length === 0) return;
  await appendEvent(db, roomId, {
    type: "snapshot.accepted",
    audience: { kind: "participants", participantIds: [participantId] },
    subjectRef: `participant:pt.${participantId}`,
    revision,
    summary: line(files, atCheck).slice(0, 240),
    payload: {
      participantId: `pt.${participantId}`,
      leftOut: files.slice(0, 100).map((f) => f.path),
    },
  });
}
