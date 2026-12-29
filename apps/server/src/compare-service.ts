import { createHash } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import { chmod, lstat, mkdir, mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import type { CompareInput, CompareResult } from "./collab/compare-client.js";

/**
 * The compare process: the one place that parses teammates' code. It has no database, network,
 * repository, saved files or Docker; everything it looks at arrives in the request. One comparison
 * runs at a time, on a thread that is stopped when it takes too long or grows too large.
 *
 * What a comparison writes is source code, so this side owns the folder: one per request, removed
 * once its worker is done or really gone, and whatever a killed process left is swept at start.
 */

/** A pair within the web server's budget (conflicts.ts), as JSON with its escapes. */
const MAX_BODY_BYTES = 32 * 1_048_576;
const MAX_WAITING = 2;
const TIMEOUT_MS = 20_000;
const HEAP_MB = 768;
// From source (tests) the built entry; built, its sibling.
const ENTRY = new URL(import.meta.url.endsWith(".ts") ? "../dist/compare-worker.js" : "./compare-worker.js", import.meta.url);

export function createCompareService(o: { timeoutMs?: () => number; root?: string; entry?: () => URL | undefined } = {}) {
  /** Where every request's folder is made; named after the socket, so two services never share. */
  let root = o.root ?? "";
  let worker: Worker | undefined;
  let waiting = 0;
  let line: Promise<unknown> = Promise.resolve();
  let nextId = 0;

  const compare = (input: CompareInput, dir: string): Promise<CompareResult> =>
    new Promise((resolve, reject) => {
      const current = (worker ??= new Worker(o.entry?.() ?? ENTRY, { resourceLimits: { maxOldGenerationSizeMb: HEAP_MB } }));
      const id = nextId++;
      const finish = (settle: () => void, stop: boolean) => {
        clearTimeout(timer);
        current.off("message", onMessage).off("error", onError).off("exit", onExit);
        if (!stop) return settle();
        worker = undefined;
        // Only once the thread has ended can its folder be removed for good.
        void current.terminate().then(settle, settle);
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
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- worker_threads, not window.postMessage
      current.postMessage({ id, input, dir });
    });

  const run = async (input: CompareInput): Promise<CompareResult> => {
    const dir = await mkdtemp(join(root, "pair-"));
    try {
      return await compare(input, dir);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };

  /** Whether a comparison could write its folder now: a full or read-only /tmp fails every one. */
  const writable = async (): Promise<boolean> => {
    const probe = join(root, ".probe");
    try {
      await writeFile(probe, "x".repeat(4096));
      await rm(probe);
      return true;
    } catch {
      return false;
    }
  };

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
    if (req.url === "/healthz") {
      void writable().then((ok) => answer(ok ? 200 : 503, { status: ok ? "alive" : "cannot write its folder" }));
      return undefined;
    }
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
      root ||= join(tmpdir(), `cocurrent-compare-${createHash("sha256").update(socket).digest("hex").slice(0, 12)}`);
      await rm(root, { recursive: true, force: true });
      await mkdir(root, { recursive: true, mode: 0o700 });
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
