/**
 * The host side of a trusted folder that has a `check.json` (check-harness.mjs says what it is for):
 * whether it can be run, and the project laid out once as the check will see it, which is then
 * mounted read-only with a tmpfs on each folder the check may write.
 */
import { lstatSync, mkdirSync } from 'node:fs';
import { join, posix } from 'node:path';
import { comparePathsByCodePoint, entriesOf } from '../proof/assembly.mjs';
import { git, gitText } from '../proof/git.mjs';
import { isSafeTreePath } from './materialize-tree.ts';
import { stageBoundary } from './cooperative.ts';

export interface CheckFile {
  readonly candidate: readonly string[];
  readonly writable: readonly string[];
  /** Every `writable` and `produces` folder, each once. */
  readonly folders: readonly string[];
  readonly produces: readonly string[];
  /** The `produces` folders whose programs may be run. */
  readonly runnable: readonly string[];
  /** Saved files and folders the operator says need no checking. */
  readonly ignored: readonly string[];
}

/** Folders the check may write, all in all. Each is a mount. */
const MAX_FOLDERS = 32;
const PROOFS = ['minPassed', 'produces', 'exitCodeIsEnough'];

const only = (value: unknown, keys: readonly string[]): value is Record<string, unknown> => typeof value === 'object'
  && value !== null && !Array.isArray(value) && Object.keys(value).every((key) => keys.includes(key));
const paths = (value: unknown): value is string[] => Array.isArray(value) && value.every(isSafeTreePath);
/** A colon would end the path where Docker reads it. */
const folders = (value: unknown): value is string[] => paths(value) && value.every((path) => !/[:\p{Cc}]/u.test(path));
/** Whether `path` is `folder` or lies inside it. */
const within = (path: string, folder: string): boolean => path === folder || path.startsWith(`${folder}/`);
/** Dependencies and package.json never come from the saved work, wherever they were saved. */
const neverTaken = (path: string): boolean =>
  path.split('/').some((part) => part === 'node_modules' || part === 'package.json');

/** What is wrong with one folder the check may write, or null. */
function misplaced(folder: string, produced: boolean, candidate: string[], guarded: readonly string[]): string | null {
  const held = guarded.find((path) => within(path, folder) || within(folder, path));
  if (held !== undefined) return `${folder} may not be, hold or lie inside the protected ${held}`;
  const taken = candidate.find((path) => within(path, folder) || (!produced && within(folder, path)));
  if (taken !== undefined) {
    return produced ? `${folder} may not be or hold the candidate path ${taken}`
      : `${folder} has to lie outside the candidate path ${taken}; generated code is named under \`produces\``;
  }
  // An import finds what stands in a node_modules folder; only a cache, `.name`, may be written there.
  const parts = folder.split('/');
  return parts.some((part, i) => part.toLowerCase() === 'node_modules' && !parts[i + 1]?.startsWith('.'))
    ? `${folder} would let a package be planted; name a cache such as node_modules/.cache` : null;
}

/**
 * `content` as a check.json, or what is wrong with it in the words of whoever writes it.
 * `guarded` are the paths the protected files have in the project.
 */
export function readCheckFile(content: string, guarded: readonly string[]): CheckFile | string {
  let check: unknown;
  try {
    check = JSON.parse(content);
  } catch {
    return 'it is not JSON';
  }
  if (!only(check, ['candidate', 'ignored', 'writable', 'runnable', 'commands'])) {
    return 'it is an object with `candidate`, `ignored`, `writable`, `runnable` and `commands` and nothing else';
  }
  const { candidate, commands, writable = [], runnable = [], ignored = [] } = check;
  if (!paths(candidate) || candidate.length === 0) {
    return '`candidate` is a list of the paths to take from the saved work, such as ["src"]';
  }
  if (!paths(ignored)) return '`ignored` is a list of files and folders such as ["README.md", "docs"]';
  for (const path of ignored) {
    const holds = candidate.find((taken) => within(taken, path));
    if (holds !== undefined) return `\`ignored\`: ${path} may not be or hold the candidate path ${holds}`;
    const around = candidate.find((taken) => within(path, taken));
    if (around !== undefined && !neverTaken(path)) {
      return `\`ignored\`: ${path} lies inside the candidate path ${around}, which is checked; `
        + 'only a package.json or node_modules there can be ignored';
    }
  }
  if (!folders(writable)) return '`writable` is a list of folders such as ["node_modules/.cache"]';
  if (!folders(runnable)) return '`runnable` is a list of folders under `produces` such as ["target"]';
  if (!Array.isArray(commands) || commands.length === 0) return '`commands` is a list of at least one command';
  const produced: string[] = [];
  for (const [index, command] of commands.entries()) {
    const at = `command ${index + 1}`;
    if (!only(command, ['name', 'run', ...PROOFS])) return `${at} holds only name, run and one of ${PROOFS.join(', ')}`;
    if (typeof command.name !== 'string' || command.name === '') return `${at} needs a name`;
    const run = command.run;
    if (!Array.isArray(run) || run.length === 0 || run.some((a) => typeof a !== 'string')) {
      return `${at}: \`run\` is a list of the program and its arguments, each as text`;
    }
    const [proof, second] = PROOFS.filter((key) => Object.hasOwn(command, key));
    if (proof === undefined || second !== undefined) return `${at} needs exactly one of ${PROOFS.join(', ')}`;
    const least = command.minPassed;
    if (proof === 'minPassed' && !(Number.isSafeInteger(least) && (least as number) >= 1)) {
      return `${at}: \`minPassed\` is a whole number, 1 or more`;
    }
    if (proof === 'produces') {
      if (!folders(command.produces) || command.produces.length === 0) {
        return `${at}: \`produces\` is a list of folders such as ["dist"]`;
      }
      produced.push(...command.produces);
    }
    if (proof === 'exitCodeIsEnough' && command.exitCodeIsEnough !== true) return `${at}: \`exitCodeIsEnough\` is true or left out`;
  }
  for (const [kind, list] of [['produces', produced], ['writable', writable]] as const) {
    for (const folder of list) {
      const why = misplaced(folder, kind === 'produces', candidate, guarded);
      if (why !== null) return `\`${kind}\`: ${why}`;
    }
  }
  const emptied = writable.find((folder) => produced.includes(folder));
  if (emptied !== undefined) return `${emptied} is under \`writable\` and \`produces\`; it can be only one of them`;
  const unbuilt = runnable.find((folder) => !produced.includes(folder));
  if (unbuilt !== undefined) {
    return `\`runnable\`: ${unbuilt} is not under \`produces\`; only a folder a command builds into may run programs`;
  }
  const all = [...new Set([...produced, ...writable])];
  for (const folder of all) {
    const around = all.find((other) => other !== folder && within(folder, other));
    if (around !== undefined) return `${folder} lies inside ${around}; name only one of the two`;
  }
  if (all.length > MAX_FOLDERS) return `\`produces\` and \`writable\` name at most ${MAX_FOLDERS} folders in all`;
  return { candidate, writable, folders: all, produces: produced, runnable, ignored };
}

export class LayoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LayoutError';
  }
}

/** Saved paths, at most 20 of them named, each with the sessions that saved it. */
export interface PathList {
  readonly paths: readonly {
    readonly path: string;
    readonly sessions: readonly string[];
    /** Why the companion could not send it (Snapshot `unsupported`); absent for any other. */
    readonly why?: string;
  }[];
  /** How many there are, named or not. */
  readonly count: number;
}

/** What a run did not take from the saved work. */
export interface Unchecked {
  /** Saved, changed or deleted by a participant and neither checked nor said to need no check. */
  readonly leftOut?: PathList;
  /**
   * Saved by a participant where the operator has a protected file, or in a folder the check builds
   * into: that file or the build's output was used instead.
   */
  readonly replaced?: PathList;
}

/** A path and every folder above it. */
function* lineage(path: string): Generator<string, void, undefined> {
  for (let at = path; at !== '.'; at = posix.dirname(at)) yield at;
}

/** A path as its UTF-8 bytes, each kept as it is. */
const bytes = (path: string): string => Buffer.from(path, 'utf8').toString('latin1');

/** Where one path of the saved work goes. */
export type Fate =
  /** Under `candidate`, in the project as it was saved. */
  | 'taken'
  /** The operator's protected file stands at this path. */
  | 'replaced'
  /** Inside a folder the check builds itself; said to be replaced. */
  | 'built'
  | 'ignored'
  | 'left out';

/**
 * The one decision, per path, for what is laid out and for what is said about it. `name` is a path
 * as `bytes` gives it.
 */
export function fateOf(check: CheckFile, guarded: readonly string[]): (name: string) => Fate {
  const named = (spelled: readonly string[]): Set<string> => new Set(spelled.map(bytes));
  const candidate = named(check.candidate);
  const produces = named(check.produces);
  const ignored = named(check.ignored);
  const files = named(guarded);
  // Where a folder has to be, so that no saved file can: above a protected file, and at or above a
  // folder the check writes.
  const unfillable = new Set([...[...files].flatMap((path) => [...lineage(path)].slice(1)),
    ...[...named(check.folders)].flatMap((path) => [...lineage(path)])]);
  return (name) => {
    const way = [...lineage(name)];
    const around = way.slice(1);
    if (files.has(name)) return 'replaced';
    if (around.some((at) => produces.has(at))) return way.some((at) => ignored.has(at)) ? 'ignored' : 'built';
    if (way.some((at) => candidate.has(at)) && !neverTaken(name) && !unfillable.has(name)
        && !around.some((at) => files.has(at))) return 'taken';
    return way.some((at) => ignored.has(at)) ? 'ignored' : 'left out';
  };
}

/** A path of the saved work and whose it is. */
export interface Saved {
  readonly path: string;
  readonly sessionId: string;
  /** Set for a file the save went without: its version was not sent. */
  readonly why?: string;
}

/** Paths named in a list. */
const NAMED = 20;

/** What to say of the saved work: the paths left out and the ones replaced, as `fate` decided. */
export function unchecked(
  fate: (name: string) => Fate, saved: Iterable<Saved>, unnamed = 0,
): Unchecked {
  const found = { 'left out': new Map<string, Set<string>>(), replaced: new Map<string, Set<string>>() };
  const reasons = new Map<string, string>();
  for (const { path, sessionId, why } of saved) {
    const fated = fate(bytes(path));
    // The build empties its folder, so a file saved there was replaced by the check's own output.
    // A file that was not sent cannot have been taken.
    const where = fated === 'built' ? 'replaced' : fated === 'taken' && why !== undefined ? 'left out' : fated;
    if (where !== 'left out' && where !== 'replaced') continue;
    found[where].set(path, (found[where].get(path) ?? new Set()).add(sessionId));
    if (why !== undefined) reasons.set(path, why);
  }
  const list = (named: Map<string, Set<string>>, more = 0): PathList => ({
    // What could not be sent comes first: it is what somebody can act on.
    paths: [...named.keys()].toSorted(comparePathsByCodePoint)
      .toSorted((a, b) => Number(reasons.has(b)) - Number(reasons.has(a))).slice(0, NAMED)
      .map((path) => ({ path, sessions: [...named.get(path) as Set<string>].toSorted(),
        ...(reasons.has(path) && { why: reasons.get(path) as string }) })),
    count: named.size + more,
  });
  return {
    // Files a save does not even name cannot be said to need no check.
    ...((found['left out'].size > 0 || unnamed > 0) && { leftOut: list(found['left out'], unnamed) }),
    ...(found.replaced.size > 0 && { replaced: list(found.replaced) }),
  };
}

/** Files hashed by one call. */
const HASH_BATCH = 256;

/**
 * The project as the check sees it, as a tree in the private store: of the assembled `tree` what
 * `fateOf` takes, then the protected files. With it, what is to be said of the `saved` paths.
 */
export async function layOut(
  { store, tree, check, guarded, saved, unsent = [], unnamed = 0, indexFile, signal }: {
    store: string; tree: string; check: CheckFile; indexFile: string; signal?: AbortSignal;
    guarded: readonly { path: string; source: string }[]; saved: readonly Saved[];
    /** Files the saves went without, and how many of them no save names. */
    unsent?: readonly Saved[]; unnamed?: number;
  },
): Promise<{ tree: string; notChecked: Unchecked }> {
  // Names are compared by their bytes, so none is renamed on the way.
  const fate = fateOf(check, guarded.map((file) => file.path));
  const candidate = new Set(check.candidate.map(bytes));
  const assembled = entriesOf(store, tree, () => {}) as Map<string, string>;
  const wanted = new Map<string, string>();
  const found = new Set<string>();
  for (const [name, value] of assembled) {
    for (const at of lineage(name)) if (candidate.has(at)) found.add(at);
    if (fate(name) === 'taken') wanted.set(name, value);
  }
  const missing = check.candidate.find((path) => !found.has(bytes(path)));
  if (missing !== undefined) {
    throw new LayoutError(`the project holds nothing at ${missing}, which check.json names under \`candidate\`; `
      + 'the operator needs to correct check.json, or whoever removed it needs to put it back');
  }
  for (let from = 0; from < guarded.length; from += HASH_BATCH) {
    await stageBoundary(signal, 'layout');
    const batch = guarded.slice(from, from + HASH_BATCH);
    const oids = gitText(store, ['hash-object', '-w', '--no-filters', '--', ...batch.map((f) => f.source)]).split('\n');
    for (const [index, file] of batch.entries()) {
      const mode = (lstatSync(file.source).mode & 0o111) !== 0 ? '100755' : '100644';
      wanted.set(bytes(file.path), `${mode} ${oids[index]}`);
    }
  }
  await stageBoundary(signal, 'layout');
  git(store, ['read-tree', '--empty'], { indexFile });
  const records = [...wanted].map(([name, value]) => {
    const [mode, oid] = value.split(' ');
    return Buffer.from(`${mode} ${oid} 0\t${name}\0`, 'latin1');
  });
  git(store, ['update-index', '-z', '--index-info'], { indexFile, input: Buffer.concat(records) });
  await stageBoundary(signal, 'layout');
  const laid = gitText(store, ['write-tree'], { indexFile });
  // Git can leave a name out, or give a file up for a folder, and still exit 0.
  const held = entriesOf(store, laid, () => {}) as Map<string, string>;
  const lost = [...wanted].find(([name, value]) => held.get(name) !== value)?.[0]
    ?? [...held.keys()].find((name) => !wanted.has(name));
  if (lost !== undefined) {
    throw new LayoutError(`${Buffer.from(lost, 'latin1').toString('utf8')} is a name Git cannot store, `
      + 'or one that is also used as a folder; whoever added it needs to rename it');
  }
  // The same for what was saved: a taken path is there as it was assembled, or gone if it was
  // deleted, and no other one is there except as the operator's file.
  const differs = saved.find(({ path }) => {
    const where = fate(bytes(path));
    return where !== 'replaced' && held.get(bytes(path)) !== (where === 'taken' ? assembled.get(bytes(path)) : undefined);
  });
  if (differs !== undefined) {
    throw new LayoutError(`${differs.path} did not come out as it was to be checked; the operator needs to look at the server`);
  }
  return { tree: laid, notChecked: unchecked(fate, [...saved, ...unsent], unnamed) };
}

/** Folders looked at between yields. */
const LOOK_BATCH = 512;

/**
 * Make the folders the check writes, empty, in the written project: a read-only mount cannot grow
 * them. Then ask the disk, which may take two spellings for one name, whether it finds a
 * package.json or node_modules that the project does not hold by exactly that name.
 */
export async function makeFolders(
  destination: string, files: readonly { path: string }[], written: readonly string[], signal?: AbortSignal,
): Promise<void> {
  const held = new Set(files.flatMap((file) => [...lineage(file.path)]));
  const exists = (path: string): boolean => {
    try {
      return lstatSync(join(destination, path), { throwIfNoEntry: false }) !== undefined;
    } catch {
      return false; // below a file
    }
  };
  const refuse = (path: string): never => {
    throw new LayoutError(`${path} is the same name on this server's disk as another one in the project, `
      + 'spelled differently; whoever added it needs to rename it');
  };
  for (const folder of written) {
    for (const path of [...lineage(folder)].toReversed()) {
      if (held.has(path)) continue;
      if (exists(path)) refuse(path);
      mkdirSync(join(destination, path));
      held.add(path);
    }
  }
  const parents = new Set(['.', ...[...held].map((path) => posix.dirname(path))]);
  let looked = 0;
  for (const parent of parents) {
    if ((looked += 1) % LOOK_BATCH === 0) await stageBoundary(signal, 'layout');
    for (const name of ['package.json', 'node_modules']) {
      const path = posix.join(parent, name);
      if (!held.has(path) && exists(path)) refuse(path);
    }
  }
}
