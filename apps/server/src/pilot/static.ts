import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { extname, join, normalize, resolve, sep } from "node:path";
import type { FastifyInstance } from "fastify";

/**
 * Serve the built dashboard (apps/dashboard/dist) from the same origin as the API.
 *
 * Only a short allow list of extensions is served, no directory is listed, and
 * any path that resolves outside the configured root is refused. Extensionless
 * paths fall back to index.html so the dashboard's History API routes load.
 */

const CONTENT_TYPES: Readonly<Record<string, string>> = Object.freeze({
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
});

/** Route prefixes the SPA fallback must never shadow. */
const RESERVED = ["/pilot", "/demo", "/v1", "/healthz", "/readyz"];

const CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self'",
  "form-action 'self'",
  "base-uri 'none'",
  // Header-only; a meta tag cannot express this one.
  "frame-ancestors 'none'",
].join("; ");

export function registerStatic(app: FastifyInstance, webDir: string): void {
  const root = resolve(webDir);

  app.get("/*", async (req, reply) => {
    const urlPath = (req.url.split("?")[0] ?? "/").replace(/\/+$/, "") || "/";
    if (RESERVED.some((p) => urlPath === p || urlPath.startsWith(`${p}/`))) {
      return reply.callNotFound();
    }

    let decoded: string;
    try {
      decoded = decodeURIComponent(urlPath);
    } catch {
      return reply.code(400).send();
    }

    const candidate = decoded === "/" ? "/index.html" : decoded;
    const target = resolve(join(root, normalize(candidate)));
    // Containment is checked on the RESOLVED path, so no amount of ".." or
    // encoding in the request can reach outside the root.
    const contained = target === root || target.startsWith(root + sep);

    const ext = extname(target).toLowerCase();
    const type = CONTENT_TYPES[ext];

    const send = async (file: string, contentType: string): Promise<unknown> => {
      const info = await stat(file).catch(() => null);
      if (info === null || !info.isFile()) return null;
      reply
        .header("content-type", contentType)
        .header("content-security-policy", CSP)
        .header("x-content-type-options", "nosniff")
        .header("referrer-policy", "no-referrer")
        .header("cache-control", "no-store");
      return reply.send(createReadStream(file));
    };

    if (contained && type !== undefined) {
      const sent = await send(target, type);
      if (sent !== null) return sent;
    }

    // SPA fallback. Only for extensionless paths: a missing .js must 404 rather
    // than silently return HTML and produce an unreadable console error.
    if (ext === "") {
      const sent = await send(join(root, "index.html"), CONTENT_TYPES[".html"] as string);
      if (sent !== null) return sent;
    }
    return reply.callNotFound();
  });
}
