import fs from "node:fs";
import path from "node:path";

/**
 * Allocate the directory ONE A47 run may write in.
 *
 * Review 23: the harness used to remove `<out>/home`, `<out>/workspace` and `<out>/server-data`
 * before it decided anything, so a second run against a directory that already held evidence
 * destroyed it. Nothing here deletes anything. Each run takes a fresh `run-<n>`; an explicit
 * `--run-dir` must be absent or empty, and an occupied one is refused before any write.
 */
export function allocateRunDir(out, explicit = null) {
  if (explicit !== null) {
    const dir = path.resolve(explicit);
    if (fs.existsSync(dir) && fs.readdirSync(dir).length > 0) {
      throw new Error(`--run-dir is not empty, and this harness deletes nothing: ${dir}`);
    }
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }
  for (let n = 1; n <= 999; n += 1) {
    const dir = path.join(out, `run-${String(n)}`);
    if (fs.existsSync(dir)) continue;
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }
  throw new Error(`no free run directory under ${out}`);
}
