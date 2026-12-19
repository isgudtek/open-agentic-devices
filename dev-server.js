#!/usr/bin/env node
/**
 * Zero-dependency dev server for the five interconnected agentic device sites.
 *   http://localhost:62270 -> device-hub/      (OpenAgentic Device Directory)
 *   http://localhost:62271 -> lab-oven/        (Lab Oven A — single device)
 *   http://localhost:62272 -> floorbot/        (FloorBot 3 — single device)
 *   http://localhost:62273 -> northwing-ops/   (Northwing Ops — service-provider operator)
 *   http://localhost:62274 -> gate-lock/       (Gate Lock — external plug-in sample)
 * All serve /shared/* from shared/, alias /.well-known/agent-manifest.json to /agent-manifest.json,
 * and send Access-Control-Allow-Origin: * so the sites can fetch each other's public artifacts.
 * Env: HUB_PORT, OVEN_PORT, FLOORBOT_PORT, OPS_PORT, SAMPLE_PORT, HOST (default 127.0.0.1).
 */
import http from "node:http";
import { createReadStream, statSync } from "node:fs";
import { extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL(".", import.meta.url)));
const HOST = process.env.HOST || "127.0.0.1";
const SITES = [
  { name: "Device Hub", dir: "device-hub", port: Number(process.env.HUB_PORT || 62270) },
  { name: "Lab Oven", dir: "lab-oven", port: Number(process.env.OVEN_PORT || 62271) },
  { name: "FloorBot", dir: "floorbot", port: Number(process.env.FLOORBOT_PORT || 62272) },
  { name: "Northwing Ops", dir: "northwing-ops", port: Number(process.env.OPS_PORT || 62273) },
  { name: "Gate Lock", dir: "gate-lock", port: Number(process.env.SAMPLE_PORT || 62274) },
];
const ENV_FOR = {
  "device-hub": "HUB_PORT", "lab-oven": "OVEN_PORT", "floorbot": "FLOORBOT_PORT",
  "northwing-ops": "OPS_PORT", "gate-lock": "SAMPLE_PORT",
};
const MIME = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8", ".svg": "image/svg+xml",
  ".png": "image/png", ".jpg": "image/jpeg", ".ico": "image/x-icon", ".txt": "text/plain; charset=utf-8", ".md": "text/markdown; charset=utf-8",
};
const BASE_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Cache-Control": "no-cache",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
};

/** Map a URL path to a file inside the allowed roots, or null. Blocks traversal and dotfiles. */
function resolveFile(site, urlPath) {
  let p;
  try { p = decodeURIComponent(urlPath.split("?")[0]); } catch { return null; }
  if (p === "/.well-known/agent-manifest.json") p = "/agent-manifest.json";
  if (p.endsWith("/")) p += "index.html";
  const shared = p.startsWith("/shared/");
  const rel = shared ? p.slice("/shared/".length) : p.slice(1);
  if (rel.split("/").some((seg) => seg.startsWith(".") || seg === "")) return null;
  const roots = shared ? [join(ROOT, "shared")] : [join(ROOT, site.dir)];
  for (const base of roots) {
    const file = normalize(join(base, rel));
    if (!file.startsWith(base + sep)) return null;
    try { if (statSync(file).isFile()) return file; } catch { /* try the next root */ }
  }
  return null;
}

function handler(site) {
  return (req, res) => {
    const t0 = Date.now();
    const done = (status) => process.env.QUIET || console.log(`${site.port} ${req.method} ${req.url} ${status} ${Date.now() - t0}ms`);
    if (req.method === "OPTIONS") { res.writeHead(204, BASE_HEADERS); res.end(); return done(204); }
    if (req.method !== "GET" && req.method !== "HEAD") { res.writeHead(405, { ...BASE_HEADERS, Allow: "GET, HEAD, OPTIONS" }); res.end(); return done(405); }
    const file = resolveFile(site, req.url || "/");
    if (!file) {
      res.writeHead(404, { ...BASE_HEADERS, "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not found");
      return done(404);
    }
    const { size } = statSync(file);
    res.writeHead(200, { ...BASE_HEADERS, "Content-Type": MIME[extname(file)] || "application/octet-stream", "Content-Length": size });
    if (req.method === "HEAD") { res.end(); return done(200); }
    createReadStream(file).on("error", () => res.destroy()).pipe(res);
    done(200);
  };
}

for (const site of SITES) {
  const server = http.createServer(handler(site));
  server.on("error", (e) => {
    console.error(e.code === "EADDRINUSE" ? `Port ${site.port} is already in use (${site.name}). Stop that process or set $${ENV_FOR[site.dir]}.` : e.message);
    process.exit(1);
  });
  server.listen(site.port, HOST, () => console.log(`${site.name.padEnd(18)} http://localhost:${site.port}/   (${site.dir}/)`));
}
