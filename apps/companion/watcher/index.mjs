// The single place that chooses the real event source: `chokidar`, or on macOS the built-in
// recursive `fs.watch`.
//
// Kept separate from adapter.mjs so the adapter itself has no import-time
// dependency: the dependency-free proof suite can load and reason about the
// adapter, and a test can inject a double, without chokidar being installed.
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, watch, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { createWorktreeWatcher } from './adapter.mjs';

export { createIgnorePredicate, createWorktreeWatcher, DEFAULT_AWAIT_WRITE_FINISH, WATCHER_STATES }
  from './adapter.mjs';

/**
 * The macOS event source, shaped like the part of chokidar the adapter uses. chokidar 5 has no
 * FSEvents backend and holds one descriptor per watched file, and past about 10,000 macOS refuses
 * to spawn git. A recursive `fs.watch` is FSEvents: a few descriptors for any tree.
 *
 * Its events say only that something under the name changed (a file, a directory, or a change made
 * just before the watch began), so each is a `change` hint for one more full capture. No name, or
 * the root's own basename (how an event on the root arrives), is a `rescan`.
 *
 * `fs.watch` returns BEFORE its stream runs, and a save in between is lost without an event. libuv
 * puts all of a process's watches on one stream, so `ready` waits until a second watch, on a private
 * probe directory and added after the root's, reports a write: the stream that covers the root is
 * then running. That watch stays open until `close`, because closing it restarts the stream.
 *
 * The last argument is for tests only.
 */
export function watchRecursive(root, { ignored }, { fsWatch = watch, startMs = 10_000 } = {}) {
  const source = new EventEmitter();
  const handles = [];
  let probeDir = null;
  let probing = null;
  let started = false;
  let closed = false;
  const dropProbe = () => {
    clearInterval(probing);
    // `force` still throws on EACCES, and this runs inside an fs.watch callback. A directory left
    // in the temp folder is harmless.
    try {
      if (probeDir !== null) rmSync(probeDir, { recursive: true, force: true });
    } catch { /* left behind */ }
  };
  // As with chokidar, a failure to watch is an `error` followed by `ready`.
  const ready = (failure) => {
    if (closed || started) return;
    started = true;
    dropProbe();
    if (failure) source.emit('error', failure);
    source.emit('ready');
  };
  const open = (dir, listener) => {
    const handle = fsWatch(dir, { recursive: true }, listener);
    handle.on('error', (error) => { if (!closed) source.emit('error', error); });
    handles.push(handle);
  };
  try {
    open(root, (_type, name) => {
      if (closed) return;
      if (name === null || name === path.basename(root)) { source.emit('rescan'); return; }
      const absolute = path.join(root, name);
      if (!ignored(absolute)) source.emit('change', absolute);
    });
    probeDir = mkdtempSync(path.join(tmpdir(), 'cocurrent-watch-'));
    open(probeDir, () => ready());
    const probe = path.join(probeDir, 'probe');
    // The deadline counts probe writes, not the clock: a blocked loop or a sleeping Mac uses up
    // none of it. The failure waits one more turn, so a report already pending is read first.
    let writesLeft = Math.ceil(startMs / 20);
    probing = setInterval(() => {
      try {
        if (writesLeft-- <= 0) {
          const late = new Error('the FSEvents watch did not start');
          late.code = 'WATCHER_START_TIMEOUT';
          setImmediate(ready, late);
          return;
        }
        writeFileSync(probe, '');
      } catch (error) {
        ready(error);
      }
    }, 20);
  } catch (error) {
    setImmediate(ready, error);
  }
  source.close = async () => {
    closed = true;
    dropProbe();
    for (const handle of handles) handle.close();
  };
  return source;
}

/**
 * Load this platform's event source. Dynamic so a missing chokidar is an honest, reportable
 * "watcher unavailable" rather than a module-resolution crash at import time.
 */
export async function loadEventSource() {
  return process.platform === 'darwin' ? { watch: watchRecursive } : import('chokidar');
}

/** Build a worktree watcher backed by this platform's real event source. */
export async function createRealWorktreeWatcher(options) {
  const chokidar = await loadEventSource();
  return createWorktreeWatcher({ ...options, chokidar });
}
