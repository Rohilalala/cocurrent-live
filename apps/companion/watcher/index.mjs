// The single place that imports the real `chokidar` dependency.
//
// Kept separate from adapter.mjs so the adapter itself has no import-time
// dependency: the dependency-free proof suite can load and reason about the
// adapter, and a test can inject a double, without chokidar being installed.
import { createWorktreeWatcher } from './adapter.mjs';

export { createIgnorePredicate, createWorktreeWatcher, DEFAULT_AWAIT_WRITE_FINISH, WATCHER_STATES }
  from './adapter.mjs';

/**
 * Load the real chokidar module. Dynamic so the failure is an honest, reportable
 * "watcher unavailable" rather than a module-resolution crash at import time.
 */
export async function loadChokidar() {
  return import('chokidar');
}

/** Build a worktree watcher backed by the real chokidar dependency. */
export async function createRealWorktreeWatcher(options) {
  const chokidar = await loadChokidar();
  return createWorktreeWatcher({ ...options, chokidar });
}
