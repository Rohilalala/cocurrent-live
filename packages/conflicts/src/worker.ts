import { Worker } from "node:worker_threads";
import type { Overlay, PairResult } from "./analyze.js";

export type Outcome =
  | { readonly status: "done"; readonly result: PairResult }
  | { readonly status: "timed_out"; readonly afterMs: number }
  | { readonly status: "superseded" }
  | { readonly status: "failed"; readonly error: string };

interface Job {
  readonly key: string;
  readonly a: Overlay;
  readonly b: Overlay;
  readonly resolve: (o: Outcome) => void;
}

// Running from source (tests) uses the built entry; the built package uses its sibling.
const ENTRY = new URL(import.meta.url.endsWith(".ts") ? "../dist/worker-entry.js" : "./worker-entry.js", import.meta.url);

/**
 * Pair analysis off the caller's thread. One job at a time keeps the warm language services in one
 * place; a job that exceeds `timeoutMs` terminates the worker (a pathological type cannot hang the
 * caller) and the next job starts a fresh one. Queued jobs are latest-only per key.
 */
export class AnalysisWorker {
  private worker: Worker | undefined;
  private readonly queue: Job[] = [];
  private running = false;
  private nextId = 0;

  constructor(
    private readonly root: string,
    private readonly opts: { tsconfig?: string; timeoutMs?: number; viewsDir?: string } = {},
  ) {}

  analyze(key: string, a: Overlay, b: Overlay): Promise<Outcome> {
    return new Promise((resolve) => {
      for (const old of this.queue.filter((j) => j.key === key)) {
        this.queue.splice(this.queue.indexOf(old), 1);
        old.resolve({ status: "superseded" });
      }
      this.queue.push({ key, a, b, resolve });
      void this.drain();
    });
  }

  private spawn(): Worker {
    this.worker ??= new Worker(ENTRY, { workerData: { root: this.root, tsconfig: this.opts.tsconfig, viewsDir: this.opts.viewsDir } });
    return this.worker;
  }

  private async drain() {
    if (this.running) return;
    this.running = true;
    while (this.queue.length > 0) {
      const job = this.queue.shift()!;
      job.resolve(await this.run(job));
    }
    this.running = false;
  }

  private run(job: Job): Promise<Outcome> {
    const worker = this.spawn();
    const id = this.nextId++;
    const timeoutMs = this.opts.timeoutMs ?? 20_000;
    return new Promise((resolve) => {
      const finish = (o: Outcome) => {
        clearTimeout(timer);
        worker.off("message", onMessage);
        worker.off("error", onError);
        resolve(o);
      };
      const onMessage = (m: { id: number; result?: PairResult; error?: string }) => {
        if (m.id !== id) return;
        finish(m.error === undefined ? { status: "done", result: m.result! } : { status: "failed", error: m.error });
      };
      const onError = (error: Error) => {
        this.worker = undefined;
        finish({ status: "failed", error: error.message });
      };
      const timer = setTimeout(() => {
        this.worker = undefined;
        void worker.terminate();
        finish({ status: "timed_out", afterMs: timeoutMs });
      }, timeoutMs);
      worker.on("message", onMessage);
      worker.on("error", onError);
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- worker_threads, not window.postMessage
      worker.postMessage({ id, a: job.a, b: job.b });
    });
  }

  async close(): Promise<void> {
    await this.worker?.terminate();
    this.worker = undefined;
  }
}
