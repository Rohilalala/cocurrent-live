/**
 * `join`: a person, at a terminal, lets this folder send its work to a server. Also `setup` and
 * `uninstall` for the user-level client settings, and the one line a session is told about a
 * repository's settings file. Nothing here reaches the network before the yes: the pairing that
 * follows it is the first request.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { apply, plan, revert, userLevelInstalled, type Change } from "./client-setup.js";
import { gitFolder, repositoryTop } from "./git-folder.js";
import {
  PilotRefusal,
  bindingForWorkspace,
  canonicalRoot,
  canonicalServerOrigin,
  readBindings,
  writeBindings,
  type PilotBinding,
} from "./pilot-client.js";
import { SETTINGS_FILE, readSettingsFile, type ProjectSettings } from "./settings-file.js";

/** How a person types this: by name when the link is on their PATH, else the full path. */
export function typed(): string {
  const installed = process.env.COCURRENT_LAUNCHER;
  const found = (process.env.PATH ?? "")
    .split(path.delimiter)
    .some((dir) => dir !== "" && fs.existsSync(path.join(dir, "cocurrent")));
  return found || !installed ? "cocurrent" : installed;
}

const out = (line: string) => void process.stdout.write(`${line}\n`);

/**
 * Ask on the terminal itself, never on stdin: a hook, a pipe or an agent's shell has no terminal,
 * and a script piped into `sh` still leaves one here. Null when there is none.
 */
export function askTerminal(question: string): string | null {
  let fd: number;
  try {
    fd = fs.openSync("/dev/tty", "r+");
  } catch {
    return null;
  }
  try {
    fs.writeSync(fd, question);
    const byte = Buffer.alloc(1);
    let line = "";
    while (line.length < 300 && fs.readSync(fd, byte, 0, 1, null) === 1 && byte[0] !== 10) {
      line += byte.toString("latin1");
    }
    return line.trim();
  } finally {
    fs.closeSync(fd);
  }
}

const NO_TERMINAL = "needs a person at a terminal, so nothing was changed. Run it there yourself.";

function showChanges(changes: readonly Change[]): void {
  out("Cocurrent is added to your own client settings. Nothing else in them changes, a copy is");
  out("kept, and `cocurrent uninstall` takes it out again:");
  for (const change of changes) out(`  ${change.file}   ${change.what}`);
  out("");
}

export function commandSetup(): number {
  const changes = plan();
  if (changes.length === 0) {
    out(
      "Your Claude Code and Codex settings already hold what Cocurrent needs (or neither is here).",
    );
    return 0;
  }
  showChanges(changes);
  const answer = askTerminal("Add it? [y/N] ");
  if (answer === null) {
    out(`setup ${NO_TERMINAL}`);
    return 1;
  }
  if (!/^y(es)?$/i.test(answer)) {
    out("Nothing was changed.");
    return 1;
  }
  apply(changes);
  out("Added. Restart Claude Code or Codex to pick it up.");
  return 0;
}

export function commandUninstall(): number {
  const failed = revert();
  // Connections made with `join` go; folders paired the old way are left as they were.
  const joined = readBindings().filter((b) => b.joined === true);
  for (const binding of joined) {
    fs.rmSync(binding.credentialFile, { force: true });
    fs.rmSync(`${binding.credentialFile}.origin`, { force: true });
  }
  writeBindings(readBindings().filter((b) => b.joined !== true));
  for (const file of failed)
    out(`Could not undo ${file}: remove the cocurrent-pilot entries by hand.`);
  if (failed.length > 0) return 1;

  const installed = path.join(os.homedir(), ".cocurrent");
  if ((process.env.COCURRENT_LAUNCHER ?? "").startsWith(`${installed}${path.sep}`)) {
    for (const name of ["cocurrent", "cocurrent-pilot"]) {
      const link = path.join(os.homedir(), ".local", "bin", name);
      try {
        if (fs.readlinkSync(link).startsWith(installed)) fs.rmSync(link);
      } catch {
        /* no link of ours */
      }
    }
    fs.rmSync(installed, { recursive: true, force: true });
  }
  out("Cocurrent is removed from your client settings.");
  if (joined.length > 0) {
    out("These devices still exist on their servers; revoke them in each dashboard under Devices:");
    for (const b of joined) out(`  ${b.deviceName} on ${b.origin}`);
  }
  return 0;
}

function flag(argv: readonly string[], name: string): string | undefined {
  const at = argv.indexOf(`--${name}`);
  return at === -1 ? undefined : argv[at + 1];
}

/** What `join` asks the pairing code to do once a person has said yes. */
export type Pair = (connection: {
  origin: string;
  project: string;
  workspace: string;
  commonDir: string;
}) => Promise<number>;

export async function commandJoin(argv: readonly string[], pair: Pair): Promise<number> {
  const cwd = canonicalRoot(flag(argv, "workspace") ?? process.cwd());
  const git = gitFolder(cwd);
  if (git === null) {
    out("This folder is not a Git repository (or is one in a way Cocurrent does not accept), so");
    out("Cocurrent cannot see what changes in it. Run join inside your project's clone.");
    return 1;
  }
  const workspace = git.top;
  const bound = bindingForWorkspace(workspace);
  const typedServer = flag(argv, "server");

  let file: ProjectSettings | null;
  try {
    file = readSettingsFile(workspace);
  } catch (cause) {
    if (bound === null) throw cause;
    file = null;
  }
  const server = typedServer === undefined ? file?.server : canonicalServerOrigin(typedServer);
  const project = flag(argv, "project") ?? file?.project ?? bound?.projectId;
  const moving =
    bound !== null &&
    server !== undefined &&
    (server !== bound.origin || project !== bound.projectId);

  if (bound !== null && !moving) {
    out(`This folder is already connected to ${bound.origin}. Nothing to do.`);
    return 0;
  }
  if (server === undefined || project === undefined) {
    throw new PilotRefusal(
      "NO_SETTINGS_FILE",
      `this repository has no ${SETTINGS_FILE}. Ask your project's lead for the server address and ` +
        "project id, then run: cocurrent join --server <address> --project <id>",
    );
  }

  out("Connect this folder to Cocurrent");
  out("");
  out(`  Server:  ${server}`);
  out(`  Project: ${project}`);
  out(`  Folder:  ${workspace}`);
  if (moving) out(`  Now connected to: ${bound.origin} (project ${bound.projectId})`);
  out("");
  out("Sent to that server from this folder, once Cocurrent watches it:");
  out("  files you changed, and new files Git does not ignore.");
  out(
    "  Never sent: ignored files, .env files, key and password files. While a changed file holds",
  );
  out("  a key Cocurrent recognises, nothing is sent. It cannot recognise every secret.");
  out(
    "Who sees your work: the members of the project. Whoever runs the server can read all of it.",
  );
  out("");
  const changes = plan();
  if (changes.length > 0) showChanges(changes);

  const host = new URL(server).hostname;
  const known = readBindings().some((b) => b.origin === server);
  const answer = askTerminal(
    known ? "Connect? [y/N] " : `New server on this computer. Type its name to connect (${host}): `,
  );
  if (answer === null) {
    out(`join ${NO_TERMINAL}`);
    return 1;
  }
  if (known ? !/^y(es)?$/i.test(answer) : answer.toLowerCase() !== host) {
    out("Not connected. Nothing was sent or changed.");
    return 1;
  }

  const paired = await pair({ origin: server, project, workspace, commonDir: git.common });
  if (paired !== 0) return paired;
  apply(changes);
  out("");
  out(
    userLevelInstalled("claude") || userLevelInstalled("codex")
      ? "Connected. Restart Claude Code or Codex in this folder."
      : `Connected. Neither Claude Code nor Codex was found here; after installing one, run: ${typed()} setup`,
  );
  const off = hooksSwitchedOff(workspace);
  if (off !== "") out(hooksOffLine(off));
  out("Two things are still by hand in this version:");
  out("  1. ask your agent to join the Cocurrent room");
  out(`  2. then, in a second terminal here: ${typed()} companion`);
  return 0;
}

/** The project file that switches off every hook, ours included, or "". */
export function hooksSwitchedOff(dir: string): string {
  for (const name of ["settings.local.json", "settings.json"]) {
    const file = path.join(repositoryTop(dir) ?? dir, ".claude", name);
    try {
      const value = (JSON.parse(fs.readFileSync(file, "utf8")) as { disableAllHooks?: unknown })
        .disableAllHooks;
      // The more local file decides.
      if (typeof value === "boolean") return value ? file : "";
    } catch {
      /* not there, or not ours to judge */
    }
  }
  return "";
}

export const hooksOffLine = (file: string): string =>
  `WARNING: ${file} switches off all Claude Code hooks, so Cocurrent cannot protect sessions here.`;

/**
 * What the repository's settings file means for a session here: why this folder is not protected
 * (`off`, a reason of `protectionOff`, with the server it names), or, for a connected folder, a
 * line to add when the file says something else than what the person accepted.
 */
export function folderSettings(
  dir: string,
  binding: PilotBinding | null,
): { off: "" | "NOT_CONNECTED" | "BAD_SETTINGS_FILE"; server: string; note: string } {
  const quiet = { off: "" as const, server: "", note: "" };
  let file: ProjectSettings | null;
  try {
    file = readSettingsFile(dir);
  } catch (cause) {
    return binding === null
      ? { ...quiet, off: "BAD_SETTINGS_FILE" }
      : {
          ...quiet,
          note: `Cocurrent: ${(cause as Error).message}. This folder stays connected to ${binding.origin}.`,
        };
  }
  if (file === null) return quiet;
  if (binding === null) return { ...quiet, off: "NOT_CONNECTED", server: file.server };
  if (file.server === binding.origin && file.project === binding.projectId) return quiet;
  return {
    ...quiet,
    note:
      `Cocurrent: ${SETTINGS_FILE} here now names ${file.server} (project ${file.project}). It is not ` +
      `used: this folder stays connected to ${binding.origin}. To change that, run yourself: ${typed()} join`,
  };
}
