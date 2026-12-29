/**
 * Adding to and taking from a JSON file a person wrote, without rewriting it: every other byte
 * stays where it is. The text must already be valid JSON (callers check with `JSON.parse`).
 */
interface Member {
  readonly key: string | null;
  /** Where the member begins: its key, or the value in a list. */
  readonly start: number;
  readonly value: Node;
}
interface Node {
  readonly kind: "object" | "array" | "other";
  readonly start: number;
  readonly end: number;
  readonly members: readonly Member[];
}

const STRING = /"(?:[^"\\]|\\.)*"/y;
const SPACE = /[\s﻿]*/y;
const BARE = /[^\s,\]}]*/y;

function after(pattern: RegExp, text: string, at: number): number {
  pattern.lastIndex = at;
  pattern.exec(text);
  return pattern.lastIndex;
}

function node(text: string, from: number): Node {
  const start = after(SPACE, text, from);
  const open = text[start];
  if (open !== "{" && open !== "[") {
    const end = after(open === '"' ? STRING : BARE, text, start);
    return { kind: "other", start, end, members: [] };
  }
  const members: Member[] = [];
  let at = after(SPACE, text, start + 1);
  while (text[at] !== "}" && text[at] !== "]") {
    const begin = at;
    let key: string | null = null;
    if (open === "{") {
      const keyEnd = after(STRING, text, at);
      key = JSON.parse(text.slice(at, keyEnd)) as string;
      at = after(SPACE, text, keyEnd) + 1;
    }
    const value = node(text, at);
    members.push({ key, start: begin, value });
    at = after(SPACE, text, value.end);
    if (text[at] === ",") at = after(SPACE, text, at + 1);
  }
  return { kind: open === "{" ? "object" : "array", start, end: at + 1, members };
}

/** The member list reached by following object keys, and how far the path exists. */
function walk(text: string, path: readonly string[]): { found: Node; depth: number } {
  let found = node(text, 0);
  let depth = 0;
  for (const key of path) {
    const next = found.members.findLast((m) => m.key === key);
    if (next === undefined) break;
    found = next.value;
    depth += 1;
  }
  return { found, depth };
}

function insert(text: string, into: Node, key: string | null, value: unknown): string {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const unit = /\n([ \t]+)\S/.exec(text)?.[1] ?? "  ";
  const indentAt = (at: number) =>
    /^[ \t]*/.exec(text.slice(text.lastIndexOf("\n", at) + 1))?.[0] ?? "";
  const lines = text.slice(into.start, into.end).includes("\n");
  const written = (indent: string, pretty: boolean) =>
    (key === null ? "" : `${JSON.stringify(key)}: `) +
    (pretty
      ? JSON.stringify(value, null, unit).replaceAll("\n", `${eol}${indent}`)
      : JSON.stringify(value));
  const last = into.members.at(-1);
  if (last !== undefined) {
    const indent = indentAt(last.start);
    const added = lines ? `,${eol}${indent}${written(indent, true)}` : `, ${written("", false)}`;
    return text.slice(0, last.value.end) + added + text.slice(last.value.end);
  }
  const outer = indentAt(into.start);
  const inner = `${outer}${unit}`;
  return `${text.slice(0, into.start + 1)}${eol}${inner}${written(inner, true)}${eol}${outer}${text.slice(into.end - 1)}`;
}

/** `value` at `path`: the next item of the list there, or (`append` false) the member itself. */
export function addJson(
  text: string,
  path: readonly string[],
  value: unknown,
  append: boolean,
): string {
  const { found, depth } = walk(text, path);
  if (depth === path.length) {
    if (!append) return text;
    if (found.kind !== "array") throw new Error(`"${path.join(".")}" is not a list`);
    return insert(text, found, null, value);
  }
  if (found.kind !== "object")
    throw new Error(`"${path.slice(0, depth).join(".")}" is not an object`);
  let nested: unknown = append ? [value] : value;
  for (let i = path.length - 1; i > depth; i -= 1) nested = { [path[i] as string]: nested };
  return insert(text, found, path[depth] as string, nested);
}

function cut(text: string, from: Node, index: number): string {
  const members = from.members;
  const [a, b] =
    members.length === 1
      ? [from.start + 1, from.end - 1]
      : index > 0
        ? [(members[index - 1] as Member).value.end, (members[index] as Member).value.end]
        : [(members[0] as Member).start, (members[1] as Member).start];
  return text.slice(0, a) + text.slice(b);
}

/** Take out the items of the list at `path` that `ours` accepts, or the member at `path`. */
export function removeJson(
  text: string,
  path: readonly string[],
  ours: (value: unknown) => boolean,
): string {
  for (;;) {
    const { found, depth } = walk(text, path);
    if (depth !== path.length) return text;
    const index = found.members.findIndex((m) =>
      ours(JSON.parse(text.slice(m.value.start, m.value.end))),
    );
    if (found.kind !== "array" || index === -1) return text;
    text = cut(text, found, index);
  }
}

/** Take out the member at `path`, when `when` accepts its value. */
export function removeMember(
  text: string,
  path: readonly string[],
  when: (value: unknown) => boolean = () => true,
): string {
  const parent = walk(text, path.slice(0, -1));
  if (parent.depth !== path.length - 1) return text;
  const index = parent.found.members.findLastIndex((m) => m.key === path.at(-1));
  const member = parent.found.members[index];
  if (member === undefined || !when(JSON.parse(text.slice(member.value.start, member.value.end)))) {
    return text;
  }
  return cut(text, parent.found, index);
}
