import { createReadStream, existsSync, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname, extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// packages/server/src/staticFiles.ts -> packages/web/dist. Only exists after
// `npm run build --workspace=packages/web`; deployment builds this before
// starting the server (see Dockerfile). Resolved relative to this file, not
// process.cwd(), matching config.ts's .env lookup for the same reason: the
// process may not be started from this directory.
const WEB_DIST = resolve(dirname(fileURLToPath(import.meta.url)), "../../web/dist");

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".wasm": "application/wasm",
};

/**
 * Serves the built web SPA (`packages/web/dist`) from the same origin and
 * port as the WS endpoint — one Cloud Run service, one HTTPS URL, no
 * CORS/mixed-origin mic-permission complications. Falls back to `index.html`
 * for any unmatched GET path (single-page app; there's no client-side routing here
 * yet, but this keeps direct/refreshed loads of any future route working).
 * Deliberately hand-rolled rather than a new dependency (e.g. `serve-static`)
 * — this project's whole server has one runtime dependency tree already
 * (`ws`, the three provider SDKs, `dotenv`), and this is a small amount of
 * code for what it needs to do.
 */
export function serveStatic(req: IncomingMessage, res: ServerResponse): boolean {
  if (!existsSync(WEB_DIST)) return false; // no build present (e.g. local `npm run dev:server` only)

  const url = new URL(req.url ?? "/", "http://localhost");
  // Collapse ".." segments before joining so a crafted path can't escape
  // WEB_DIST (normalize() alone isn't enough — it can still resolve above
  // the root if the input starts with enough "../"; the prefix check below
  // is the actual guard, this just gets rid of the common case cleanly).
  const requestedPath = normalize(url.pathname).replace(/^(\.\.[/\\])+/, "");
  let filePath = join(WEB_DIST, requestedPath);
  if (!filePath.startsWith(WEB_DIST)) filePath = join(WEB_DIST, "index.html");

  if (!existsSync(filePath) || statSync(filePath).isDirectory()) {
    filePath = join(WEB_DIST, "index.html");
  }
  if (!existsSync(filePath)) return false;

  const mime = MIME_TYPES[extname(filePath)] ?? "application/octet-stream";
  res.writeHead(200, { "Content-Type": mime });
  createReadStream(filePath).pipe(res);
  return true;
}
