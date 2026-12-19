/**
 * OpenAgentic Device Directory (lease hub) — flagship UX screen.
 * intake_agent -> discovery_agent -> planner_agent, driving device/operator sites over postMessage RPC.
 */
import { AgentRuntime, RpcClient, serveRpc, exposeGlobal, fetchJson, validateManifest, OawError, uid } from "./shared/oaw-core.js?v=3479cabaa5";
import { h, $, money, createStream, createApproval, createConsent, createSettings, createStatusPill, createInspector } from "./shared/oaw-ui.js?v=3479cabaa5";
import * as H from "./shared/device-logic.js?v=3479cabaa5";

const BUILD = document.querySelector('meta[name="oaw-build"]')?.content || "dev";
const manifest = await (await fetch("./agent-manifest.json", { cache: "no-store" })).json();
const network = await (await fetch(`./${manifest.networks[0].hocon}`, { cache: "no-store" })).json();
const host = (u) => { try { return new URL(u).host; } catch { return u; } };
const originOf = (u) => new URL(u).origin;
const numOrNull = (v) => (Number.isFinite(Number(v)) && v != null && v !== "" ? Number(v) : null);

/* ----------------------------------------------------------------- state */

const DEVICES_KEY = "devices.hub.custom.v1";
const ORDERS_KEY = "devices.hub.orders.v1";
const loadJson = (k, d) => { try { const v = JSON.parse(localStorage.getItem(k) || "null"); return v ?? d; } catch { return d; } };
const isLoopback = (u) => { try { return ["localhost", "127.0.0.1", "[::1]"].includes(new URL(u).hostname); } catch { return false; } };
const pageIsLocal = isLoopback(location.href);
const trimUrl = (u) => String(u).replace(/\/+$/, "");
const published = (manifest.peers?.devices || []).map(trimUrl);
let custom = loadJson(DEVICES_KEY, []).map(trimUrl);
const skipped = custom.filter((u) => !pageIsLocal && isLoopback(u));
let registry = [...new Set([...published, ...custom.filter((u) => !skipped.includes(u))])];
const saveCustom = () => localStorage.setItem(DEVICES_KEY, JSON.stringify(custom));
let orders = loadJson(ORDERS_KEY, []);
const discovered = new Map(); // url -> entry
const contacted = new Set();
let deal = null;
let busy = false;
let preview = null;

const stream = createStream($("#stream"));
const approve = createApproval();
const consent = createConsent();

/* ------------------------------------------------- split view + peer windows */

const frames = new Map();
const clients = new Map();
const shortName = (url) => (discovered.get(trimUrl(url))?.name || host(url)).split(" — ")[0];

function frameFor(url) {
  const key = trimUrl(url);
  let f = frames.get(key);
  if (!f) {
    const u = new URL(`${key}/`);
    u.searchParams.set("embedded", "1");
    if (BUILD !== "dev") u.searchParams.set("v", BUILD);
    const el = h("iframe", { src: u.href, title: `${shortName(key)} (live)`, class: "peer-frame" });
    const wrap = h("div", { class: "peer" },
      h("div", { class: "peer-label" },
        h("strong", { text: shortName(key) }),
        h("span", { class: "oaw-muted small", text: ` ${host(key)}${new URL(key).pathname}` })),
      el);
    f = { el, wrap, origin: originOf(key) };
    frames.set(key, f);
    $("#splitFrame").append(wrap);
    const c = clients.get(key);
    if (c) c.ready = false;
  }
  return f;
}
function openSplit(urls) {
  for (const u of [].concat(urls)) frameFor(u);
  $("#splitTitle").textContent = frames.size > 1 ? `${frames.size} sites, live` : [...frames.keys()].map(host).join("");
  document.body.classList.add("split-on");
  $("#splitBtn").setAttribute("aria-pressed", "true");
  $("#splitBtn").textContent = "Close Split-View";
}
function closeSplit() {
  document.body.classList.remove("split-on");
  for (const [key, f] of frames) { f.wrap.remove(); const c = clients.get(key); if (c) c.ready = false; }
  frames.clear();
  $("#splitBtn").setAttribute("aria-pressed", "false");
  $("#splitBtn").textContent = "Open Devices Split-View";
}
const defaultDevice = () => registry[0] || published[0];
$("#splitBtn").addEventListener("click", () => (document.body.classList.contains("split-on") ? closeSplit() : openSplit(registry)));

/* Agent log drawer: off by default so the page reads like a normal site. */
const logDrawer = $("#logDrawer");
const setLogOpen = (open) => {
  logDrawer.hidden = !open;
  document.body.classList.toggle("log-open", open);
  $("#logBtn").setAttribute("aria-pressed", String(open));
  $("#logBtn").textContent = open ? "Hide log" : "Agent log";
};
$("#logBtn").addEventListener("click", () => setLogOpen(logDrawer.hidden));
$("#logClose").addEventListener("click", () => setLogOpen(false));

function peerWindow(url) {
  const key = trimUrl(url);
  const f = frames.get(key);
  if (f?.el.contentWindow) return f.el.contentWindow;
  return null;
}

async function peer(url) {
  const key = trimUrl(url);
  if (!peerWindow(key)) openSplit(key);
  let c = clients.get(key);
  if (!c) {
    c = new RpcClient({ origin: originOf(key), getWindow: () => peerWindow(key), onEvent: (ev) => onRemote(ev, key) });
    clients.set(key, c);
  }
  if (!c.ready) {
    const w = peerWindow(key);
    if (!w) throw new OawError("NO_PEER", `Open ${shortName(key)} in the split-view to talk to it.`);
    const t0 = performance.now();
    const info = await c.connect();
    c.ready = true;
    runtime.emit({ type: "rpc", direction: "out", method: "ping", origin: key, ms: Math.round(performance.now() - t0), ok: true });
    runtime.emit({ type: "note", text: `Connected to ${info?.name || shortName(key)} (${host(key)})` });
  }
  return c;
}
function onRemote(ev, key) {
  if (ev.state === "pending") {
    stream.add({ type: "note", agent: host(key), text: `approve or reject "${ev.tool}" on ${shortName(key)}` });
  }
}
async function contact(origin, purpose) {
  if (origin === location.origin || contacted.has(origin)) return;
  const d = await consent({ origin, purpose });
  runtime.emit({ type: "consent", origin, decision: d ? (d === "session" ? "allowed for session" : "allowed once") : "denied" });
  if (!d) throw new OawError("CONSENT", `Visitor declined contact with ${host(origin)}.`);
  if (d === "session") contacted.add(origin);
}

/* ------------------------------------------------------------- discovery */

async function discoverOne(url) {
  const base = trimUrl(url);
  const entry = discovered.get(base) || { url: base, error: null, ok: false };
  try {
    const origin = originOf(base);
    await contact(origin, `Fetch ${host(base)}'s public agent manifest to see if it can quote this lease, then send it the RFQ.`);
    const m = await fetchJson(`${base}/agent-manifest.json`).catch(() => fetchJson(`${base}/.well-known/agent-manifest.json`));
    const checks = validateManifest(m);
    const net = m.networks?.[0];
    const n = net ? await fetchJson(`${base}/${net.hocon}`) : null;
    const ok = checks.every((c) => c.ok)
      && (m.capabilities || []).includes(manifest.peers?.required_capability || "device.lease");
    Object.assign(entry, {
      name: m.name, ok, manifest: m, network: n, checks,
      capabilities: m.capabilities || [],
      kind: (m.description || "").toLowerCase().includes("operator") || (m.capabilities || []).some((c) => c.startsWith("fleet")) ? "operator" : "device",
      error: ok ? null : (checks.find((c) => !c.ok)?.detail || `missing ${manifest.peers?.required_capability || "device.lease"}`),
    });
  } catch (e) {
    entry.ok = false;
    entry.error = e.message;
  }
  discovered.set(base, entry);
  drawDirectory();
  return entry;
}

/* --------------------------------------------------------------- agentImpl */

const agentImpl = {
  intake_agent: {
    prompt: ({ request }) => `Lease request:\n${request}`,
    deterministic: (input) => H.intakeDeterministic(input),
    normalize: (out, input) => H.normalizeRfq(out, input),
  },
  discovery_agent: {
    deterministic: (input) => H.discoveryDeterministic(input),
    prompt: ({ rfq, devices }) => `RFQ: ${JSON.stringify(rfq)}\nRegistered subscribers: ${JSON.stringify(devices)}`,
  },
  planner_agent: {
    deterministic: (input) => H.plannerDeterministic(input),
    prompt: ({ rfq, quote, round, history }) => `Round ${round} of ${H.MAX_ROUNDS}.\nRFQ: ${JSON.stringify(rfq)}\nSubscriber's current quote: ${JSON.stringify(quote)}\nHistory: ${JSON.stringify(history)}`,
  },
};


/** Unwrap peer callTool responses: dual {ok,status,result} or hotel {status,result}. */
function peerResult(r, what) {
  if (!r || typeof r !== "object") throw new OawError("RPC", `${what}: empty response`);
  if (r.ok === false || r.status === "failed" || r.status === "declined" || r.status === "rejected") {
    throw new OawError(r.code || "PEER_TOOL", `${what}: ${r.error || r.status || "failed"}`);
  }
  return r.result !== undefined ? r.result : r;
}

/* ----------------------------------------------------------------- tools */

const tools = {
  discover_devices: {
    effect: "read",
    title: "Discover devices",
    description: "Fetch manifests for registered subscribers and check the device.lease capability.",
    input_schema: { type: "object", properties: {} },
    async handler() {
      const list = [];
      for (const url of registry) list.push(await discoverOne(url));
      return { devices: list.map((d) => ({ url: d.url, name: d.name, ok: d.ok, error: d.error, capabilities: d.capabilities, kind: d.kind })) };
    },
  },
  request_lease_quote: {
    effect: "read",
    title: "Request a lease quote",
    description: "RPC quote_lease with log:false — the subscriber prices the window but writes nothing.",
    input_schema: {
      type: "object",
      required: ["device_url", "rfq"],
      properties: { device_url: { type: "string" }, rfq: { type: "object" } },
    },
    async handler({ device_url, rfq }) {
      const c = await peer(device_url);
      const r = await c.call("callTool", { tool: "quote_lease", args: { rfq, log: false, caller_agent: "planner_agent" } });
      return peerResult(r, `Quote from ${shortName(device_url)}`);
    },
  },
  send_counter_offer: {
    effect: "read",
    title: "Send counter-offer",
    description: "RPC negotiate_lease on an open quote. Max 3 rounds; never above budget.",
    input_schema: {
      type: "object",
      required: ["device_url", "quote_id", "counter_price"],
      properties: {
        device_url: { type: "string" },
        quote_id: { type: "string" },
        counter_price: { type: "number" },
        message: { type: "string" },
      },
    },
    async handler({ device_url, quote_id, counter_price, message }) {
      const c = await peer(device_url);
      const r = await c.call("callTool", { tool: "negotiate_lease", args: { quote_id, counter_price, message } });
      return peerResult(r, "Negotiation");
    },
  },
  confirm_lease: {
    effect: "write",
    title: "Confirm the lease",
    description: "RPC confirm_lease on the chosen subscriber. The subscriber owns the irreversible approval.",
    input_schema: {
      type: "object",
      required: ["device_url", "quote_id", "total"],
      properties: {
        device_url: { type: "string" },
        quote_id: { type: "string" },
        total: { type: "number" },
        max_budget: { type: ["number", "null"] },
      },
    },
    detail({ device_url, quote_id, total, max_budget }) {
      const row = deal?.quotes?.find((q) => trimUrl(q.url) === trimUrl(device_url));
      const q = row?.quote || {};
      return {
        summary: `Lease ${q.device || "the device"} at ${q.operator || host(device_url)} for ${money(total)}. The subscriber will then run its own irreversible confirmation.`,
        lines: [
          ["Subscriber", q.operator || q.device || host(device_url)],
          ["Unit", q.device || "—"],
          ["Window", `${q.window_start || "—"} → ${q.window_end || "—"}`],
          ["Hours", String(q.duration_hours ?? "—")],
          ["Envelope", q.envelope ? Object.entries(q.envelope).map(([k, v]) => `${k}=${v}`).join(" · ") : "—"],
          ["Quote", quote_id],
          ["Your budget", max_budget != null ? money(max_budget) : "none"],
          ...(deal?.quotes?.length > 1
            ? [["Compared with", deal.quotes.filter((x) => trimUrl(x.url) !== trimUrl(device_url)).map((x) => `${x.short} ${x.quote ? money(x.quote.total) : "(no quote)"}`).join(", ")]]
            : []),
        ],
      };
    },
    async handler({ device_url, quote_id, total }) {
      const c = await peer(device_url);
      const r = await c.call("callTool", { tool: "confirm_lease", args: { quote_id, total } });
      const result = peerResult(r, "Confirm lease");
      const o = { ...result, quote_id, device_url, device: deal?.quote?.device || host(device_url), placed: new Date().toISOString() };
      orders = [o, ...orders].slice(0, 40);
      localStorage.setItem(ORDERS_KEY, JSON.stringify(orders));
      drawOrders();
      return o;
    },
  },
  list_leases: {
    effect: "read",
    title: "List leases",
    description: "Local lease orders stored in this browser.",
    input_schema: { type: "object", properties: {} },
    async handler() { return { orders }; },
  },
};

const runtime = new AgentRuntime({
  site: "device-hub",
  manifest,
  network,
  agentImpl,
  tools,
  settingsKey: "devices.hub.oaw.settings.v1",
  approve,
});

runtime.on((e) => stream.add(e));

/* --------------------------------------------------------------- UI: steps */

const STEPS = ["Intake", "Discovery", "Quotes", "Choose", "Negotiate", "Approve", "Confirmed"];
function drawSteps() {
  const box = $("#steps");
  if (!deal) { box.replaceChildren(); return; }
  box.replaceChildren(...STEPS.map((s) => h("li", { class: deal.steps[s] || "", text: s })));
}
function step(name, state) { deal.steps[name] = state; drawSteps(); }

/* --------------------------------------------------------------- UI: deal */

function drawDeal() {
  const box = $("#deal");
  if (!deal) {
    box.replaceChildren(h("p", { class: "empty", text: "Tell us what you need in plain language. We'll find matching devices, compare quotes, and only lease after you approve." }));
    return;
  }
  const kids = [];
  if (deal.rfq) {
    kids.push(h("div", { class: "rfq-box" },
      h("p", { class: "kicker", text: "Lease RFQ" }),
      h("div", { class: "rfq-grid" },
        ...[
          ["Capability", deal.rfq.capability || "any"],
          ["Zone", deal.rfq.zone || "any"],
          ["Window", `${deal.rfq.window_start || "—"} → ${deal.rfq.window_end || "—"}`],
          ["Hours", String(deal.rfq.duration_hours ?? "—")],
          ["Qty", String(deal.rfq.qty ?? 1)],
          ["Budget", deal.rfq.max_budget != null ? money(deal.rfq.max_budget) : "none"],
          ["Prefs", (deal.rfq.prefs || []).join(", ") || "—"],
        ].flatMap(([k, v]) => [h("div", {}, h("dt", { text: k }), h("dd", { text: v }))]))));
  }
  if (deal.quotes?.length) {
    kids.push(h("div", { class: "quotes" }, ...deal.quotes.map((row) => quoteCard(row))));
  }
  if (deal.choice && deal.quote) {
    const q = deal.quote;
    if (deal.result?.ok) {
      kids.push(h("div", { class: "result-banner ok" },
        h("div", { class: "result-icon", text: "✓" }),
        h("div", {},
          h("p", { class: "result-title", text: "Lease confirmed" }),
          h("p", { class: "result-text", text: deal.result.text }),
          h("div", { class: "result-meta" },
            h("span", { text: `Ref ${deal.result.lease_id || q.quote_id}` }),
            h("span", { text: q.device || "device" }),
            h("span", { text: `${q.window_start} → ${q.window_end}` }),
            h("span", { text: money(q.total, q.currency) })),
          h("p", { class: "result-hint", text: "It also appears under Your leases below. Nothing else is required." }),
        )));
    } else if (deal.result && deal.result.ok === false) {
      kids.push(h("div", { class: "result-banner bad" },
        h("div", { class: "result-icon", text: "✕" }),
        h("div", {},
          h("p", { class: "result-title", text: "Not leased" }),
          h("p", { class: "result-text", text: deal.result.text }),
        )));
    } else {
      kids.push(h("div", { class: "confirm-bar" },
        h("div", {},
          h("p", { class: "label", text: "Ready to lease" }),
          h("p", { class: "total", text: money(q.total, q.currency) }),
          h("p", { class: "oaw-muted small", text: `${q.device || "device"} · ${q.window_start} → ${q.window_end}` })),
        h("div", { class: "oaw-row" },
          h("button", {
            class: "oaw-btn primary", type: "button",
            text: `Approve lease at ${money(q.total, q.currency)}`,
            onclick: () => confirmLease(),
          }))));
    }
  }
  if (deal.history?.length > 1) {
    kids.push(h("ol", { class: "qhist" }, ...deal.history.map((x) => h("li", { class: x.by },
      `${x.by === "lessee" ? "You" : "Subscriber"}: ${money(x.price)}${x.note ? ` · ${x.note}` : ""}`))));
  }
  if (deal.error) kids.push(h("p", { class: "qmsg", text: deal.error }));
  box.replaceChildren(...kids);
}

function quoteCard(row) {
  const q = row.quote;
  const picked = deal.choice && trimUrl(deal.choice) === trimUrl(row.url);
  if (!q) {
    return h("div", { class: "quote-card" },
      h("h3", {}, h("span", { text: row.name || row.short }), h("span", { class: "dot offline", title: row.error || "no quote" })),
      h("p", { class: "qmsg", text: row.error || (row.pending ? "Quoting…" : "No quote.") }));
  }
  const env = q.envelope ? Object.entries(q.envelope).map(([k, v]) => `${k}=${v}`).join(" · ") : "";
  return h("div", { class: `quote-card${picked ? " pick" : ""}` },
    h("h3", {},
      h("span", { text: q.device || row.short }),
      h("span", { class: `dot ${q.telemetry?.status || "quoted"} pulse`, title: q.telemetry?.status || "" })),
    h("p", { class: "who", text: [q.operator, q.zone].filter(Boolean).join(" · ") || row.short }),
    h("div", { class: "quote-total" },
      h("span", { class: "num xl", text: money(q.total, q.currency) }),
      h("span", { class: "per", text: `$${q.hourly_rate}/h × ${q.duration_hours}h` })),
    h("p", { class: "window", text: `${q.window_start} → ${q.window_end}` }),
    env ? h("div", { class: "env-mini", text: `envelope · ${env}` }) : null,
    h("div", { class: "tele-line" },
      h("span", {}, "status ", h("b", { text: q.telemetry?.status || "—" })),
      h("span", {}, "battery ", h("b", { text: q.telemetry?.battery != null ? `${Math.round(q.telemetry.battery * 100)}%` : "—" })),
      q.floor ? h("span", {}, "floor ", h("b", { text: money(q.floor, q.currency) })) : null),
    h("div", { class: "badges" }, ...(H.quoteBadges(q, deal.quotes.filter((x) => x.quote).map((x) => x.quote), deal.rfq?.max_budget)
      .map((b) => h("span", { class: `badge ${b.cls}`, text: b.text })))),
    q.message ? h("p", { class: "qmsg", text: q.message }) : null,
    h("div", { class: "quote-actions" },
      !deal.choice || picked
        ? h("button", {
          class: `oaw-btn ${picked ? "" : "primary"}`, type: "button",
          text: picked ? "Chosen" : "Choose this lease",
          onclick: () => { deal.choice = row.url; deal.quote = q; step("Choose", "done"); step("Negotiate", "active"); drawDeal(); },
        })
        : h("button", { class: "oaw-btn", type: "button", text: "Switch", onclick: () => { deal.choice = row.url; deal.quote = q; drawDeal(); } }),
      picked && !deal.result
        ? h("button", {
          class: "oaw-btn", type: "button", text: "Let the agent pick",
          onclick: () => {
            const best = H.rankQuotes(deal.quotes.filter((x) => x.quote).map((x) => ({ ...x.quote, url: x.url })), deal.rfq?.max_budget)[0];
            if (best) { deal.choice = best.url; deal.quote = best; drawDeal(); }
          },
        })
        : null));
}

/* ------------------------------------------------------------- UI: directory */

function drawDirectory() {
  const box = $("#devices");
  const list = [...discovered.values()];
  $("#dirCount").textContent = list.length ? `· ${list.length} registered` : "";
  if (!list.length) {
    box.replaceChildren(h("p", { class: "oaw-muted small", text: "Run a lease search to discover subscribers, or add a device URL below." }));
    return;
  }
  box.replaceChildren(...list.map((d) => {
    const caps = (d.capabilities || []).filter((c) => c !== "device.lease" && !c.startsWith("device."));
    const isOp = d.kind === "operator" || (d.manifest?.peers?.devices?.length > 1);
    const controls = d.manifest?.peers?.devices?.length || 0;
    return h("button", {
      class: "dev-card", type: "button",
      onclick: () => { preview = d; drawPreview(); },
    },
      h("div", { class: "row" },
        h("h3", {},
          h("span", { class: `dot ${d.ok ? "available" : "offline"}`, title: d.ok ? "reachable" : d.error || "unreachable" }),
          h("span", { text: d.name || host(d.url) })),
        h("span", { class: `kind ${isOp ? "operator" : "device"}`, text: isOp ? "operator" : "device" })),
      h("div", { class: "meta" },
        h("span", { text: host(d.url) }),
        d.ok ? null : h("span", { text: d.error || "unreachable", style: "color:var(--dev-bad)" })),
      caps.length ? h("div", { class: "caps" }, ...caps.slice(0, 5).map((c) => h("span", { class: "cap", text: c }))) : null,
      isOp && controls
        ? h("div", { class: "row" },
          h("span", { class: "oaw-muted small", text: "controls" }),
          h("span", { class: "roster-n", text: String(controls) }))
        : null,
      h("div", { class: "tele" },
        h("span", {}, h("b", { text: d.ok ? "online" : "offline" })),
        h("span", {}, h("b", { text: (d.capabilities || []).includes("device.lease") ? "device.lease ✓" : "no lease" }))));
  }));
}

function drawPreview() {
  const box = $("#preview");
  if (!preview) { box.hidden = true; return; }
  const d = preview;
  box.hidden = false;
  box.replaceChildren(
    h("p", { class: "qkicker", text: d.ok ? "Subscriber preview" : "Unreachable" }),
    h("strong", { text: d.name || host(d.url) }),
    h("p", { class: "oaw-muted small", text: d.url }),
    d.checks ? h("ul", { class: "oaw-checks" }, ...d.checks.slice(0, 8).map((c) => h("li", { class: c.ok ? "ok" : "bad", text: `${c.ok ? "✓" : "✗"} ${c.check}` }))) : null,
    h("div", { class: "oaw-row" },
      h("button", { class: "oaw-btn small", type: "button", text: "Check again", onclick: () => discoverOne(d.url) }),
      h("button", { class: "oaw-btn small ghost", type: "button", text: "Close", onclick: () => { preview = null; drawPreview(); } })));
}

function drawOrders() {
  const box = $("#orders");
  if (!orders.length) {
    box.replaceChildren(h("p", { class: "empty", text: "No leases yet. Approved leases appear here with their subscriber and window." }));
    return;
  }
  box.replaceChildren(...orders.map((o) => h("li", {},
    h("div", { class: "who" },
      h("strong", { text: o.device || o.device_id || "Device" }),
      h("span", { text: [o.operator, o.window_start, o.window_end].filter(Boolean).join(" · ") })),
    h("span", { class: `st ${o.status === "leased" ? "leased" : "held"}`, text: o.status || "leased" }),
    h("span", { class: "amt", text: money(o.total, o.currency) }))));
}

/* ------------------------------------------------------------------ act */

async function act(fn) {
  if (busy) return;
  busy = true;
  try {
    const r = await fn();
    stream.add({ type: "note", agent: "hub", text: typeof r === "string" ? r : JSON.stringify(r)?.slice(0, 200) });
    return r;
  } catch (e) {
    stream.add({ type: "error", text: `${e.message}` });
    if (deal) deal.error = e.message;
    drawDeal();
    return null;
  } finally {
    busy = false;
  }
}

/** Close the deal: hub confirm (write + approval) then set a clear terminal state. */
async function confirmLease() {
  if (!deal?.choice || !deal?.quote || busy) return;
  const q = deal.quote;
  setSearchBusy(true, "Approving lease (two confirmations)…");
  const r = await act(() => runtime.callTool("confirm_lease", {
    device_url: deal.choice, quote_id: q.quote_id, total: q.total, max_budget: deal.rfq?.max_budget,
  }));
  if (!r) { setSearchBusy(false, "Confirmation cancelled or failed — see Agent log."); return; }
  const payload = r.status === "succeeded" ? r.result : r;
  const leaseId = payload?.lease_id || q.quote_id;
  const device = payload?.device || q.device || shortName(deal.choice);
  const win = payload?.window_start ? `${payload.window_start} → ${payload.window_end}` : `${q.window_start} → ${q.window_end}`;
  deal.result = {
    ok: true,
    lease_id: leaseId,
    text: `Leased ${device} for ${win} at ${money(payload?.total ?? q.total, payload?.currency || q.currency)}.`,
  };
  step("Approve", "done");
  step("Confirmed", "done");
  runtime.emit({ type: "run_end", ok: true, summary: deal.result.text });
  drawSteps();
  drawDeal();
  setSearchBusy(false, "Lease confirmed ✓");
}

function setSearchBusy(on, msg) {
  const btn = $("#runBtn");
  if (btn) {
    btn.classList.toggle("is-loading", !!on);
    btn.disabled = !!on;
    btn.setAttribute("aria-busy", on ? "true" : "false");
  }
  const st = $("#searchStatus");
  if (st) {
    if (on) st.innerHTML = `<span class="spin" aria-hidden="true"></span>${msg || "Working…"}`;
    else if (msg) st.textContent = msg;
    else st.textContent = "";
  }
}

/* ------------------------------------------------------------- run search */

async function runSearch(prompt) {
  if (busy) throw new OawError("BUSY", "A search is already running.");
  deal = { prompt, steps: {}, history: [], rfq: null, quotes: [], choice: null, quote: null, result: null, error: null };
  runtime.emit({ type: "run_start", prompt });
  drawDeal();
  drawSteps();
  setSearchBusy(true, "Parsing request…");
  const ok = (r, label) => {
    if (!r) throw new OawError("EMPTY", `${label} returned nothing.`);
    // Unwrap runtime.callTool envelope {status, requestId, result} like the hotel hub.
    if (r.status === "failed" || r.status === "declined" || r.status === "rejected") {
      throw new OawError(r.code || "TOOL_FAILED", `${label}: ${r.error || r.status}`);
    }
    const payload = r.status === "succeeded" ? r.result : r;
    stream.add({ type: "note", agent: "hub", text: `${label} ✓` });
    return payload;
  };
  try {
    step("Intake", "active");
    // Prefer form fields when present (structured entry), else parse free text.
    const cap = $("#cap").value || null;
    const zone = $("#zone").value.trim() || null;
    const ws = $("#winStart").value || null;
    const we = $("#winEnd").value || null;
    const budget = numOrNull($("#budget").value);
    let rfq;
    if (cap || zone || ws || we) {
      rfq = H.normalizeRfq({
        capability: cap, zone,
        window_start: ws?.replace(" ", "T"), window_end: we?.replace(" ", "T"),
        duration_hours: ws && we ? H.hoursBetween(ws, we) : 2,
        qty: 1, max_budget: budget, currency: "USD", prefs: [],
      }, { request: prompt });
      stream.add({ type: "note", agent: "intake_agent", text: `RFQ from form: ${rfq.capability || "any"} · ${rfq.window_start} → ${rfq.window_end}` });
    } else {
      const pick = await runtime.runAgent("intake_agent", { request: prompt }, {});
      rfq = H.normalizeRfq(pick, { request: prompt });
      stream.add({ type: "note", agent: "intake_agent", text: `RFQ: ${rfq.capability || "any"} · ${rfq.window_start || "—"} → ${rfq.window_end || "—"}` });
    }
    deal.rfq = rfq;
    step("Intake", "done");
    step("Discovery", "active");

    setSearchBusy(true, "Discovering subscribers…");
    const found = ok(await runtime.callTool("discover_devices", {}), "Discovery").devices;
    const eligible = found.filter((d) => d.ok);
    if (!eligible.length) throw new OawError("NO_PEERS", "No reachable subscriber publishes device.lease.");

    const pick = await runtime.runAgent("discovery_agent", {
      rfq,
      devices: eligible.map(({ url, name, capabilities, kind }) => ({ url, name, capabilities, kind })),
    }, { from: "intake_agent" });
    const shortlist = H.normalizeShortlist(pick, { rfq, devices: eligible }).shortlist;
    runtime.emit({ type: "note", agent: "discovery_agent", text: `Shortlisted ${shortlist.map((s) => shortName(s)).join(", ")}` });
    step("Discovery", "done");
    step("Quotes", "active");
    runtime.emit({ type: "handoff", from: "discovery_agent", to: "planner_agent" });

    setSearchBusy(true, "Requesting quotes…");
    deal.quotes = shortlist.map((url) => {
      const d = discovered.get(trimUrl(url));
      return { url: trimUrl(url), name: d?.name || shortName(url), short: shortName(url), quote: null, error: null, pending: true };
    });
    drawDeal();

    await Promise.all(deal.quotes.map(async (row) => {
      try {
        const q = ok(await runtime.callTool("request_lease_quote", { device_url: row.url, rfq }), `Quote from ${row.short}`);
        if (q?.status === "rejected") row.error = q.message || q.reason || "Rejected.";
        else row.quote = q;
      } catch (e) {
        row.error = e.message;
      } finally {
        row.pending = false;
      }
    }));
    drawDeal();

    const options = deal.quotes.filter((r) => r.quote);
    if (!options.length) throw new OawError("NO_QUOTES", `No subscriber could quote this. ${deal.quotes.map((r) => `${r.short}: ${r.error}`).join("; ")}`);
    runtime.emit({ type: "note", agent: "planner_agent", text: `Quotes: ${deal.quotes.map((r) => `${r.short} ${r.quote ? money(r.quote.total) : "no quote"}`).join(" · ")}` });
    step("Quotes", "done");
    step("Choose", "active");

    // Auto-pick best within budget so the demo flows; the human can switch.
    const best = H.rankQuotes(options.map((r) => ({ ...r.quote, url: r.url })), rfq.max_budget)[0];
    deal.choice = trimUrl(best.url);
    deal.quote = best;
    step("Choose", "done");
    step("Negotiate", "active");
    drawDeal();

    // Negotiate only if over budget.
    if (rfq.max_budget != null && deal.quote.total > rfq.max_budget) {
      let round = 1;
      let current = deal.quote;
      while (round <= H.MAX_ROUNDS && current.total > rfq.max_budget) {
        const dec = await runtime.runAgent("planner_agent", { rfq, quote: current, round, history: deal.history }, { from: "discovery_agent" });
        const d = H.enforceBuyerPolicy(dec, { price: current.total, budget: rfq.max_budget, final: !!current.final, round });
        deal.history.push({ by: "lessee", price: d.counter_price ?? current.total, note: d.message });
        if (d.action === "walk_away" || d.action === "accept" && d.counter_price == null && current.total <= rfq.max_budget) {
          if (d.action === "accept") break;
          throw new OawError("WALK_AWAY", d.message || "Above budget — walking away.");
        }
        if (d.action === "counter" && d.counter_price != null) {
          const reply = ok(await runtime.callTool("send_counter_offer", {
            device_url: deal.choice, quote_id: current.quote_id, counter_price: d.counter_price, message: d.message,
          }), "Counter-offer");
          deal.history.push({ by: "subscriber", price: reply?.price ?? current.total, note: reply?.message || reply?.action });
          if (reply && typeof reply === "object" && "total" in reply) current = { ...current, ...reply };
          else current = { ...current, total: d.counter_price, final: reply?.action === "final" };
          deal.quote = current;
          drawDeal();
        }
        round++;
      }
      step("Negotiate", "done");
    } else {
      runtime.emit({ type: "note", agent: "planner_agent", text: "Within budget — no negotiation needed." });
      step("Negotiate", "done");
    }

    step("Approve", "active");
    drawDeal();
    runtime.emit({ type: "run_end", ok: true, summary: `Ready to approve ${deal.quote?.device || "lease"} at ${money(deal.quote?.total)}` });
    return deal;
  } catch (e) {
    if (deal) {
      for (const s of STEPS) if (deal.steps[s] === "active") deal.steps[s] = "failed";
      deal.error = e.message;
    }
    drawSteps();
    drawDeal();
    stream.add({ type: "error", text: `${e.message}` });
    throw e;
  }
}

/* ------------------------------------------------------------------ form */

const EXAMPLES = [
  "2 drones for rooftop patrol 2027-06-12 09:00 to 11:00, budget $60",
  "clean the atrium 2027-06-12 09:00 to 11:00, quiet, budget $50",
  "heat in Lab 2 on 2027-06-12 from 14:00 to 16:00, budget $40",
  "lock the lobby door tonight 22:00 to 23:30, budget $20",
  "camera drone in the atrium tomorrow morning, budget $25",
];
$("#examples").replaceChildren(...EXAMPLES.map((t) => h("button", {
  class: "chip", type: "button", text: t,
  onclick: () => { $("#request").value = t; $("#request").focus(); },
})));

$("#composer").addEventListener("submit", async (e) => {
  e.preventDefault();
  const prompt = $("#request").value.trim();
  if (!prompt || busy) return;
  setSearchBusy(true, "Discovering subscribers…");
  try {
    await runSearch(prompt);
    setSearchBusy(false, "Done — review quotes below, then Approve to lease.");
  } catch {
    setSearchBusy(false, "Something went wrong — see the Agent log.");
  }
});

$("#addDevice").addEventListener("submit", async (e) => {
  e.preventDefault();
  const v = $("#deviceUrl").value.trim();
  if (!v) return;
  const base = trimUrl(v);
  if (!registry.includes(base)) {
    custom.push(base);
    registry = [...new Set([...registry, base])];
    saveCustom();
  }
  $("#deviceUrl").value = "";
  const d = await discoverOne(base).catch((err) => ({ url: base, ok: false, error: err.message, name: host(base), capabilities: [] }));
  $("#deviceMsg").textContent = d.ok ? `Added ${d.name || host(base)}.` : d.error || "Could not reach that URL.";
  $("#deviceMsg").classList.toggle("ok", !!d.ok);
  drawDirectory();
});

/* ------------------------------------------------------------------ boot */

createStatusPill($("#pill"), runtime);
const settings = createSettings({ runtime });
$("#settingsBtn").addEventListener("click", () => settings.open());
const inspector = createInspector({
  getEntries: () => [
    { label: "This hub", url: new URL("agent-manifest.json", location.href).href, manifest, network, cors: "*" },
    ...[...discovered.values()].map((d) => ({ label: d.name || host(d.url), url: `${d.url}/agent-manifest.json`, manifest: d.manifest, network: d.network, cors: d.cors || "*", error: d.error })),
  ],
});
$("#manifestBtn").addEventListener("click", () => inspector.open());

/* ------------------------------------------------------- interoperability */

function getState() {
  return {
    site: "device-hub",
    busy,
    provider: runtime.describeProvider(),
    devices: registry.map((u) => {
      const d = discovered.get(trimUrl(u));
      return { url: u, name: d?.name, ok: d?.ok ?? null, error: d?.error || null };
    }),
    deal: deal && {
      prompt: deal.prompt,
      steps: deal.steps,
      rfq: deal.rfq,
      choice: deal.choice,
      quote: deal.quote,
      quotes: deal.quotes.map((q) => ({ url: q.url, name: q.name, quote: q.quote, error: q.error })),
      history: deal.history,
      result: deal.result,
      error: deal.error,
    },
    leases: orders.map((o) => ({ ...o })),
    stats: { ...runtime.stats },
  };
}

serveRpc({
  runtime,
  trustedOrigins: manifest.rpc?.trusted_origins || [],
  consent: (r) => consent({ ...r, direction: "inbound" }),
  methods: {
    ping: () => ({ site: "device-hub", name: manifest.name, ready: true, provider: runtime.describeProvider().label }),
    manifest: () => manifest,
    getState: () => getState(),
    run: ({ prompt }) => runSearch(String(prompt || "")),
    callTool: ({ tool, args }, ctx) => runtime.callTool(String(tool), args || {}, ctx),
  },
});

exposeGlobal({
  manifest,
  run: (prompt) => runSearch(prompt),
  callTool: (name, args) => runtime.callTool(name, args, { origin: location.origin }),
  getState,
  extra: { discover: (url) => discoverOne(url), openSplit, closeSplit },
});

/* ----------------------------------------------------------------- boot */

drawDeal();
drawDirectory();
drawOrders();
drawSteps();
await runtime.probeNano();
stream.add({
  type: "note",
  text: `Build ${BUILD} · network "${network.metadata.name}" · ${runtime.describeProvider().label} · subscribers: ${registry.map((u) => host(u)).join(", ") || "none"}`,
});
if (skipped.length) {
  stream.add({ type: "note", text: `Ignored saved localhost device(s) on this public page: ${skipped.join(", ")}` });
}
document.body.dataset.ready = "true";
