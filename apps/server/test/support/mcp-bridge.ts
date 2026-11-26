import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

/** A spawned stdio MCP bridge (packages/adapters/dist/pilot-mcp-server.js) and its JSON-RPC calls. */
export interface Bridge {
  readonly child: ChildProcessWithoutNullStreams;
  /** Every byte the bridge wrote to stdout, for the purity check. */
  stdout(): string;
  call(method: string, params?: unknown, timeoutMs?: number): Promise<Record<string, any>>;
  tool(name: string, args: Record<string, unknown>): Promise<{ isError: boolean; text: string }>;
  stop(signal?: NodeJS.Signals): Promise<void>;
}

export function startBridge(bridgePath: string, env: NodeJS.ProcessEnv): Bridge {
  const child = spawn(process.execPath, [bridgePath], { env, stdio: ["pipe", "pipe", "pipe"] });
  let out = "";
  let pending = "";
  let nextId = 1;
  const waiters = new Map<number, (message: Record<string, any>) => void>();
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    out += chunk;
    pending += chunk;
    for (;;) {
      const newline = pending.indexOf("\n");
      if (newline === -1) break;
      const line = pending.slice(0, newline);
      pending = pending.slice(newline + 1);
      const message = JSON.parse(line) as Record<string, any>;
      waiters.get(message.id as number)?.(message);
    }
  });
  const call = (method: string, params?: unknown, timeoutMs = 15_000) =>
    new Promise<Record<string, any>>((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(
        () => reject(new Error(`no reply to ${method} id ${String(id)}`)),
        timeoutMs,
      );
      waiters.set(id, (message) => {
        clearTimeout(timer);
        resolve(message);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  return {
    child,
    stdout: () => out,
    call,
    async tool(name, args) {
      const reply = await call("tools/call", { name, arguments: args });
      const result = reply.result as { isError: boolean; content: { text: string }[] };
      return { isError: result.isError, text: result.content[0]?.text ?? "" };
    },
    stop: (signal: NodeJS.Signals = "SIGTERM") =>
      new Promise<void>((resolve) => {
        // A child killed by a signal has exitCode null and signalCode set.
        if (child.exitCode !== null || child.signalCode !== null) return resolve();
        child.once("exit", () => resolve());
        child.kill(signal);
      }),
  };
}

export async function initialize(b: Bridge) {
  const reply = await b.call("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "m3-test", version: "0" },
  });
  b.child.stdin.write(
    `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
  );
  return reply;
}
