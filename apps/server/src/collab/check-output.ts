import { stripVTControlCharacters } from "node:util";
import { findCredentials } from "@cocurrent/contracts";
import { visible } from "./checks.js";

/**
 * What a check printed, as it may be stored and shown: it is text of the project's own code. Terminal
 * escapes are taken out, other control and direction characters are written out, lines holding a
 * credential are replaced, and at most `OUTPUT_BYTES` are left: the start and, mostly, the end.
 */

export const OUTPUT_BYTES = 32 << 10;
export const START_BYTES = 4 << 10;
/** What the runner keeps beyond each end at a cut, so that the line there is judged whole. */
const MARGIN = 8 << 10;
export const LEFT_OUT = "[... output left out here ...]";
export const HIDDEN = "[a line holding a credential was removed]";

const KEY_BEGINS = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY|---- BEGIN SSH2 /;
const KEY_ENDS = /-----END [A-Z0-9 ]*PRIVATE KEY|---- END SSH2 /;
/** A line that can be a key's own: base64, an armor header or nothing. */
const KEY_LINE = /[A-Za-z0-9+/]{16,}|^\s*$|^(Proc-Type|DEK-Info|Comment|Version|Charset|Hash): /;

/** The lines with every one that holds a credential, and a private key from end to end, replaced. */
function hide(lines: string[]): string[] {
  const hidden = new Set<number>();
  // Without NULs, so that every finding has a line (UTF-16 text).
  const probe = Buffer.from(lines.map((line) => line.replaceAll("\0", "")).join("\n"));
  const from = (at: number, goesOn: (line: string) => boolean) => {
    for (let i = at; i < lines.length; i += 1) {
      hidden.add(i);
      if (!goesOn(lines[i] as string)) break;
    }
  };
  for (const found of findCredentials(probe)) {
    if (!found.block || found.line === null) continue;
    const at = found.line - 1;
    if (found.id === "private_key") from(at, (line) => !KEY_ENDS.test(line));
    else if (found.id === "private_key_base64") {
      hidden.add(at);
      for (let i = at + 1; i < lines.length && /[A-Za-z0-9+/]{16,}/.test(lines[i] as string); i += 1) {
        hidden.add(i);
      }
    } else hidden.add(at);
  }
  // A key whose first line is not here (it was cut off) ends all the same.
  lines.forEach((line, end) => {
    if (!KEY_ENDS.test(line) || KEY_BEGINS.test(line) || hidden.has(end)) return;
    hidden.add(end);
    for (let i = end - 1; i >= 0; i -= 1) {
      // The line right before the end can be the key's short last one.
      if (i < end - 1 && !KEY_LINE.test(lines[i] as string)) break;
      hidden.add(i);
    }
  });
  return lines.map((line, i) => (hidden.has(i) ? HIDDEN : visible(line)));
}

const linesOf = (bytes: Buffer): string[] =>
  hide(stripVTControlCharacters(bytes.toString("utf8").replaceAll("\r\n", "\n")).split("\n"));

/** The most of the start (or, from the other side, of the end) that fits, never half a character. */
function clip(text: string, bytes: number, side: "start" | "end"): string {
  const whole = Buffer.from(text);
  if (whole.length <= bytes) return whole.toString();
  let at = side === "start" ? bytes : whole.length - bytes;
  while (((whole[at] ?? 0) & 0xc0) === 0x80) at += side === "start" ? -1 : 1;
  return (side === "start" ? whole.subarray(0, at) : whole.subarray(at)).toString();
}

/** Each run of removed lines said once. */
const joined = (lines: string[]): string =>
  lines.filter((line, i) => line !== HIDDEN || lines[i - 1] !== HIDDEN).join("\n");

/**
 * `end` is null when `start` is everything that was printed; otherwise what lay between the two was
 * not kept. At a cut the line is partial, and a credential in it may have lost the part that shows
 * what it is: that line goes, or its `MARGIN` when it is longer than that.
 */
export function cleanOutput(start: Buffer, end: Buffer | null): string {
  let first = linesOf(start);
  let last: string[];
  if (end === null) {
    const all = joined(first);
    if (Buffer.byteLength(all) <= OUTPUT_BYTES) return all;
    first = [all];
    last = [all];
  } else {
    const cut = first.pop() ?? "";
    if (cut.length > MARGIN) first.push(cut.slice(0, -MARGIN));
    last = linesOf(end);
    const partial = last.shift() ?? "";
    if (partial.length > MARGIN) last.unshift(partial.slice(MARGIN));
  }
  const head = clip(joined(first), START_BYTES, "start");
  const mark = `\n${LEFT_OUT}\n`;
  const room = OUTPUT_BYTES - Buffer.byteLength(head) - Buffer.byteLength(mark);
  return head + mark + clip(joined(last), room, "end");
}
