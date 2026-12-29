/**
 * The user-level settings of Claude Code and Codex: once per computer, so that no repository is
 * written to and every new clone is covered. The files are the person's own. They are only added
 * to, a copy is kept, and `uninstall` gives back exactly what was there unless somebody changed
 * the file since, in which case only our entries come out.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { addJson, removeJson, removeMember } from "./json-edit.js";
import { PilotRefusal, pilotHome, writeSecretFile } from "./pilot-client.js";

/** How this connector is started: the installed launcher, or this Node and this file. */
export function launcher(): readonly string[] {
  const installed = process.env.COCURRENT_LAUNCHER;
  return installed ? [installed] : [process.execPath, process.argv[1] ?? ""];
}

const HOOKS: readonly (readonly [string, string, number])[] = [
  ["SessionStart", "session-start", 15],
  ["UserPromptSubmit", "user-prompt-submit", 20],
  ["PreToolUse", "pre-tool-use", 10],
  ["SessionEnd", "session-end", 5],
];
const NAME = "cocurrent-pilot";
const TABLE = `[mcp_servers.${NAME}]`;

const OUR_HOOK = / hook [a-z-]+(?: --client codex)? --user$/;
/** A hook entry this setup wrote. */
const ourEntry = (entry: unknown): boolean =>
  ((entry as { hooks?: { command?: unknown }[] } | null)?.hooks ?? []).some(
    (h) => typeof h.command === "string" && OUR_HOOK.test(h.command),
  );

interface Target {
  readonly client: "claude" | "codex";
  readonly file: string;
  readonly what: string;
  /** The file with our entries; the same text when they are already there. */
  readonly add: (text: string) => string;
}

function onPath(program: string): boolean {
  return (process.env.PATH ?? "")
    .split(path.delimiter)
    .some((dir) => dir !== "" && fs.existsSync(path.join(dir, program)));
}

function hookFile(text: string, events: typeof HOOKS, suffix: string): string {
  const run = launcher()
    .map((part) => JSON.stringify(part))
    .join(" ");
  for (const [event, sub, timeout] of events) {
    const command = `${run} hook ${sub}${suffix} --user`;
    const entry = { hooks: [{ type: "command", command, timeout }] };
    const there = (JSON.parse(text) as { hooks?: Record<string, unknown[]> }).hooks?.[event];
    if (Array.isArray(there) && there.some((e) => JSON.stringify(e) === JSON.stringify(entry))) {
      continue;
    }
    // A launcher that moved leaves no second entry behind.
    text = removeJson(text, ["hooks", event], ourEntry);
    text = addJson(text, ["hooks", event], entry, true);
  }
  return text;
}

/** Our entries out, and then any list or object that only ever held them. */
function unhook(text: string): string {
  for (const [event] of HOOKS) {
    const changed = removeJson(text, ["hooks", event], ourEntry);
    if (changed !== text) {
      text = removeMember(changed, ["hooks", event], (v) => Array.isArray(v) && v.length === 0);
    }
  }
  return removeMember(text, ["hooks"], (v) => Object.keys(v as object).length === 0);
}

function tomlAdd(text: string): string {
  if (text.split("\n").some((line) => line.trim() === TABLE)) return text;
  // Not a TOML parser: these are the forms after which a new table would break the file.
  const unclosed = ['"""', "'''"].some((q) => (text.split(q).length - 1) % 2 === 1);
  if (
    unclosed ||
    /^\s*mcp_servers\s*=|^\s*(?:mcp_servers\.)?["']?cocurrent-pilot["']?\s*[.=]/m.test(text)
  ) {
    throw new Error("its mcp_servers are written in a way a new table cannot be added to");
  }
  const [command, ...args] = [...launcher(), "mcp"];
  const gap = text === "" ? "" : text.endsWith("\n") ? "\n" : "\n\n";
  return `${text}${gap}${TABLE}\ncommand = ${JSON.stringify(command)}\nargs = ${JSON.stringify(args)}\n`;
}

/** Our table out, up to the next table header, with the blank line before it. */
function tomlRemove(text: string): string {
  const lines = text.split("\n");
  const at = lines.findIndex((line) => line.trim() === TABLE);
  if (at === -1) return text;
  let end = at + 1;
  while (end < lines.length && !/^\s*\[/.test(lines[end] as string)) end += 1;
  const from = at > 0 && lines[at - 1]?.trim() === "" ? at - 1 : at;
  // At the end of the file the last, empty, piece keeps the newline.
  const rest = end === lines.length ? [""] : ["", ...lines.slice(end)];
  return [...lines.slice(0, from), ...rest].join("\n");
}

const removeServer = (text: string): string =>
  removeMember(
    removeMember(text, ["mcpServers", NAME]),
    ["mcpServers"],
    (v) => Object.keys(v as object).length === 0,
  );

const REMOVE: Readonly<Record<string, (text: string) => string>> = {
  "settings.json": unhook,
  "hooks.json": unhook,
  ".claude.json": removeServer,
  "config.toml": tomlRemove,
};

function targets(): Target[] {
  const home = os.homedir();
  const found: Target[] = [];
  const claudeHome = process.env.CLAUDE_CONFIG_DIR;
  const claude = claudeHome || path.join(home, ".claude");
  const claudeJson = path.join(claudeHome || home, ".claude.json");
  if (fs.existsSync(claude) || fs.existsSync(claudeJson) || onPath("claude")) {
    const [command, ...args] = [...launcher(), "mcp"];
    found.push(
      {
        client: "claude",
        file: path.join(claude, "settings.json"),
        what: "4 hooks",
        add: (text) => hookFile(text, HOOKS, ""),
      },
      {
        client: "claude",
        file: claudeJson,
        what: "the Cocurrent tools (MCP server)",
        add: (text) => addJson(text, ["mcpServers", NAME], { type: "stdio", command, args }, false),
      },
    );
  }
  const codex = process.env.CODEX_HOME || path.join(home, ".codex");
  if (fs.existsSync(codex) || onPath("codex")) {
    found.push(
      {
        client: "codex",
        file: path.join(codex, "hooks.json"),
        what: "3 hooks (Codex asks you to trust them)",
        add: (text) => hookFile(text, HOOKS.slice(0, 3), " --client codex"),
      },
      {
        client: "codex",
        file: path.join(codex, "config.toml"),
        what: "the Cocurrent tools (MCP server)",
        add: tomlAdd,
      },
    );
  }
  return found;
}

export interface Change {
  readonly file: string;
  readonly what: string;
  readonly before: string | null;
  readonly after: string;
  readonly client: "claude" | "codex";
}

const read = (file: string): string | null =>
  fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;

/** What setup would write. Refuses, with nothing written, if any one file cannot be added to. */
export function plan(): Change[] {
  const changes: Change[] = [];
  for (const { file, what, add, client } of targets()) {
    try {
      const before = read(file);
      const json = file.endsWith(".json");
      const start = before ?? (json ? "{}\n" : "");
      if (json) JSON.parse(start);
      const after = add(start);
      if (after !== start || (before === null && after !== "")) {
        if (json) JSON.parse(after);
        changes.push({ file, what, before, after, client });
      }
    } catch (cause) {
      throw new PilotRefusal(
        "CLIENT_SETTINGS",
        `${file} cannot be added to safely (${(cause as Error).message}), so nothing was changed. ` +
          "Fix that file, then run `cocurrent setup`",
      );
    }
  }
  return changes;
}

interface Record_ {
  readonly file: string;
  readonly client: "claude" | "codex";
  /** The copy of what was there before; null when the file did not exist. */
  readonly copy: string | null;
  /** What the file held after our last write; null once somebody else changed it too. */
  readonly written: string | null;
}

const stateFile = () => path.join(pilotHome(), "client-setup.json");
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

function records(): Record_[] {
  const text = read(stateFile());
  return text === null ? [] : (JSON.parse(text) as Record_[]);
}

/** Replace a file's content without replacing a link or widening who may read it. */
function writeKeeping(file: string, text: string): void {
  const target = fs.existsSync(file) ? fs.realpathSync(file) : file;
  const mode = fs.existsSync(target) ? fs.statSync(target).mode & 0o777 : 0o600;
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const next = `${target}.cocurrent-new`;
  fs.writeFileSync(next, text, { mode });
  fs.chmodSync(next, mode);
  fs.renameSync(next, target);
}

export function apply(changes: readonly Change[]): void {
  const state = records();
  for (const { file, before, after, client } of changes) {
    const at = state.findIndex((r) => r.file === file);
    const known = state[at];
    let copy = known?.copy ?? null;
    if (known === undefined && before !== null) {
      copy = path.join(pilotHome(), "client-backups", sha(file).slice(0, 32));
      writeSecretFile(copy, before);
    }
    const ours = known === undefined || (before !== null && sha(before) === known.written);
    const record = { file, client, copy, written: ours ? sha(after) : null };
    if (known === undefined) state.push(record);
    else state[at] = record;
    // The record is kept first: an interrupted write can still be undone.
    writeSecretFile(stateFile(), JSON.stringify(state, null, 2));
    writeKeeping(file, after);
  }
}

/** Whether this computer's user settings still hold everything setup writes for the client. */
export function userLevelInstalled(client: "claude" | "codex"): boolean {
  try {
    return records().some((r) => r.client === client) && !plan().some((c) => c.client === client);
  } catch {
    return false;
  }
}

/** Undo every write; the files that could not be undone are named. */
export function revert(): string[] {
  const failed: string[] = [];
  for (const { file, copy, written } of records()) {
    try {
      const now = read(file);
      if (now === null) continue;
      if (sha(now) === written) {
        // Bytes, not text: the copy goes back exactly.
        if (copy === null) fs.rmSync(file);
        else writeKeeping(file, fs.readFileSync(copy, "utf8"));
        continue;
      }
      // By name, not by where this shell's settings point: they may differ from setup's.
      const remove =
        REMOVE[path.basename(file)] ?? (file.endsWith("claude.json") ? removeServer : null);
      if (remove === null) throw new Error("unknown file");
      if (file.endsWith(".json")) JSON.parse(now);
      writeKeeping(file, remove(now));
    } catch {
      failed.push(file);
    }
  }
  if (failed.length === 0) {
    fs.rmSync(stateFile(), { force: true });
    fs.rmSync(path.join(pilotHome(), "client-backups"), { recursive: true, force: true });
  }
  return failed;
}
