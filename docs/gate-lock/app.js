/**
 * Main Gate Lock — external plug-in sample device site.
 *
 * Same wiring as the first-party devices: the steward prices a lease RFQ, rate_manager
 * negotiates inside the discount floor, reservations runs the board, and the same seven
 * tools are served over window.postMessage. The only difference is the seam:
 * subscriber.json declares data_source { type: "http", base_url: "./mock-api/" }, so
 * createDataSource returns an HttpDataSource and units.json + rates.json arrive over
 * HTTP instead of being bundled under ./data/ — no code change either way.
 */
import { AgentRuntime, serveRpc, exposeGlobal, OawError, uid } from "./shared/oaw-core.js?v=7e890df1a3";
import { h, $, money, createStream, createApproval, createConsent, createSettings, createStatusPill, createInspector } from "./shared/oaw-ui.js?v=7e890df1a3";
import { createDataSource, quoteLease, hoursBetween, clampEnvelope } from "./shared/device-data.js?v=7e890df1a3";
import { configureDevice, normalizeRfq, buildQuote, enforceRatePolicy, estimatorDeterministic, MAX_ROUNDS } from "./shared/device-logic.js?v=7e890df1a3";

const embedded = window.parent !== window || new URLSearchParams(location.search).has("embedded");
document.body.classList.toggle("embedded", embedded);
const BUILD = document.querySelector('meta[name="oaw-build"]')?.content || "dev";
const host = (u) => { try { return new URL(u).host; } catch { return u; } };

/* ------------------------------------------------------------ device + data */

const device = await (await fetch("./subscriber.json", { cache: "no-store" })).json();
configureDevice(device);
document.title = `${device.name} — open agentic device (sample)`;
const theme = device.theme || {};
for (const [k, v] of Object.entries(theme)) if (v) document.documentElement.style.setProperty(`--dev-${k === "primary" ? "lime" : k}`, v);
const manifest = await (await fetch("./agent-manifest.json", { cache: "no-store" })).json();
const network = await (await fetch(`./${manifest.networks[0].hocon}`, { cache: "no-store" })).json();
// The DataSource seam: subscriber.json's data_source decides the backend. Here it is
// { type: "http", base_url: "./mock-api/" }, so units.json and rates.json are fetched
// over HTTP instead of bundled under ./data/ — no code change either way.
const dataSource = createDataSource(device.data_source);
const inventory = await dataSource.getUnits(); // { units: [...] }
const rates = await dataSource.getRates();
const units = inventory.units;
const unit = units[0];

/* ----------------------------------------------------------- page chrome */

$("#deviceName").textContent = device.name;
$("#deviceTag").textContent = device.tagline;
$("#zoneKicker").textContent = `${device.zone} zone · ${device.capability} · ${device.kind}`;
$("#heroName").textContent = device.name;
$("#heroMeta").textContent = `${money(device.base_rate, device.currency)}/hour base · ${Math.round(device.max_discount * 100)}% max discount · ${device.id}`;
$("#dsource").textContent = `Roster: ${device.data_source.type} source (${device.data_source.path || device.data_source.base_url})`;
$("#caps").replaceChildren(...[device.capability, "device.lease", `zone ${device.zone}`].map((c) => h("span", { class: "cap", text: c })));

function drawTelemetry() {
  const t = unit.telemetry || device.telemetry_default || {};
  const pct = Math.round(Number(t.battery ?? 0) * 100);
  $("#teleStrip").replaceChildren(
    h("span", {}, "status ", h("b", { text: t.status || "idle" })),
    h("span", {}, "lock ", h("b", { text: t.locked === false ? "unlocked" : "locked" })),
    h("span", {}, "battery ", h("b", { text: `${pct}%` })),
    h("span", {}, "last seen ", h("b", { text: t.last_seen || "—" })));
  $("#battFill").style.width = `${pct}%`;
}

function drawEnvelope(env) {
  const e = env || device.envelope || {};
  $("#envelope").replaceChildren(
    h("span", { class: "env-h", text: "Envelope · enforced in code" }),
    ...Object.entries(e).map(([k, v]) => h("span", { class: "pair" },
      h("dt", { text: k }),
      h("dd", { text: String(v) }))));
}

/* ----------------------------------------------------------- board store */

/** localStorage today; the card shape is what a hosted backend would persist later. */
class BoardStore {
  constructor(key) { this.key = key; }
  load() { try { const v = JSON.parse(localStorage.getItem(this.key) || "[]"); return Array.isArray(v) ? v : []; } catch { return []; } }
  save(next) { localStorage.setItem(this.key, JSON.stringify(next)); }
}
const COLUMNS = ["Incoming RFQ", "Lease Held", "Leased"];
const store = new BoardStore(device.board_key);
let cards = store.load();
const quotes = new Map(); // quote_id -> session quote (floor and history never leave this map)

/* ------------------------------------------------------------ UI helpers */

const stream = createStream($("#stream"));
const approve = createApproval();
const consent = createConsent();

function drawBoard() {
  for (const col of COLUMNS) {
    const list = $(`[data-col="${col}"] .cards`);
    const items = cards.filter((c) => c.status === col);
    $(`[data-col="${col}"] .count`).textContent = String(items.length);
    list.replaceChildren(...items.map((c) => h("li", { class: "bcard" },
      h("p", { class: "btitle", text: c.title }),
      h("p", { class: "bmeta", text: `${c.dates} · ${c.hours}h · ${money(c.price, c.currency)}` }),
      h("p", { class: "bmeta", text: c.guest }),
      c.lease_id ? h("p", { class: "bmeta", text: `Lease ${c.lease_id}` }) : null,
      col === "Lease Held" ? h("button", { class: "oaw-btn small", type: "button", text: "Confirm lease", onclick: () => act(() => runReservations(c.quote_id, "confirm")) }) : null,
      col === "Leased" ? h("button", { class: "oaw-btn small", type: "button", text: "Release lease", onclick: () => act(() => runReservations(c.quote_id, "release")) }) : null)));
  }
}

function drawQuote(q) {
  const box = $("#quote");
  if (!q) { box.replaceChildren(h("p", { class: "oaw-muted", text: "Ask the steward for a lease quote. Logged quotes land on the board as Incoming RFQ." })); drawEnvelope(); return; }
  const card = cards.find((c) => c.quote_id === q.quote_id);
  const leased = q.status === "leased" || card?.status === "Leased";
  const held = q.status === "held" || card?.status === "Lease Held";
  const released = q.status === "released";
  const env = q.envelope || device.envelope || {};
  box.replaceChildren(...[
    h("div", { class: "qhead" },
      h("div", {},
        h("p", { class: "qkicker", text: leased ? "Lease active" : held ? "Lease held" : released ? "Lease released" : ["accepted", "final"].includes(q.status) ? "Price agreed" : "Lease quote" }),
        h("p", { class: "qprice", text: money(q.price, q.currency) }),
        q.price !== q.list ? h("p", { class: "oaw-muted small", text: `List total ${money(q.list, q.currency)} · floor ${money(q.floor, q.currency)}` }) : null),
      h("dl", { class: "qkv" }, ...[
        ["Device", `${q.device} (${q.device_id})`],
        ["Zone", `${q.zone} · ${q.capability}`],
        ["Window", `${q.window_start} → ${q.window_end} · ${q.duration_hours}h`],
        ["Rate", `${money(q.hourly_rate, q.currency)}/h${q.peak_mult != null && q.peak_mult !== 1 ? ` · peak ×${q.peak_mult}` : ""}`],
        ["Envelope", Object.entries(env).map(([k, v]) => `${k}=${v}`).join(" · ")],
        ["Quote id", q.quote_id],
      ].flatMap(([k, v]) => [h("dt", { text: k }), h("dd", { text: v })]))),
    q.message ? h("p", { class: "qmsg", text: q.message }) : null,
    q.history.length > 1 ? h("ol", { class: "qhist" }, ...q.history.map((x) => h("li", { class: x.by, text: `${x.by === "lessee" ? "Lessee" : "Gate"}: ${money(x.price, q.currency)}${x.note ? ` · ${x.note}` : ""}` }))) : null,
    h("div", { class: "oaw-row" },
      !held && !leased && !released ? h("button", { class: "oaw-btn", type: "button", text: "Hold this lease", onclick: () => act(() => runReservations(q.quote_id, "hold")) }) : null,
      !leased && !released ? h("button", { class: "oaw-btn primary", type: "button", text: `Confirm lease at ${money(q.price, q.currency)}`, onclick: () => act(() => runReservations(q.quote_id, "confirm")) }) : null,
      leased ? h("span", { class: "oaw-badge", text: `leased${card?.lease_id ? ` · ${card.lease_id}` : ""}` }) : null,
      released ? h("span", { class: "oaw-badge", text: "released · available" }) : null),
  ].filter(Boolean));
  drawEnvelope(env);
}

async function act(fn) {
  try {
    const r = await fn();
    if (r?.status === "failed") stream.add({ type: "error", text: r.error });
  } catch (e) { stream.add({ type: "error", text: e.message }); }
}

/* ------------------------------------------------------- agents + tools */

const needQuote = (id) => {
  const q = quotes.get(id);
  if (!q) throw new OawError("NO_QUOTE", `Unknown quote ${id}. Quotes live for this browser session.`);
  return q;
};
const publicQuote = (q) => ({
  status: "quoted", quote_id: q.quote_id, device: q.device, device_id: q.device_id, capability: q.capability,
  operator: q.operator, zone: q.zone, window_start: q.window_start, window_end: q.window_end,
  duration_hours: q.duration_hours, hourly_rate: q.hourly_rate, total: q.price, list_total: q.list,
  floor: q.floor, currency: q.currency, peak_mult: q.peak_mult, envelope: q.envelope, telemetry: q.telemetry,
  prefs_matched: q.prefs_matched, message: q.message, round: q.rounds, max_rounds: MAX_ROUNDS,
  held: q.status === "held", leased: q.status === "leased",
});

function ensureCard(q) {
  let card = cards.find((c) => c.quote_id === q.quote_id);
  if (!card) {
    card = {
      id: uid("card"), quote_id: q.quote_id, title: q.device, dates: `${q.window_start} → ${q.window_end}`,
      hours: q.duration_hours, price: q.price, currency: q.currency,
      guest: q.buyer === location.origin ? "Local request" : `Lessee agent: ${host(q.buyer)}`,
      status: "Incoming RFQ", created: new Date().toISOString(),
    };
    cards.push(card);
  }
  return card;
}

/** Price an RFQ through the steward. log:false = comparison quote, never touches the board. */
async function makeQuote({ rfq, request, log }, ctx = {}) {
  const parsed = normalizeRfq(rfq ?? null, { request: String(request || "") });
  const out = await runtime.runAgent("steward", { rfq: parsed }, {
    from: ctx.remote ? `${ctx.callerAgent || "peer"}@${host(ctx.origin)}` : "user",
  });
  if (out.status !== "rejected") {
    const u = units.find((x) => x.id === out.device_id) || unit;
    // Envelope clamp in pure code: geofence + interlock are law, the model cannot talk past them.
    const env = clampEnvelope({
      zone: parsed.zone || u.zone,
      temp_c: parsed.temp_c,
      speed_mps: parsed.speed_mps,
      override_interlock: parsed.override_interlock,
    }, u.envelope || device.envelope || {});
    if (!env.ok) return { status: "rejected", device: device.name, message: env.reason };
    for (const n of env.notes || []) runtime.emit({ type: "note", agent: "envelope", text: n });
  }
  if (out.status !== "rejected") {
    const q = {
      quote_id: uid(`${device.id_prefix}Q`), rfq: parsed, device: out.device, device_id: out.device_id,
      capability: out.capability, operator: out.operator || null, zone: out.zone,
      window_start: out.window_start, window_end: out.window_end, duration_hours: out.duration_hours,
      hourly_rate: out.hourly_rate, list: out.total, price: out.total, floor: out.floor,
      currency: out.currency || device.currency, peak_mult: out.peak_mult, envelope: out.envelope,
      telemetry: out.telemetry, prefs_matched: out.prefs_matched || [], message: out.message,
      status: "open", rounds: 0,
      history: [{ by: "device", price: out.total, note: "list total" }],
      buyer: ctx.origin || location.origin, created: Date.now(),
    };
    quotes.set(q.quote_id, q);
    if (log !== false) { ensureCard(q); store.save(cards); drawBoard(); }
    drawQuote(q);
    return publicQuote(q);
  }
  return { status: "rejected", device: device.name, message: out.message || out.reason || "No lock window fits that request." };
}

const agentImpl = {
  steward: {
    prompt: (input) => `Lease RFQ for ${device.name}:\n${JSON.stringify(input.rfq, null, 1)}`,
    deterministic: (input) => {
      const built = buildQuote(input.rfq, { units: inventory, rates, operatorName: null });
      return built.status === "rejected" ? { status: "rejected", message: built.reason } : built;
    },
    normalize: (out, input) => {
      const built = buildQuote(input.rfq, { units: inventory, rates, operatorName: null });
      if (built.status === "rejected") return { status: "rejected", message: built.reason };
      // The site's pricing code decides the numbers; the model only writes the message.
      const message = typeof out?.message === "string" && out.message.trim() ? out.message.slice(0, 400) : built.message;
      return { ...built, message };
    },
  },
  rate_manager: {
    prompt: (input) => JSON.stringify(input, null, 1),
    deterministic: (input) => estimatorDeterministic({
      mode: input.mode === "quote" ? "quote" : "negotiate", quote: { price: input.quote?.price ?? 0 },
      counter_price: input.counter_price, floor_price: input.floor_price, round: input.round,
    }),
    normalize: (out, input) => {
      const asked = ["accept", "counter", "final"].includes(out?.action) ? out.action : "counter";
      let price = Number(out?.price);
      if (!Number.isFinite(price) || price <= 0) {
        price = asked === "accept" ? Number(input.quote?.price) || 0
          : Math.round(((Number(input.counter_price) || 0) + (Number(input.floor_price) || 0)) / 2);
      }
      let action = asked;
      let message = String(out?.message || "").slice(0, 300);
      const floor = Number(input.floor_price) || 0;
      if (price < floor) { // the model may never accept below the discount floor
        price = floor;
        if (action === "accept") action = "counter";
        message = `We can't go below ${floor} — that is our best rate.`;
      }
      return { action, price, message };
    },
  },
  reservations: {
    ruleBased: true,
    async run({ quote_id, action, price }) {
      const tool = action === "confirm" ? "confirm_lease" : action === "release" ? "release_lease" : "hold_lease";
      const r = await runtime.callTool(tool, action === "confirm" ? { quote_id, total: price } : { quote_id }, { origin: location.origin });
      if (r.status !== "succeeded") throw new OawError(r.code || "FAILED", r.error || `Could not ${action} this lease.`);
      return r.result;
    },
  },
};

const tools = {
  get_device_state: {
    effect: "read", rpc: true, title: "Device profile, units and envelope",
    input_schema: { type: "object", properties: {} },
    handler: () => ({
      device: { id: device.id, name: device.name, tagline: device.tagline, kind: device.kind, capability: device.capability, zone: device.zone, base_rate: device.base_rate, currency: device.currency, max_discount: device.max_discount, envelope: device.envelope, data_source: device.data_source },
      units: units.map((u) => ({ id: u.id, label: u.label, capability: u.capability, zone: u.zone, base_rate: u.base_rate, envelope: u.envelope, telemetry: u.telemetry, blocked_windows: u.blocked_windows, prefs: u.prefs })),
      rates: { currency: rates.currency, taxes_pct: rates.taxes_pct, peaks: rates.peaks },
      telemetry: unit.telemetry,
    }),
  },
  search_availability: {
    effect: "read", rpc: true, title: "Search availability",
    input_schema: { type: "object", required: ["window_start", "window_end"], properties: { window_start: { type: "string" }, window_end: { type: "string" }, capability: { type: "string" } } },
    handler({ window_start, window_end, capability }) {
      const hours = hoursBetween(window_start, window_end);
      if (hours <= 0) return { status: "rejected", reason: "window_end must be after window_start.", available: [] };
      const available = units.filter((u) => !capability || u.capability === capability)
        .map((u) => ({ unit: u, q: quoteLease({ unit: u, rates, windowStart: window_start, windowEnd: window_end }) }))
        .filter((x) => x.q.ok)
        .map((x) => ({ device: x.unit.label, device_id: x.unit.id, capability: x.unit.capability, zone: x.unit.zone, hourly_rate: x.q.hourly_rate, total: x.q.list_total, taxes: x.q.fees, currency: x.q.currency, peak_mult: x.q.peak_mult, envelope: x.unit.envelope, telemetry: x.unit.telemetry }));
      return { window_start, window_end, hours, count: available.length, available };
    },
  },
  quote_lease: {
    effect: "read", rpc: true, title: "Quote a lease",
    input_schema: { type: "object", required: ["rfq"], properties: { rfq: { type: "object" }, log: { type: "boolean", description: "false = comparison quote; never writes the board" }, caller_agent: { type: "string" } } },
    // log defaults to true (logged quotes become Incoming RFQ); the hub passes log:false for comparisons.
    handler: ({ rfq, log, caller_agent }, ctx) => makeQuote({ rfq, log: log !== false }, { ...ctx, callerAgent: caller_agent }),
  },
  negotiate_lease: {
    effect: "read", rpc: true, title: "Counter-offer on a quote",
    input_schema: { type: "object", required: ["quote_id", "counter_price"], properties: { quote_id: { type: "string" }, counter_price: { type: "number", minimum: 1 }, message: { type: "string" } } },
    async handler({ quote_id, counter_price, message }, ctx) {
      const q = needQuote(quote_id);
      if (q.status === "leased") return { ...publicQuote(q), accepted: true, final: true };
      const counter = Math.round(Number(counter_price));
      q.rounds++;
      q.history.push({ by: "lessee", price: counter, note: message ? String(message).slice(0, 80) : "" });
      runtime.emit({ type: "negotiation", text: `Round ${q.rounds}/${MAX_ROUNDS}: lessee offers ${money(counter, q.currency)} against ${money(q.price, q.currency)}` });
      const out = await runtime.runAgent("rate_manager", {
        mode: "negotiate", quote: { price: q.price, list_price: q.list }, counter_price: counter,
        floor_price: q.floor, round: q.rounds, max_rounds: MAX_ROUNDS, buyer_message: message || "",
      }, { from: ctx.remote ? `negotiator_agent@${host(ctx.origin)}` : "user" });
      const r = enforceRatePolicy(out, { counter, floor: q.floor, current: q.price, round: q.rounds });
      if (r.policy) runtime.emit({ type: "note", agent: "rate_manager", text: `Site policy: ${r.policy}` });
      q.price = r.price;
      q.status = r.action === "accept" ? "accepted" : r.action === "final" ? "final" : q.status;
      q.message = r.message;
      q.history.push({ by: "device", price: q.price, note: r.action === "accept" ? "accepted" : r.action === "final" ? "final offer" : "counter" });
      const card = cards.find((c) => c.quote_id === q.quote_id);
      if (card) { card.price = q.price; store.save(cards); drawBoard(); }
      runtime.emit({ type: "negotiation", text: r.action === "accept" ? `Gate accepts ${money(q.price, q.currency)}` : `Gate counters ${money(q.price, q.currency)}${r.action === "final" ? " (final offer)" : ""}` });
      drawQuote(q);
      return { ...publicQuote(q), accepted: r.action === "accept", final: r.action === "final", action: r.action };
    },
  },
  hold_lease: {
    effect: "write", rpc: true, title: "Hold this lease",
    input_schema: { type: "object", required: ["quote_id"], properties: { quote_id: { type: "string" } } },
    precheck({ quote_id }) {
      const q = needQuote(quote_id);
      if (q.status === "leased" || cards.find((c) => c.quote_id === quote_id)?.status === "Leased") {
        throw new OawError("ALREADY_LEASED", "This lock window is already leased.");
      }
      if (q.status === "released") throw new OawError("RELEASED", "This quote was released. Ask for a fresh quote.");
    },
    describe({ quote_id }) {
      const q = quotes.get(quote_id);
      return { price: q?.price, summary: "Move this quote to Lease Held on the board.", lines: q ? [["Device", q.device], ["Window", `${q.window_start} → ${q.window_end}`], ["Total", money(q.price, q.currency)]] : [] };
    },
    handler({ quote_id }) {
      const q = needQuote(quote_id);
      const card = ensureCard(q);
      card.status = "Lease Held";
      card.price = q.price;
      q.status = "held";
      store.save(cards);
      drawBoard();
      drawQuote(q);
      return { quote_id, card_id: card.id, column: card.status, total: q.price, device: q.device };
    },
  },
  confirm_lease: {
    effect: "irreversible", rpc: true, title: "Confirm this lease",
    input_schema: { type: "object", required: ["quote_id", "total"], properties: { quote_id: { type: "string" }, total: { type: "number" }, lessee_ref: { type: "string" } } },
    precheck({ quote_id, total }) {
      const q = needQuote(quote_id);
      if (q.status === "leased") throw new OawError("ALREADY_LEASED", "This lock window is already leased.");
      if (q.status === "released") throw new OawError("RELEASED", "This quote was released. Ask for a fresh quote.");
      if (Math.abs(Number(total) - q.price) > 0.5) throw new OawError("PRICE_MISMATCH", `Total ${money(total, q.currency)} does not match the agreed total ${money(q.price, q.currency)}.`);
      const u = units.find((x) => x.id === q.device_id) || unit;
      const env = clampEnvelope({ zone: q.zone || u.zone }, u.envelope || device.envelope || {});
      if (!env.ok) throw new OawError("OUT_OF_ENVELOPE", env.reason);
    },
    describe({ quote_id, total, lessee_ref }, ctx) {
      const q = quotes.get(quote_id);
      const buyer = ctx.origin && ctx.origin !== location.origin ? host(ctx.origin) : "local request";
      const env = q?.envelope || device.envelope || {};
      return { price: total, summary: "Lease this lock window and move it to Leased. This cannot be undone.", lines: q ? [
        ["Device", q.device], ["Zone", `${q.zone} · ${q.capability}`],
        ["Window", `${q.window_start} → ${q.window_end} · ${q.duration_hours}h`],
        ["Envelope", Object.entries(env).map(([k, v]) => `${k}=${v}`).join(" · ")],
        ["Total", money(total, q.currency)], ["Requested by", buyer],
        ...(lessee_ref ? [["Lessee ref", lessee_ref]] : []),
      ] : [] };
    },
    handler({ quote_id, total, lessee_ref }) {
      const q = needQuote(quote_id);
      const card = ensureCard(q);
      card.status = "Leased";
      card.price = total;
      card.lease_id = uid(`${device.id_prefix}L`);
      card.lessee_ref = lessee_ref || null;
      q.status = "leased";
      q.price = total;
      unit.telemetry = { ...(unit.telemetry || {}), status: "leased", locked: true, last_seen: "just now" };
      store.save(cards);
      drawBoard();
      drawQuote(q);
      drawTelemetry();
      return {
        lease_id: card.lease_id, quote_id, status: card.status, total, currency: q.currency,
        device: q.device, device_id: q.device_id, zone: q.zone, capability: q.capability,
        window_start: q.window_start, window_end: q.window_end, duration_hours: q.duration_hours,
        envelope: q.envelope, telemetry: unit.telemetry,
      };
    },
  },
  release_lease: {
    effect: "write", rpc: true, title: "Release this lease",
    input_schema: { type: "object", required: ["quote_id"], properties: { quote_id: { type: "string" } } },
    precheck({ quote_id }) {
      const q = needQuote(quote_id);
      if (q.status === "open" || q.status === "accepted" || q.status === "final") {
        throw new OawError("NOT_LEASED", "Nothing is held or leased on this quote yet.");
      }
      if (q.status === "released") throw new OawError("ALREADY_RELEASED", "This lease was already released.");
    },
    describe({ quote_id }) {
      const q = quotes.get(quote_id);
      return { price: q?.price, summary: "Return this lock to Available on the board. This cannot be undone.", lines: q ? [["Device", q.device], ["Lease", cards.find((c) => c.quote_id === quote_id)?.lease_id || q.quote_id], ["Window", `${q.window_start} → ${q.window_end}`]] : [] };
    },
    handler({ quote_id }) {
      const q = needQuote(quote_id);
      const idx = cards.findIndex((c) => c.quote_id === quote_id);
      const card = idx >= 0 ? cards[idx] : null;
      if (idx >= 0) cards.splice(idx, 1);
      q.status = "released";
      unit.telemetry = { ...(unit.telemetry || {}), status: "idle", last_seen: "just now" };
      store.save(cards);
      drawBoard();
      drawQuote(q);
      drawTelemetry();
      return { quote_id, card_id: card?.id || null, status: "available", device: q.device, released: true };
    },
  },
};

let runtime;
runtime = new AgentRuntime({ site: device.id, manifest, network, agentImpl, tools, settingsKey: device.settings_key, approve });
runtime.on((e) => stream.add(e));

async function runReservations(quote_id, action) {
  const price = quotes.get(quote_id)?.price;
  return runtime.runAgent("reservations", { quote_id, action, price }, { from: "user" });
}

/* ---------------------------------------------------- settings + inspector */

createStatusPill($("#pill"), runtime);
const settings = createSettings({ runtime });
$("#settingsBtn").addEventListener("click", () => settings.open());
const inspector = createInspector({ getEntries: () => [{ label: "This device", url: new URL("agent-manifest.json", location.href).href, manifest, network, cors: "*" }] });
$("#manifestBtn").addEventListener("click", () => inspector.open());

/* ---------------------------------------------------------- direct use */

/** Structured entry wins (like the hub's form); empty fields fall back to the free text. */
function formRfq() {
  return {
    capability: device.capability,
    window_start: $("#window_start").value || "",
    window_end: $("#window_end").value || "",
  };
}

async function runDirect(request) {
  runtime.emit({ type: "run_start", prompt: request });
  try {
    const q = await makeQuote({ request, rfq: formRfq(), log: true });
    runtime.emit({ type: "run_end", ok: q.status !== "rejected", summary: q.status === "rejected" ? q.message : `${q.device} · ${q.duration_hours}h · ${money(q.total, q.currency)}`, error: q.message });
    return q;
  } catch (e) {
    runtime.emit({ type: "run_end", ok: false, error: `${e.code || "ERROR"}: ${e.message}` });
    throw e;
  }
}
$("#composer").addEventListener("submit", async (e) => {
  e.preventDefault();
  const v = $("#ask").value.trim();
  if (!v) return;
  $("#askBtn").disabled = true;
  try { await runDirect(v); } catch { /* shown in the stream */ } finally { $("#askBtn").disabled = false; }
});

/* ------------------------------------------------------- interoperability */

serveRpc({
  runtime,
  trustedOrigins: Array.isArray(manifest.rpc?.trusted_origins) ? manifest.rpc.trusted_origins : [],
  consent: (r) => consent({ ...r, direction: "inbound" }),
  methods: {
    ping: () => ({ ok: true, site: device.id, name: manifest.name, ready: true, provider: runtime.describeProvider().label }),
    manifest: () => manifest,
    getState: () => getState(),
    run: ({ prompt, rfq, log }, ctx) => makeQuote({ request: String(prompt || ""), rfq, log: log === true }, { ...ctx }),
    // The directory reads { ok, result }; status is kept so hotel-style consumers work too.
    callTool: async ({ tool, args }, ctx) => {
      const r = await runtime.callTool(String(tool), args || {}, ctx);
      return { ok: r.status === "succeeded", status: r.status, result: r.result ?? null, error: r.error || null, requestId: r.requestId || null };
    },
  },
});
function getState() {
  return {
    site: device.id, provider: runtime.describeProvider(),
    device: { name: device.name, capability: device.capability, zone: device.zone, envelope: device.envelope, data_source: device.data_source },
    telemetry: unit.telemetry,
    board: { columns: COLUMNS, cards: cards.map((c) => ({ ...c })) },
    quotes: [...quotes.values()].map(publicQuote), stats: { ...runtime.stats },
  };
}
exposeGlobal({
  manifest,
  run: (prompt) => runDirect(String(prompt || "")),
  callTool: (name, args) => runtime.callTool(name, args, { origin: location.origin }),
  getState,
});

/* ----------------------------------------------------------------- boot */

for (const ex of [
  "lock the gate 2027-06-12 22:00 to 23:30, budget $20",
  "perimeter lock 2027-06-13 07:00 to 09:00, quiet",
  "lease the lock outdoors 2027-06-14 20:00 to 23:00, budget $30",
]) {
  $("#examples").append(h("button", { class: "chip", type: "button", text: ex, onclick: () => { $("#ask").value = ex; $("#ask").focus(); } }));
}
drawBoard();
drawQuote(null);
drawTelemetry();
await Promise.race([runtime.probeNano(), new Promise((r) => setTimeout(r, 3000))]);
stream.add({
  type: "note",
  text: `Build ${BUILD} · network "${network.metadata.name}" · data source: ${device.data_source.type} (${device.data_source.path || device.data_source.base_url}) · ${runtime.describeProvider().label}${embedded ? " · embedded by the directory" : ""}`,
});
document.body.dataset.ready = "true";
