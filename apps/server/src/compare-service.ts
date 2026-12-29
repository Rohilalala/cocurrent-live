import { createServer, type IncomingMessage } from "node:http";
import { chmod, lstat, unlink } from "node:fs/promises";
import { Worker } from "node:worker_threads";
import type { CompareInput, CompareResult } from "./collab/compare-client.js";

/**
 * The compare process: the one place that parses teammates' code. It has no database, network,
 * repository, saved files or Docker; everything it looks at arrives in the request. One comparison
 * runs at a time, on a thread that is stopped when it takes too long or grows too large.
 */

/** Two overlays of 20 MiB and their originals, as JSON. */
const MAX_BODY_BYTES = 96 * 1_048_576;
const MAX_WAITING = 2;
const TIMEOUT_MS = 20_000;
const HEAP_MB = 768;
// From source (tests) the built entry; built, its sibling.
const ENTRY = new URL(import.meta.url.endsWith(".ts") ? "../dist/compare-worker.js" : "./compare-worker.js", import.meta.url);

export function createCompareService(o: { timeoutMs?: () => number } = {}) {
  let worker: Worker | undefined;
  let waiting = 0;
  let line: Promise<unknown> = Promise.resolve();
  let nextId = 0;

  const run = (input: CompareInput): Promise<CompareResult> =>
    new Promise((resolve, reject) => {
      const current = (worker ??= new Worker(ENTRY, { resourceLimits: { maxOldGenerationSizeMb: HEAP_MB } }));
      const id = nextId++;
      const finish = (settle: () => void, stop: boolean) => {
        clearTimeout(timer);
        current.off("message", onMessage).off("error", onError).off("exit", onExit);
        if (stop) {
          worker = undefined;
          void current.terminate();
        }
        settle();
      };
      const onMessage = (m: { id: number; result?: CompareResult; error?: string }) => {
        if (m.id !== id) return;
        if (m.result === undefined) finish(() => reject(new Error(m.error)), false);
        else finish(() => resolve(m.result!), false);
      };
      const onError = (error: Error) => finish(() => reject(new Error(error.name)), true);
      const onExit = () => finish(() => reject(new Error("the worker ended")), true);
      const timer = setTimeout(() => finish(() => reject(new Error("over its time")), true), o.timeoutMs?.() ?? TIMEOUT_MS);
      current.on("message", onMessage).once("error", onError).once("exit", onExit);
      current.postMessage({ id, input });
    });

  const read = async (req: IncomingMessage): Promise<CompareInput> => {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) throw new Error("too large");
      chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as CompareInput;
  };

  const server = createServer((req, res) => {
    const answer = (status: number, body: unknown) => {
      if (res.destroyed) return;
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    };
    if (req.url === "/healthz") return answer(200, { status: "alive" });
    if (req.method !== "POST" || req.url !== "/compare") return answer(404, {});
    if (waiting > MAX_WAITING) return answer(503, { error: "busy" });
    waiting += 1;
    const turn = line.then(async () => {
      try {
        const input = await read(req);
        // Counts only: which files, and how large, is the company's.
        process.stderr.write(`${JSON.stringify({ event: "comparing", files: Object.keys(input.a).length + Object.keys(input.b).length })}\n`);
        answer(200, await run(input));
      } catch (error) {
        process.stderr.write(`${JSON.stringify({ event: "compare_failed", reason: (error as Error).message.slice(0, 100) })}\n`);
        answer(500, { error: "the comparison failed" });
      } finally {
        waiting -= 1;
      }
    });
    line = turn;
    return undefined;
  });

  return {
    async listen(socket: string): Promise<void> {
      // A socket file left by a service that did not stop cleanly.
      if ((await lstat(socket).catch(() => null))?.isSocket() === true) await unlink(socket);
      await new Promise<void>((done, failed) => {
        server.once("error", failed);
        server.listen(socket, done);
      });
      await chmod(socket, 0o660);
    },
    close(): void {
      server.closeAllConnections();
      server.close();
      void worker?.terminate();
    },
  };
}
