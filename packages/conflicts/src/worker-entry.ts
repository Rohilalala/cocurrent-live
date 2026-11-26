import { parentPort, workerData } from "node:worker_threads";
import type { Overlay } from "./analyze.js";
import { analyzePairChecked } from "./checkers.js";
import { loadLanguages } from "./languages.js";
import { Workspace } from "./project.js";
import { DiskViews } from "./views.js";

const { root, tsconfig, viewsDir } = workerData as { root: string; tsconfig?: string; viewsDir?: string };
await loadLanguages();
const ws = new Workspace(root, tsconfig);
const views = new DiskViews(ws.root, viewsDir);
parentPort!.on("message", async ({ id, a, b }: { id: number; a: Overlay; b: Overlay }) => {
  try {
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- worker_threads, not window.postMessage
    parentPort!.postMessage({ id, result: await analyzePairChecked(ws, views, a, b) });
  } catch (error) {
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- worker_threads, not window.postMessage
    parentPort!.postMessage({ id, error: (error as Error).message });
  }
});
