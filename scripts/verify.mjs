#!/usr/bin/env node
/**
 * Conformance check over HTTP for all five sites (no dependencies).
 *   node scripts/verify.mjs                                    -> hub :62270, devices :62271-62274
 *   node scripts/verify.mjs <hub-url> <device-url> [<device-url> ...]
 */
import { validateManifest } from "../shared/oaw-core.js";

const args = process.argv.slice(2);
const [hubUrl, ...deviceUrls] = args.length
  ? args
  : ["http://localhost:62270/", "http://localhost:62271/", "http://localhost:62272/", "http://localhost:62273/", "http://localhost:62274/"];
const sites = [{ name: "Device Hub", url: hubUrl, hub: true }, ...deviceUrls.map((url, i) => ({ name: `Subscriber ${i + 1}`, url }))];
let failed = 0;
const ok = (cond, msg) => { console.log(`${cond ? "  ✓" : "  ✗"} ${msg}`); if (!cond) failed++; return cond; };

async function get(url) {
  const res = await fetch(url, { headers: { Origin: "https://judge.example" } });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, cors: res.headers.get("access-control-allow-origin"), type: res.headers.get("content-type") || "", json };
}

const loaded = {};
for (const s of sites) {
  console.log(`\n${s.name}  ${s.url}`);
  let m;
  try { m = await get(new URL("agent-manifest.json", s.url).href); } catch (e) { ok(false, `reachable (${e.message})`); continue; }
  ok(m.status === 200, `GET agent-manifest.json → ${m.status}`);
  ok(m.json !== null, "manifest is valid JSON");
  ok(m.cors === "*", `Access-Control-Allow-Origin: ${m.cors}`);
  const wk = await get(new URL(".well-known/agent-manifest.json", s.url).href);
  ok(wk.status === 200 && JSON.stringify(wk.json) === JSON.stringify(m.json), `.well-known/agent-manifest.json alias → ${wk.status}`);
  const net = m.json?.networks?.[0];
  let n = null;
  if (net) {
    n = await get(new URL(net.hocon, s.url).href);
    ok(n.status === 200 && n.json && n.cors === "*", `network ${net.hocon} → ${n.status}, CORS ${n.cors}`);
  }
  const page = await get(s.url);
  ok(page.status === 200 && page.type.includes("text/html"), `index.html → ${page.status}`);
  const core = await get(new URL("shared/oaw-core.js", s.url).href);
  ok(core.status === 200, `shared/oaw-core.js → ${core.status}`);
  const dcss = await get(new URL("shared/device-ui.css", s.url).href);
  ok(dcss.status === 200, `shared/device-ui.css → ${dcss.status}`);
  for (const c of validateManifest(m.json, n?.json)) ok(c.ok, `${c.check}${c.detail ? ` (${c.detail})` : ""}`);
  ok((m.json?.capabilities || []).includes("device.lease"), `publishes device.lease capability`);
  const llm = m.json?.llm_router;
  ok(!!(llm && (llm.base_url || llm.byok_router)), `llm_router present (${llm?.base_url || llm?.byok_router || "missing"})`);
  if (m.json?.name) console.log(`  · ${m.json.name}`);
  loaded[s.name] = m.json;
}

console.log("\nCross-site");
const hub = loaded["Device Hub"];
if (hub) {
  const devices = hub.peers?.devices || [];
  ok(devices.length > 0, `hub registers ${devices.length} subscriber(s)`);
  for (const device of devices) {
    const dm = await get(`${device.replace(/\/+$/, "")}/agent-manifest.json`);
    ok(dm.status === 200 && (dm.json?.capabilities || []).includes(hub.peers?.required_capability || "device.lease"),
      `${device}: reachable, publishes ${hub.peers?.required_capability || "device.lease"}`);
  }
  const hubOrigin = new URL(sites[0].url).origin;
  for (const s of sites.filter((x) => !x.hub && loaded[x.name])) {
    ok((loaded[s.name].rpc?.trusted_origins || []).includes(hubOrigin),
      `${loaded[s.name].name} trusts the hub origin ${hubOrigin} for RPC`);
  }
}
console.log(failed ? `\n${failed} check(s) failed.` : "\nAll checks passed.");
process.exit(failed ? 1 : 0);
