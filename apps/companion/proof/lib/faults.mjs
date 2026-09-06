// Deterministic filesystem fault injection for the capture proof tests.
// Patches the builtin fs module and re-syncs its ESM named exports so bindings
// already imported by lib/capture.mjs observe the replacement. Test-only.
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

/**
 * @param {Record<string, (original: Function) => Function>} patches
 * @param {() => T} fn
 * @returns {T}
 * @template T
 */
export function withPatchedFs(patches, fn) {
  const originals = {};
  for (const [name, make] of Object.entries(patches)) {
    originals[name] = fs[name];
    fs[name] = make(originals[name]);
  }
  syncBuiltinESMExports();
  try {
    return fn();
  } finally {
    for (const [name, original] of Object.entries(originals)) fs[name] = original;
    syncBuiltinESMExports();
  }
}

/** Throw `code` from `method` whenever it is called for an absolute path in `targets`. */
export function failingOn(method, targets, code) {
  const set = new Set(targets);
  return {
    [method]: (original) => function patched(file, ...rest) {
      if (set.has(String(file))) {
        throw Object.assign(new Error(`synthetic ${code} for ${file}`), { code });
      }
      return original.call(fs, file, ...rest);
    },
  };
}

/** Record every path passed to `openSync`, so a test can prove a read never happened. */
export function recordingOpens(sink) {
  return {
    openSync: (original) => function patched(file, ...rest) {
      sink.push(String(file));
      return original.call(fs, file, ...rest);
    },
  };
}
