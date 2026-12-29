import { request } from "node:http";

/**
 * The web server's side of the compare process (compare-service.ts): it sends one pair's files over
 * a Unix socket and reads back what clashes. That process parses code other people wrote, so
 * nothing it says is trusted: the answer is bounded in time and size, and every field is checked
 * against what was sent. A failure here is a comparison that did not happen, never anything else.
 */

/** One pair. Paths are repository paths; `null` is a deleted file. */
export interface CompareInput {
  /** What the changed files were before either side changed them. */
  readonly originals: Readonly<Record<string, string>>;
  readonly a: Readonly<Record<string, string | null>>;
  readonly b: Readonly<Record<string, string | null>>;
  /**
   * Files the two started from different versions of: `originals` holds the newer one, and this
   * side's change, made on `from`, is moved onto it first.
   */
  readonly rebase?: readonly { readonly path: string; readonly side: Side; readonly from: string }[];
}

export type Side = "a" | "b";

export interface CompareFinding {
  readonly kind: "text_conflict" | "same_symbol_edit" | "api_break";
  readonly causeSide: Side;
  readonly causeFile: string;
  readonly effectFile: string;
  readonly symbol?: string;
  /** The name is removed or renamed; for a text conflict, the file is deleted. */
  readonly gone: boolean;
  readonly renamedTo?: string;
}

export interface CompareResult {
  readonly findings: CompareFinding[];
  /** Changed files that did not parse. */
  readonly unparsed: { readonly side: Side; readonly file: string }[];
  /** Files whose older change does not fit the newer version: that is between its owner and git. */
  readonly leftOut: string[];
  /** There was more than one answer holds: nothing may be taken as gone. */
  readonly truncated: boolean;
}

export interface Comparer {
  compare(input: CompareInput, signal?: AbortSignal): Promise<CompareResult>;
}

export const MAX_FINDINGS = 200;
export const MAX_NAME = 200;
/** An honest answer is a few hundred paths and names. */
const MAX_ANSWER_BYTES = 1_048_576;
const TIMEOUT_MS = 30_000;

const KINDS = new Set(["text_conflict", "same_symbol_edit", "api_break"]);
const name = (v: unknown): boolean => v === undefined || (typeof v === "string" && v.length <= MAX_NAME);

const side = (s: unknown): boolean => s === "a" || s === "b";

function checked(input: CompareInput, body: unknown): CompareResult {
  const paths = new Set([...Object.keys(input.a), ...Object.keys(input.b)]);
  const answer = body as CompareResult;
  const list = (v: unknown) => Array.isArray(v) && v.length <= MAX_FINDINGS;
  const fine =
    list(answer?.findings) &&
    list(answer?.unparsed) &&
    answer.findings.every(
      (f) =>
        KINDS.has(f?.kind) && side(f.causeSide) && paths.has(f.causeFile) && paths.has(f.effectFile) &&
        typeof f.gone === "boolean" && name(f.symbol) && name(f.renamedTo),
    ) &&
    answer.unparsed.every((u) => side(u?.side) && paths.has(u.file)) &&
    list(answer.leftOut) &&
    answer.leftOut.every((f) => paths.has(f)) &&
    typeof answer.truncated === "boolean";
  if (!fine) throw new Error("the compare service answered something else");
  return answer;
}

export function compareClient(socketPath: string, o: { timeoutMs?: number } = {}): Comparer {
  return {
    compare(input, signal) {
      return new Promise((resolve, reject) => {
        const payload = Buffer.from(JSON.stringify(input));
        const deadline = AbortSignal.timeout(o.timeoutMs ?? TIMEOUT_MS);
        const req = request(
          {
            socketPath,
            path: "/compare",
            method: "POST",
            agent: false,
            signal: signal === undefined ? deadline : AbortSignal.any([signal, deadline]),
            headers: { "content-type": "application/json", "content-length": payload.byteLength },
          },
          (res) => {
            const chunks: Buffer[] = [];
            let size = 0;
            res.on("data", (chunk: Buffer) => {
              size += chunk.length;
              if (size > MAX_ANSWER_BYTES) req.destroy(new Error("the compare service answered too much"));
              else chunks.push(chunk);
            });
            res.once("error", reject);
            res.once("end", () => {
              try {
                if (res.statusCode !== 200) throw new Error(`the compare service answered ${String(res.statusCode)}`);
                resolve(checked(input, JSON.parse(Buffer.concat(chunks).toString("utf8"))));
              } catch (error) {
                reject(error as Error);
              }
            });
          },
        );
        req.once("error", reject);
        req.end(payload);
      });
    },
  };
}
