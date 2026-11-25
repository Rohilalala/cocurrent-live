import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import { Exposition } from "./operability.js";

/**
 * CC-016 synthetic core-journey probe, run from OUTSIDE the server on a schedule (cron, a systemd
 * timer, a CronJob: the deployment's choice). One run: liveness, readiness, then the read half of
 * the core journey, an authenticated context read by a synthetic tenant's paired device. It prints
 * Prometheus text (a node_exporter textfile, a push or a log: also the deployment's choice) and
 * exits 0 when every step passed, 1 when one failed, 2 on a configuration problem.
 *
 *   COCURRENT_PROBE_ORIGIN=https://cocurrent.example \
 *   COCURRENT_PROBE_CREDENTIAL_FILE=/absolute/private/synthetic-device.cred \
 *   node apps/server/dist/probe-cli.js > cocurrent_probe.prom.tmp; mv cocurrent_probe.prom.tmp cocurrent_probe.prom
 *
 * The output carries step names, outcomes, status codes and durations only: never the origin,
 * the credential or a response body. Each context read records a `context.delivered` activity row
 * for the synthetic member, as any device read does.
 * ponytail: read-only journey; the save -> verify half needs a pinned synthetic room, and pins
 * have no production writer yet (docs/CONFIGURATION.md).
 */

/** Per step. A slower answer is a failed probe, not a long wait. */
const STEP_TIMEOUT_MS = 10_000;

const STEPS = [
  { step: "liveness", path: "/healthz", device: false },
  { step: "readiness", path: "/readyz", device: false },
  { step: "context", path: "/pilot/v1/context/current", device: true },
] as const;

export async function runProbe(
  origin: string,
  credential: string,
): Promise<{ ok: boolean; text: string }> {
  const started = performance.now();
  const results: { step: string; ok: boolean; status: number; seconds: number }[] = [];
  for (const { step, path, device } of STEPS) {
    const t = performance.now();
    let status = 0;
    let ok = false;
    try {
      const res = await fetch(`${origin}${path}`, {
        signal: AbortSignal.timeout(STEP_TIMEOUT_MS),
        ...(device ? { headers: { authorization: `Bearer ${credential}` } } : {}),
      });
      status = res.status;
      const body = (await res.json()) as {
        ok?: unknown;
        data?: { receipt?: { bundleHash?: unknown } };
      };
      ok =
        status === 200 &&
        (!device || (body.ok === true && typeof body.data?.receipt?.bundleHash === "string"));
    } catch {
      // Refused, timed out or not JSON: a failed step with status 0 when nothing answered.
    }
    results.push({ step, ok, status, seconds: (performance.now() - t) / 1000 });
  }
  const ok = results.every((r) => r.ok);
  const out = new Exposition()
    .family(
      "cocurrent_probe_success",
      "gauge",
      "1 when every step of the synthetic journey passed.",
    )
    .sample("cocurrent_probe_success", {}, ok ? 1 : 0)
    .family("cocurrent_probe_duration_seconds", "gauge", "Duration of the whole probe run.")
    .sample("cocurrent_probe_duration_seconds", {}, (performance.now() - started) / 1000)
    .family("cocurrent_probe_last_run_timestamp_seconds", "gauge", "When this probe run finished.")
    .sample("cocurrent_probe_last_run_timestamp_seconds", {}, Math.floor(Date.now() / 1000))
    .family("cocurrent_probe_step_success", "gauge", "1 when this probe step passed.");
  for (const r of results)
    out.sample("cocurrent_probe_step_success", { step: r.step }, r.ok ? 1 : 0);
  out.family("cocurrent_probe_step_status", "gauge", "HTTP status of this step (0: no answer).");
  for (const r of results) out.sample("cocurrent_probe_step_status", { step: r.step }, r.status);
  out.family("cocurrent_probe_step_duration_seconds", "gauge", "Duration of this probe step.");
  for (const r of results)
    out.sample("cocurrent_probe_step_duration_seconds", { step: r.step }, r.seconds);
  return { ok, text: out.text() };
}

/** The probe target's origin, or a refusal. No credentials or path in the URL. */
export function resolveOrigin(raw: string | undefined): string | { refusal: string } {
  let url: URL;
  try {
    url = new URL(raw ?? "");
  } catch {
    return { refusal: "COCURRENT_PROBE_ORIGIN must be an http(s) origin" };
  }
  if (
    (url.protocol !== "https:" && url.protocol !== "http:") ||
    url.username !== "" ||
    url.password !== "" ||
    url.pathname !== "/" ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    return {
      refusal:
        "COCURRENT_PROBE_ORIGIN must be an http(s) origin with no credentials, path or query",
    };
  }
  return url.origin;
}

export async function main(env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const origin = resolveOrigin(env.COCURRENT_PROBE_ORIGIN);
  if (typeof origin !== "string") {
    process.stderr.write(`${origin.refusal}\n`);
    return 2;
  }
  const file = env.COCURRENT_PROBE_CREDENTIAL_FILE ?? "";
  let credential = "";
  try {
    credential = isAbsolute(file) ? readFileSync(file, "utf8").trim() : "";
  } catch {
    // Reported below without the path or the error text.
  }
  if (!/^\S{16,512}$/.test(credential)) {
    process.stderr.write(
      "COCURRENT_PROBE_CREDENTIAL_FILE must be an absolute path to a readable file holding the synthetic device credential\n",
    );
    return 2;
  }
  const result = await runProbe(origin, credential);
  process.stdout.write(result.text);
  return result.ok ? 0 : 1;
}

const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  main()
    .then((code) => process.exit(code))
    .catch(() => {
      process.stderr.write("probe failed\n");
      process.exit(1);
    });
}
