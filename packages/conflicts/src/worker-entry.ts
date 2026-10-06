import { parentPort, workerData } from "node:worker_threads";
import { analyzePair, type Overlay } from "./analyze.js";
import { loadLanguages } from "./languages.js";
import { Workspace } from "./project.js";

const { root, tsconfig } = workerData as { root: string; tsconfig?: string };
await loadLanguages();
const ws = new Workspace(root, tsconfig);
parentPort!.on("message", ({ id, a, b }: { id: number; a: Overlay; b: Overlay }) => {
  try {
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- worker_threads, not window.postMessage
    parentPort!.postMessage({ id, result: analyzePair(ws, a, b) });
  } catch (error) {
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- worker_threads, not window.postMessage
    parentPort!.postMessage({ id, error: (error as Error).message });
  }
});
