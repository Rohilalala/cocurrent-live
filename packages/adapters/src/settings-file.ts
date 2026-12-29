/**
 * What a folder says about itself, read with plain file reads only: no Git command is run in a
 * folder nobody has accepted yet, and nothing here reaches the network.
 *
 * `.cocurrent.json` at the repository root is written by whoever wrote the repository. It names a
 * server and a project and can do nothing else; an accepted connection lives outside the
 * repository (bindings.json), so this file alone never makes anything be sent.
 */
import fs from "node:fs";
import path from "node:path";

import { gitFolder, real } from "./git-folder.js";
import { PilotRefusal, canonicalServerOrigin } from "./pilot-client.js";

export const SETTINGS_FILE = ".cocurrent.json";
const MAX_BYTES = 1024;
const PROJECT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface ProjectSettings {
  readonly server: string;
  readonly project: string;
}

const refused = (why: string): PilotRefusal =>
  new PilotRefusal("BAD_SETTINGS_FILE", `${SETTINGS_FILE} ${why}, so none of it is used`);

/** The repository's settings file, null where there is none, and a refusal for anything odd. */
export function readSettingsFile(dir: string): ProjectSettings | null {
  const file = path.join(gitFolder(dir)?.top ?? real(dir), SETTINGS_FILE);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(file);
  } catch {
    return null;
  }
  if (!stat.isFile()) throw refused("is not a plain file");
  if (stat.size > MAX_BYTES) throw refused("is larger than 1 KB");
  let value: unknown;
  try {
    value = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    throw refused("is not valid JSON");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw refused("is not an object");
  }
  const { version, server, project, ...rest } = value as Record<string, unknown>;
  if (Object.keys(rest).length > 0) throw refused("holds something other than version, server and project");
  if (version !== 1) throw refused('must say "version": 1');
  if (typeof project !== "string" || !PROJECT_ID.test(project)) throw refused("names no project id");
  if (typeof server !== "string") throw refused("names no server");
  try {
    return { server: canonicalServerOrigin(server), project: project.toLowerCase() };
  } catch (cause) {
    throw refused(`names a server that cannot be used (${(cause as Error).message})`);
  }
}
