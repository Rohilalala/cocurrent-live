import { constants, readdirSync, realpathSync } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import { extname, join, normalize, resolve, sep } from "node:path";
import type { FastifyInstance } from "fastify";

/**
 * Serve the built dashboard (apps/dashboard/dist) from the same origin as the API.
 *
 * Only a short allow list of extensions is served, no directory is listed, and
 * any path that resolves outside the configured root is refused. The dashboard's
 * History API routes fall back to index.html.
 *
 * Containment is PHYSICAL: a root that ships a symlink is refused at startup,
 * and every request checks the object it actually opened, so a symlink added
 * later (leaf or ancestor) cannot serve bytes from outside the root.
 */

// O_NOFOLLOW refuses a symlinked leaf; O_NONBLOCK keeps a FIFO from hanging the open.
const OPEN_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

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

/**
 * The dashboard routes that end in an id (apps/dashboard/src/router.ts). An id may hold a dot
 * (`/p/<id>/r/req.email`, `…/r/api.js`), and the build writes nothing under these: its files are
 * `/assets/…` and a few at the root. So under them a name with a dot is a page, not a lost file.
 */
const ID_ROUTES = /^\/(?:p|company)\//;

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
  // The root itself may be reached through a symlink (a release alias); nothing
  // beneath it may be one. A missing root fails here rather than serving 404s.
  const root = realpathSync(resolve(webDir));
  const linked = readdirSync(root, { recursive: true, withFileTypes: true }).find((d) =>
    d.isSymbolicLink(),
  );
  if (linked !== undefined) {
    throw new Error(
      `refusing to serve ${root}: ${join(linked.parentPath, linked.name)} is a symlink`,
    );
  }

  app.get("/*", async (req, reply) => {
    // The lookbehind keeps it linear: without it every slash of a run rescans the run.
    const urlPath = (req.url.split("?")[0] ?? "/").replace(/(?<!\/)\/+$/, "") || "/";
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
      const handle = await open(file, OPEN_FLAGS).catch(() => null);
      if (handle === null) return null;
      // Check the OPENED object, not the path: its real location must be inside
      // the root and name this same inode. An ancestor swapped around the open
      // therefore cannot substitute an outside file.
      const info = await handle.stat();
      const real = await realpath(file).catch(() => null);
      const named = real === null ? null : await stat(real).catch(() => null);
      if (
        !info.isFile() ||
        real === null ||
        !real.startsWith(root + sep) ||
        named?.dev !== info.dev ||
        named.ino !== info.ino
      ) {
        await handle.close();
        return null;
      }
      reply
        .header("content-type", contentType)
        .header("content-security-policy", CSP)
        .header("x-content-type-options", "nosniff")
        .header("referrer-policy", "no-referrer")
        .header("cache-control", "no-store");
      return reply.send(handle.createReadStream());
    };

    if (contained && type !== undefined) {
      const sent = await send(target, type);
      if (sent !== null) return sent;
    }

    // SPA fallback. Never for a build file: a missing .js must 404 rather than silently
    // return HTML and produce an unreadable console error.
    const page = contained && ID_ROUTES.test(target.slice(root.length));
    if (ext === "" || page) {
      const sent = await send(join(root, "index.html"), CONTENT_TYPES[".html"] as string);
      if (sent !== null) return sent;
    }
    return reply.callNotFound();
  });
}
