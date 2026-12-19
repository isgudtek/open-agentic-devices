#!/usr/bin/env node
/**
 * Static build: copies device-hub/, lab-oven/, floorbot/, northwing-ops/ and gate-lock/,
 * each with its own copy of shared/, into one output folder and rewrites the localhost
 * URLs in the manifests/networks for the deployment base URL.
 *
 *   node scripts/build-sites.mjs -> dist/, localhost URLs kept
 *   node scripts/build-sites.mjs --base https://isgudtek.github.io/open-agentic-devices/ --out docs
 */
import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const arg = (name, d) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : d; };
const out = resolve(ROOT, arg("out", "dist"));
const baseArg = arg("base", null);
const base = baseArg ? new URL(baseArg.endsWith("/") ? baseArg : `${baseArg}/`) : null;

if (!out.startsWith(ROOT) || out === ROOT) throw new Error(`Refusing to write outside the project: ${out}`);
const HUB_URL = base ? new URL("device-hub/", base).href : "http://localhost:62270/";
const OVEN_URL = base ? new URL("lab-oven/", base).href : "http://localhost:62271/";
const FLOORBOT_URL = base ? new URL("floorbot/", base).href : "http://localhost:62272/";
const OPS_URL = base ? new URL("northwing-ops/", base).href : "http://localhost:62273/";
const SAMPLE_URL = base ? new URL("gate-lock/", base).href : "http://localhost:62274/";
const DEVICES = [OVEN_URL, FLOORBOT_URL, OPS_URL, SAMPLE_URL].map((u) => u.replace(/\/$/, ""));
const LOCAL = {
  "http://localhost:62271/": OVEN_URL,
  "http://localhost:62272/": FLOORBOT_URL,
  "http://localhost:62273/": OPS_URL,
  "http://localhost:62274/": SAMPLE_URL,
};
const SITES = [
  { dir: "device-hub", url: HUB_URL, hub: true },
  { dir: "lab-oven", url: OVEN_URL },
  { dir: "floorbot", url: FLOORBOT_URL },
  { dir: "northwing-ops", url: OPS_URL },
  { dir: "gate-lock", url: SAMPLE_URL },
];

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

const readJson = (p) => JSON.parse(readFileSync(p, "utf8"));
const writeJson = (p, v) => writeFileSync(p, `${JSON.stringify(v, null, 2)}\n`);

for (const site of SITES) {
  const dest = join(out, site.dir);
  cpSync(join(ROOT, site.dir), dest, { recursive: true });
  cpSync(join(ROOT, "shared"), join(dest, "shared"), { recursive: true });
  const mPath = join(dest, "agent-manifest.json");
  const m = readJson(mPath);
  m.endpoint = site.url;
  if (site.hub) {
    if (m.peers) m.peers.devices = DEVICES;
    const nPath = join(dest, m.networks[0].hocon);
    const n = readJson(nPath);
    for (const a of n.tools) {
      a.tools = (a.tools || []).map((t) => {
        if (typeof t !== "string") return t;
        const k = Object.keys(LOCAL).find((l) => t.startsWith(l));
        return k ? LOCAL[k] + t.slice(k.length) : t;
      });
    }
    writeJson(nPath, n);
  } else {
    if (m.rpc) m.rpc.trusted_origins = [new URL(HUB_URL).origin];
  }
  writeJson(mPath, m);
  mkdirSync(join(dest, ".well-known"), { recursive: true });
  writeJson(join(dest, ".well-known", "agent-manifest.json"), m);
}

writeFileSync(join(out, ".nojekyll"), "");

const files = [];
const walk = (d) => { for (const f of readdirSync(d)) { const p = join(d, f); if (statSync(p).isDirectory()) walk(p); else files.push(p); } };
for (const site of SITES) walk(join(out, site.dir));
const build = createHash("sha256").update(files.sort().map((f) => readFileSync(f)).join("\u0000")).digest("hex").slice(0, 10);
const stampJs = (src) => src.replace(/((?:from|import)\s*\(?\s*)"(\.{1,2}\/[^"?]+\.js)"/g, `$1"$2?v=${build}"`);
for (const f of files) {
  if (f.endsWith(".js")) writeFileSync(f, stampJs(readFileSync(f, "utf8")));
  if (f.endsWith("index.html")) {
    let html = readFileSync(f, "utf8")
      .replace(/(href|src)="((?!https?:|data:|\/\/)[^"?]+\.(?:css|js))"/g, `$1="$2?v=${build}"`)
      .replace("<meta charset=\"utf-8\">", `<meta charset="utf-8">\n  <meta name="oaw-build" content="${build}">`);
    writeFileSync(f, html);
  }
}

const landing = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Open Agentic Device Directory</title>
  <style>
    :root { color-scheme: dark; }
    body { margin: 0; font: 16px/1.55 ui-sans-serif, system-ui, sans-serif; background: #0a0e12; color: #e8eef2; display: grid; place-items: center; min-height: 100vh; }
    main { max-width: 820px; padding: 36px 28px; }
    h1 { font-size: 30px; margin: 0 0 8px; letter-spacing: -.03em; }
    .kick { color: #a3e635; font-size: 12px; font-weight: 800; letter-spacing: .12em; text-transform: uppercase; margin: 0 0 10px; }
    p { color: #93a3ad; }
    .cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(250px, 1fr)); gap: 14px; margin-top: 24px; }
    a.card { display: block; padding: 18px; border-radius: 14px; text-decoration: none; color: inherit; border: 1px solid #1e2830; background: #10161c; transition: border-color .15s; }
    a.card:hover { border-color: #a3e635; }
    a.card.hub { background: #121a10; border-color: #65a30d; }
    a.card.op { border-color: #1e40af; background: #0e1524; }
    a.card.sample { border-color: #6d28d9; background: #140f22; }
    strong { display: block; font-size: 17px; margin-bottom: 4px; }
    .tag { font-size: 11px; font-weight: 800; letter-spacing: .08em; text-transform: uppercase; color: #a3e635; }
    a.card.op .tag { color: #60a5fa; }
    a.card.sample .tag { color: #a78bfa; }
    .links { display: flex; gap: 10px; flex-wrap: wrap; margin-top: 20px; }
    .links a { color: #e8eef2; text-decoration: none; padding: 8px 14px; border-radius: 999px; border: 1px solid #1e2830; background: #10161c; font-size: 14px; }
    .links a:hover { border-color: #a3e635; }
    code { font-family: ui-monospace, Menlo, monospace; font-size: 13px; color: #a3e635; }
  </style>
</head>
<body>
  <main>
    <p class="kick">Open Agentic Devices</p>
    <h1>Lease any device — agents, operators, fleets.</h1>
    <p>A lessee's agent queries a pluggable directory of independent agentic device sites and service-provider operators, compares lease quotes with safety envelopes, negotiates the rate and asks you to approve — all in your browser. Bring your own model with Mozilla Otari, run Gemini Nano on-device, or use Demo Mode with no key.</p>
    <div class="cards">
      <a class="card hub" href="device-hub/"><span class="tag">Directory</span><strong>OpenAgentic Device Directory</strong>Type a need; agents write the lease RFQ, discover subscribers from published manifests, compare quotes with envelopes and negotiate.</a>
      <a class="card" href="lab-oven/"><span class="tag">Device</span><strong>Lab Oven A</strong>Precision bench oven · heat · Lab 2 · 250 °C envelope · static data source.</a>
      <a class="card" href="floorbot/"><span class="tag">Device</span><strong>FloorBot 3</strong>Autonomous scrubber · clean · Atrium · 1.2 m/s speed envelope · static data source.</a>
      <a class="card op" href="northwing-ops/"><span class="tag">Operator</span><strong>Northwing Ops</strong>Service provider controlling 4 units (lock, sense, clean, lift) across Lobby, Lab 2, Atrium, Bay 3.</a>
      <a class="card sample" href="gate-lock/"><span class="tag">Sample</span><strong>Main Gate Lock</strong>External plug-in demo: same contract, inventory fetched over HTTP from a swappable data source.</a>
      <a class="card" href="device-hub/join.html"><span class="tag">Guide</span><strong>How to join</strong>Publish a manifest, expose quote_lease, paste your URL in the hub — any site can subscribe.</a>
    </div>
    <nav class="links" aria-label="Project links">
      <a href="https://github.com/isgudtek/open-agentic-devices" target="_blank" rel="noopener">Source code on GitHub</a>
    </nav>
    <p>Start with the Directory and click <em>Run lease search</em>: subscribers quote side by side with their safety envelopes, you compare totals and telemetry, choose one, and the hub negotiates and asks you to approve the lease.</p>
  </main>
</body>
</html>
`;
writeFileSync(join(out, "index.html"), landing);

console.log(`Built ${out}  (build ${build})`);
console.log(`  Hub:      ${HUB_URL}`);
console.log(`  Devices:  ${DEVICES.join(" , ")}  (trust ${new URL(HUB_URL).origin})`);
if (!existsSync(join(out, "device-hub", "shared", "oaw-core.js"))) throw new Error("shared/ was not copied");
