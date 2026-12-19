import { AgentRuntime, serveRpc, exposeGlobal, OawError, uid } from "./shared/oaw-core.js?v=3479cabaa5";
import { h, $, money, createStream, createApproval, createConsent, createSettings, createStatusPill, createInspector } from "./shared/oaw-ui.js?v=3479cabaa5";
import { createDataSource } from "./shared/device-data.js?v=3479cabaa5";
import * as L from "./shared/device-logic.js?v=3479cabaa5";

const embedded = window.parent !== window || new URLSearchParams(location.search).has("embedded");
document.body.classList.toggle("embedded", embedded);

const BUILD = document.querySelector('meta[name="oaw-build"]')?.content || "dev";
const subscriber = await (await fetch("./subscriber.json", { cache: "no-store" })).json();
L.configureDevice(subscriber);
document.title = `${subscriber.name} — open agentic device`;
$("#deviceName").textContent = subscriber.name;
$("#deviceSub").textContent = subscriber.tagline || `${subscriber.capability} · ${subscriber.zone || ""}`;
const manifest = await (await fetch("./agent-manifest.json", { cache: "no-store" })).json();
const network = await (await fetch(`./${manifest.networks[0].hocon}`, { cache: "no-store" })).json();
const host = (origin) => { try { return new URL(origin).host; } catch { return origin; } };

$("#heroKind").textContent = `${subscriber.kind === "operator" ? "Operator" : "Single device"} · open agentic ${subscriber.capability}`;
$("#heroName").textContent = subscriber.name;
$("#heroZone").textContent = subscriber.zone || "any zone";
$("#heroId").textContent = `${subscriber.id} · prefix ${subscriber.id_prefix}`;
$("#heroCaps").replaceChildren(...[subscriber.capability, "device.lease"].map((c) => h("span", { class: "cap", text: c })));

/* ----------------------------------------------------------- board store */

class BoardStore {
  constructor(key) { this.key = key; }
  load() { try { const v = JSON.parse(localStorage.getItem(this.key) || "[]"); return Array.isArray(v) ? v : []; } catch { return []; } }
  save(cards) { localStorage.setItem(this.key, JSON.stringify(cards)); }
}
const COLUMNS = ["Incoming RFQ", "Lease Held", "Leased"];
const store = new BoardStore(subscriber.board_key);
let cards = store.load();
const quotes = new Map();

/* ---------------------------------------------------------- device data */

const ds = createDataSource(subscriber.data_source);
const inventory = { units: await ds.getUnits(), rates: await ds.getRates() };
const unit = inventory.units.units[0] || {
  id: subscriber.id, label: subscriber.name, capability: subscriber.capability, zone: subscriber.zone,
  base_rate: subscriber.base_rate, envelope: subscriber.envelope, telemetry: subscriber.telemetry_default || {},
};

/* ---------------------------------------------------------- UI helpers */

const stream = createStream($("#stream"));
const approve = createApproval();
const consent = createConsent();

function drawTelemetry() {
  const t = unit.telemetry || subscriber.telemetry_default || {};
  $("#heroTemp").textContent = t.temp_c != null ? `${t.temp_c}°C` : "—";
  $("#tele").replaceChildren(
    h("span", {}, h("span", { class: `dot ${t.status || "idle"} pulse` }), "status ", h("b", { text: t.status || "idle" })),
    h("span", {}, "battery ", h("b", { text: t.battery != null ? `${Math.round(t.battery * 100)}%` : "—" })),
    h("span", {}, "last seen ", h("b", { text: t.last_seen || "—" })),
    h("span", {}, "list rate ", h("b", { text: `${money(unit.base_rate ?? subscriber.base_rate, inventory.rates?.currency || subscriber.currency)}/h` })),
  );
  const fill = $("#batt > i");
  if (fill) fill.style.width = `${Math.round(Math.max(0, Math.min(1, Number(t.battery) || 0)) * 100)}%`;
}

function drawEnvelope() {
  const env = unit.envelope || subscriber.envelope || {};
  $("#envelope").replaceChildren(
    h("span", { class: "env-h", text: "Envelope · clamped and re-checked before any quote or lease" }),
    ...Object.entries(env).map(([k, v]) => h("span", { class: "pair" },
      h("dt", { text: k }),
      h("dd", { text: k === "max_temp_c" ? `${v} °C` : String(v) }))),
  );
}

function drawBoard() {
  for (const col of COLUMNS) {
    const list = $(`[data-col="${col}"] .cards`);
    const items = cards.filter((c) => c.status === col);
    $(`[data-col="${col}"] .count`).textContent = String(items.length);
    list.replaceChildren(...items.map((c) => {
      const q = quotes.get(c.quote_id);
      return h("li", { class: "bcard" },
        h("strong", { text: c.title }),
        h("span", { class: "m", text: `${c.window} · ${c.hours}h · ${money(c.total, c.currency)}` }),
        h("span", { class: "m", text: c.buyer === location.origin ? "Walk-in lessee" : `Lessee agent: ${host(c.buyer)}` }),
        c.lease_id ? h("span", { class: "m", text: `Lease ${c.lease_id}` }) : null,
        col === "Incoming RFQ" && q && q.status !== "held" && q.status !== "leased" && q.status !== "released"
          ? h("button", { class: "oaw-btn small", type: "button", text: "Hold lease", onclick: () => act(() => runtime.callTool("hold_lease", { quote_id: c.quote_id })) })
          : null,
        col === "Lease Held" && q && q.status !== "leased" && q.status !== "released"
          ? h("button", { class: "oaw-btn small primary", type: "button", text: "Confirm lease", onclick: () => act(() => runtime.callTool("confirm_lease", { quote_id: c.quote_id, total: q.total })) })
          : null,
      );
    }));
  }
}

function drawQuote(q) {
  const box = $("#quote");
  if (!q) {
    box.replaceChildren(h("p", { class: "oaw-muted", text: "Ask the steward or pick a window to get a lease quote." }));
    return;
  }
  if (q.status === "rejected") {
    box.replaceChildren(
      h("p", { class: "qkicker", text: "Unable to quote" }),
      h("p", { class: "qmsg", text: q.message || q.reason || "That window is not available." }),
    );
    return;
  }
  const card = cards.find((c) => c.quote_id === q.quote_id);
  const boardState = card ? card.status : "not logged";
  box.replaceChildren(...[
    h("div", { class: "qhead" },
      h("div", {},
        h("p", { class: "qkicker", text: q.status === "leased" ? "Lease confirmed" : q.status === "held" ? "Lease held" : q.status === "released" ? "Lease released" : "Lease quote" }),
        h("p", { class: "qprice", text: money(q.total, q.currency) }),
        q.list_total && q.list_total !== q.total ? h("p", { class: "oaw-muted small", text: `List total ${money(q.list_total, q.currency)}` }) : null,
      ),
      h("dl", { class: "qkv" }, ...[
        ["Quote", q.quote_id],
        ["Unit", `${q.device} (${q.device_id})`],
        ["Capability", q.capability],
        ["Zone", q.zone || "—"],
        ["Window", `${q.window_start} → ${q.window_end}`],
        ["Hours", String(q.duration_hours)],
        ["Hourly", money(q.hourly_rate, q.currency)],
        ["Floor", money(q.floor, q.currency)],
        ["Envelope", q.envelope ? Object.entries(q.envelope).map(([k, v]) => `${k}=${v}`).join(" · ") : "—"],
        ["Telemetry", q.telemetry ? `${q.telemetry.status || "—"} · ${q.telemetry.battery != null ? `${Math.round(q.telemetry.battery * 100)}%` : "—"}` : "—"],
        ["Board", boardState],
        ["Lessee", q.buyer === location.origin ? "walk-in" : host(q.buyer)],
      ].flatMap(([k, v]) => [h("dt", { text: k }), h("dd", { text: v })]))),
    q.prefs_matched?.length ? h("p", { class: "oaw-muted small", text: `Matched prefs: ${q.prefs_matched.join(", ")}` }) : null,
    q.message ? h("p", { class: "qmsg", text: q.message }) : null,
    q.history?.length > 1 ? h("ol", { class: "qhist" }, ...q.history.map((x) => h("li", { class: x.by }, `${x.by === "lessee" ? "Lessee" : "Device"}: ${money(x.price, q.currency)}${x.note ? ` · ${x.note}` : ""}`))) : null,
    h("div", { class: "oaw-row" },
      q.status !== "held" && q.status !== "leased" && q.status !== "released"
        ? h("button", { class: "oaw-btn", type: "button", text: "Hold lease", onclick: () => act(() => runtime.callTool("hold_lease", { quote_id: q.quote_id })) })
        : null,
      q.status !== "leased" && q.status !== "released"
        ? h("button", { class: "oaw-btn primary", type: "button", text: `Confirm lease at ${money(q.total, q.currency)}`, onclick: () => act(() => runtime.callTool("confirm_lease", { quote_id: q.quote_id, total: q.total })) })
        : null,
      q.status === "leased"
        ? h("button", { class: "oaw-btn amber", type: "button", text: "Release lease", onclick: () => act(() => runtime.callTool("release_lease", { quote_id: q.quote_id })) })
        : null,
    ),
  ].filter(Boolean));
}

async function act(fn) {
  try {
    const r = await fn();
    if (r?.status === "failed") stream.add({ type: "error", text: r.error });
  } catch (e) { stream.add({ type: "error", text: e.message }); }
}

/* ------------------------------------------------------- agents + tools */

const quoteFrom = (input) => L.normalizeRfq(input?.rfq || null, { request: input?.request || "" });
const buildFor = (rfq) => L.buildQuote(rfq, { units: inventory.units, rates: inventory.rates, operatorName: null, deviceId: unit.id });

function rejectQuote(reason, rfq) {
  return {
    status: "rejected", quote_id: "",
    device: subscriber.name, device_id: unit.id,
    capability: rfq?.capability || subscriber.capability,
    operator: null, zone: rfq?.zone || subscriber.zone || null,
    window_start: rfq?.window_start || "", window_end: rfq?.window_end || "",
    duration_hours: 0, hourly_rate: 0, total: 0, floor: 0,
    currency: inventory.rates?.currency || subscriber.currency || "USD",
    envelope: unit.envelope || subscriber.envelope || {},
    telemetry: unit.telemetry || subscriber.telemetry_default || {},
    message: reason, reason,
  };
}

function normalizeSteward(out, input) {
  const rfq = quoteFrom(input);
  const base = buildFor(rfq);
  const currency = inventory.rates?.currency || "USD";
  if (base.status !== "quoted") {
    return rejectQuote(base.reason || "Unable to quote that window.", rfq);
  }
  return {
    ...base,
    status: "quoted",
    quote_id: typeof out?.quote_id === "string" && /^LQ[\w-]*$/.test(out.quote_id) ? out.quote_id : uid("LQ"),
    message: typeof out?.message === "string" && out.message.trim() ? out.message.slice(0, 400) : base.message,
  };
}

function logRfq(q) {
  const existing = cards.find((c) => c.quote_id === q.quote_id);
  if (existing) return existing;
  const card = {
    id: uid("card"), quote_id: q.quote_id, title: q.device,
    window: `${q.window_start} → ${q.window_end}`, hours: q.duration_hours,
    total: q.total, currency: q.currency,
    buyer: q.buyer || location.origin, status: "Incoming RFQ", created: new Date().toISOString(),
  };
  cards.push(card);
  store.save(cards);
  drawBoard();
  return card;
}

let runtime;

const agentImpl = {
  steward: {
    prompt: (input) => (input?.rfq ? `RFQ for a lease:\n${JSON.stringify(input.rfq)}` : `Lease request:\n${input?.request || ""}`),
    deterministic: (input) => buildFor(quoteFrom(input)),
    normalize: (out, input) => normalizeSteward(out, input),
  },
  rate_manager: {
    prompt: (input) => JSON.stringify(input, null, 1),
    deterministic: (input) => L.estimatorDeterministic(input),
    normalize: (out, input) => {
      const r = L.enforceRatePolicy(out, {
        counter: input?.counter_price,
        floor: input?.floor_price,
        current: input?.quote?.price,
        round: input?.round,
      });
      const floor = Number(input?.floor_price);
      const raw = Number(r.price);
      const price = Number.isFinite(floor) && raw < floor ? floor : raw;
      if (price !== raw) runtime?.emit?.({ type: "note", agent: "rate_manager", text: `Device policy: clamped offer to the ${money(floor, "USD")} discount floor` });
      if (r.policy) runtime?.emit?.({ type: "note", agent: "rate_manager", text: `Device policy: ${r.policy}` });
      return { action: r.action, price, message: r.message };
    },
  },
  reservations: {
    ruleBased: true,
    async run({ quote_id, log, hold, confirm, price }) {
      const q = needQuote(quote_id);
      let card = cards.find((c) => c.quote_id === quote_id) || null;
      if (log && !card) card = logRfq(q);
      if (hold && q.status !== "held" && q.status !== "leased") await runtime.callTool("hold_lease", { quote_id });
      if (confirm && q.status !== "leased") {
        const total = Number.isFinite(Number(price)) ? Number(price) : q.total;
        await runtime.callTool("confirm_lease", { quote_id, total });
      }
      card = cards.find((c) => c.quote_id === quote_id) || card;
      return { quote_id, logged: !!card, column: card?.status || null, held: q.status === "held", confirmed: q.status === "leased" };
    },
  },
};

const publicQuote = (q) => ({
  status: "quoted",
  quote_id: q.quote_id,
  device: q.device,
  device_id: q.device_id,
  capability: q.capability,
  operator: q.operator ?? null,
  zone: q.zone ?? null,
  window_start: q.window_start,
  window_end: q.window_end,
  duration_hours: q.duration_hours,
  hourly_rate: q.hourly_rate,
  total: q.total,
  list_total: q.list_total ?? q.total,
  floor: q.floor,
  currency: q.currency,
  envelope: q.envelope,
  telemetry: q.telemetry,
  message: q.message,
  round: q.rounds,
  max_rounds: L.MAX_ROUNDS,
  logged: !!cards.find((c) => c.quote_id === q.quote_id),
});
const needQuote = (id) => {
  const q = quotes.get(id);
  if (!q) throw new OawError("NO_QUOTE", `Unknown quote ${id}. Quotes live for this browser session.`);
  return q;
};

async function designAndQuote({ rfq, request }, ctx = {}) {
  const from = ctx.remote ? `${ctx.callerAgent || "peer"}@${host(ctx.origin)}` : "user";
  const parsed = L.normalizeRfq(rfq || null, { request: request || "" });
  // Repair free-text zone artifacts ("Lab 2 on") so the geofence check stays honest;
  // a genuinely different zone still falls through and is rejected below.
  const unitZone = unit.zone || subscriber.zone || "";
  if (unitZone && typeof parsed.zone === "string" && parsed.zone.toLowerCase().includes(unitZone.toLowerCase())) parsed.zone = unitZone;
  // Envelope is law: clamp (and reject out-of-geofence) before the model sees anything.
  const env = L.clampEnvelope({ zone: parsed.zone || unit.zone, temp_c: rfq?.temp_c, speed_mps: rfq?.speed_mps }, unit.envelope || subscriber.envelope || {});
  if (!env.ok) {
    runtime.emit({ type: "note", agent: "envelope", text: env.reason });
    const out = rejectQuote(`Envelope: ${env.reason}`, parsed);
    drawQuote(out);
    return out;
  }
  parsed.temp_c = env.clamped?.temp_c ?? null;
  if (env.notes?.length) runtime.emit({ type: "note", agent: "envelope", text: env.notes.join(" · ") });
  const out = await runtime.runAgent("steward", { rfq: parsed, request: request || "" }, { from });
  if (out.status !== "quoted") {
    runtime.emit({ type: "note", agent: "steward", text: out.message || out.reason || "That window could not be quoted." });
    drawQuote(out);
    return out;
  }
  const q = {
    ...out,
    list_total: out.total,
    rounds: 0,
    status: "open",
    buyer: ctx.origin || location.origin,
    rfq: parsed,
    history: [{ by: "device", price: out.total, note: "list total" }],
    created: Date.now(),
  };
  quotes.set(q.quote_id, q);
  await runtime.runAgent("reservations", { quote_id: q.quote_id, log: ctx.log !== false }, { from: "steward" });
  drawQuote(q);
  return publicQuote(q);
}

const tools = {
  get_device_state: {
    effect: "read", rpc: true, title: "Read the device state",
    description: "Profile, units, envelope and telemetry for grounding.",
    input_schema: { type: "object", properties: {} },
    handler: () => ({
      profile: {
        id: subscriber.id, name: subscriber.name, kind: subscriber.kind,
        capability: subscriber.capability, zone: subscriber.zone,
        base_rate: subscriber.base_rate, currency: subscriber.currency, max_discount: subscriber.max_discount,
      },
      units: inventory.units.units,
      envelope: unit.envelope || subscriber.envelope || {},
      telemetry: unit.telemetry || subscriber.telemetry_default || {},
      rates: { currency: inventory.rates.currency, taxes_pct: inventory.rates.taxes_pct, peaks: inventory.rates.peaks },
      board_columns: COLUMNS,
    }),
  },
  search_availability: {
    effect: "read", rpc: true, title: "Search availability",
    description: "Units free for a window, with blocked and busy slots excluded.",
    input_schema: {
      type: "object", required: ["window_start", "window_end"],
      properties: {
        window_start: { type: "string", description: "YYYY-MM-DDTHH:MM" },
        window_end: { type: "string", description: "YYYY-MM-DDTHH:MM" },
        capability: { type: "string" },
      },
    },
    handler({ window_start, window_end, capability }) {
      const hours = L.hoursBetween(window_start, window_end);
      if (!hours) return { status: "rejected", reason: "window_end must be after window_start.", window_start, window_end, units: [] };
      const wanted = capability || subscriber.capability;
      const units = inventory.units.units
        .filter((u) => !wanted || u.capability === wanted)
        .map((u) => L.isWindowFree(u, window_start, window_end, u.blocked_windows)
          ? {
              id: u.id, label: u.label, capability: u.capability, zone: u.zone, available: true,
              base_rate: u.base_rate, currency: inventory.rates.currency, telemetry: u.telemetry,
            }
          : { id: u.id, label: u.label, capability: u.capability, zone: u.zone, available: false, reason: `${u.label} is not available for that window.` });
      if (!units.length) return { status: "rejected", reason: `No ${wanted} unit to check.`, window_start, window_end, units: [] };
      return {
        status: "ok", window_start, window_end, duration_hours: hours, capability: wanted,
        units, available_count: units.filter((u) => u.available).length,
      };
    },
  },
  quote_lease: {
    effect: "read", rpc: true, title: "Quote a lease",
    description: "Build a Lease quote from an RFQ. log:false is a comparison quote; nothing is written to the board.",
    input_schema: {
      type: "object", required: ["rfq"],
      properties: { rfq: { type: "object" }, log: { type: "boolean", description: "false for comparison quotes; default true" } },
    },
    handler: ({ rfq, log }, ctx) => designAndQuote({ rfq }, { ...ctx, log: log !== false }),
  },
  negotiate_lease: {
    effect: "read", rpc: true, title: "Counter a lease quote",
    description: "Non-binding counter-offer on an open lease. Max 3 rounds; never below the operator's discount floor.",
    input_schema: {
      type: "object", required: ["quote_id", "counter_price"],
      properties: {
        quote_id: { type: "string" },
        counter_price: { type: "number", minimum: 1 },
        message: { type: "string" },
      },
    },
    async handler({ quote_id, counter_price, message }, ctx) {
      const q = needQuote(quote_id);
      if (q.status === "leased") return { ...publicQuote(q), action: "final", accepted: true, final: true, message: "This unit is already leased." };
      q.rounds++;
      const counter = Math.round(Number(counter_price));
      q.history.push({ by: "lessee", price: counter, note: message ? String(message).slice(0, 80) : "" });
      runtime.emit({ type: "negotiation", text: `Round ${q.rounds}/${L.MAX_ROUNDS}: lessee offers ${money(counter, q.currency)} against ${money(q.total, q.currency)}` });
      const out = await runtime.runAgent("rate_manager", {
        mode: "negotiate",
        quote: { price: q.total, list_price: q.list_total ?? q.total },
        counter_price: counter,
        floor_price: q.floor,
        round: q.rounds,
        buyer_message: message || "",
      }, { from: ctx.remote ? `planner_agent@${host(ctx.origin)}` : "user" });
      q.total = Number(out.price);
      if (out.action === "accept") q.status = "accepted";
      if (out.message) q.message = out.message;
      q.history.push({ by: "device", price: q.total, note: out.action === "accept" ? "accepted" : out.action === "final" ? "final offer" : "counter" });
      runtime.emit({ type: "negotiation", text: out.action === "accept" ? `Device accepts ${money(q.total, q.currency)}` : `Device ${out.action === "final" ? "final offer" : "counters"} ${money(q.total, q.currency)}` });
      drawQuote(q);
      return { ...publicQuote(q), action: out.action, accepted: out.action === "accept", final: out.action === "final" };
    },
  },
  hold_lease: {
    effect: "write", rpc: true, title: "Hold this lease",
    description: "Move a quoted lease to Lease Held on the lease board.",
    input_schema: { type: "object", required: ["quote_id"], properties: { quote_id: { type: "string" } } },
    precheck({ quote_id }) {
      const q = needQuote(quote_id);
      if (q.status === "leased") throw new OawError("ALREADY_LEASED", "This unit is already leased.");
      if (cards.find((c) => c.quote_id === quote_id)?.status === "Leased") throw new OawError("ALREADY_LEASED", "This unit is already leased.");
    },
    describe({ quote_id }) {
      const q = needQuote(quote_id);
      return {
        price: q.total, currency: q.currency,
        summary: "Hold this unit and move the lease to Lease Held.",
        lines: [
          ["Unit", q.device],
          ["Window", `${q.window_start} → ${q.window_end} (${q.duration_hours}h)`],
          ["Total", money(q.total, q.currency)],
          ["Envelope", Object.entries(q.envelope || {}).map(([k, v]) => `${k}=${v}`).join(" · ")],
          ["Lessee", q.buyer === location.origin ? "walk-in" : host(q.buyer)],
        ],
      };
    },
    handler({ quote_id }) {
      const q = needQuote(quote_id);
      let card = cards.find((c) => c.quote_id === quote_id);
      if (!card) {
        card = {
          id: uid("card"), quote_id, title: q.device,
          window: `${q.window_start} → ${q.window_end}`, hours: q.duration_hours,
          total: q.total, currency: q.currency,
          buyer: q.buyer, status: "Incoming RFQ", created: new Date().toISOString(),
        };
        cards.push(card);
      }
      Object.assign(card, { status: "Lease Held", total: q.total, title: q.device });
      q.status = "held";
      store.save(cards);
      drawBoard();
      drawQuote(q);
      return { quote_id, status: "Lease Held", column: card.status, total: q.total, currency: q.currency };
    },
  },
  confirm_lease: {
    effect: "irreversible", rpc: true, title: "Confirm this lease",
    description: "Confirm the lease at the agreed total and move it to Leased. Cannot be undone; the total must match the quote within $0.50 and the envelope is re-checked.",
    input_schema: {
      type: "object", required: ["quote_id", "total"],
      properties: {
        quote_id: { type: "string" },
        total: { type: "number", minimum: 1 },
        lessee_ref: { type: "string" },
      },
    },
    precheck({ quote_id, total }) {
      const q = needQuote(quote_id);
      if (q.status === "leased") throw new OawError("ALREADY_LEASED", "This unit is already leased.");
      if (cards.find((c) => c.quote_id === quote_id)?.status === "Leased") throw new OawError("ALREADY_LEASED", "This unit is already leased.");
      if (Math.abs(Number(total) - q.total) > 0.5) {
        throw new OawError("TOTAL_MISMATCH", `Total ${money(total, q.currency)} does not match the quoted total ${money(q.total, q.currency)}.`);
      }
      const env = L.clampEnvelope({
        zone: q.rfq?.zone || q.zone,
        temp_c: q.rfq?.temp_c,
        speed_mps: q.rfq?.speed_mps,
        override_interlock: q.rfq?.override_interlock,
      }, q.envelope || unit.envelope || subscriber.envelope || {});
      if (!env.ok) throw new OawError("ENVELOPE", `Envelope re-check failed: ${env.reason}.`);
    },
    describe({ quote_id, total }, ctx) {
      const q = needQuote(quote_id);
      return {
        price: total, currency: q.currency,
        summary: "Confirm this lease and move it to Leased. This action cannot be undone.",
        lines: [
          ["Unit", q.device],
          ["Zone", q.zone || "—"],
          ["Window", `${q.window_start} → ${q.window_end} (${q.duration_hours}h)`],
          ["Agreed total", money(total, q.currency)],
          ["Envelope", Object.entries(q.envelope || {}).map(([k, v]) => `${k}=${v}`).join(" · ")],
          ["Requested by", ctx.origin && ctx.origin !== location.origin ? host(ctx.origin) : "walk-in lessee"],
        ],
      };
    },
    handler({ quote_id, total, lessee_ref }) {
      const q = needQuote(quote_id);
      let card = cards.find((c) => c.quote_id === quote_id);
      if (!card) {
        card = {
          id: uid("card"), quote_id, title: q.device,
          window: `${q.window_start} → ${q.window_end}`, hours: q.duration_hours,
          currency: q.currency, buyer: q.buyer, status: "Incoming RFQ", created: new Date().toISOString(),
        };
        cards.push(card);
      }
      Object.assign(card, {
        status: "Leased", total: Number(total),
        lease_id: uid(subscriber.id_prefix).toUpperCase(),
        lessee_ref: lessee_ref || null, leased_at: new Date().toISOString(),
      });
      q.status = "leased";
      q.total = Number(total);
      store.save(cards);
      drawBoard();
      drawQuote(q);
      return {
        lease_id: card.lease_id, status: "Leased", quote_id,
        total: q.total, currency: q.currency, device: q.device, device_id: q.device_id,
        zone: q.zone, window_start: q.window_start, window_end: q.window_end,
        envelope: q.envelope, telemetry: q.telemetry,
      };
    },
  },
  release_lease: {
    effect: "write", rpc: true, title: "Release this lease",
    description: "Release an active lease and return the unit to Available on the lease board. Cannot be undone.",
    input_schema: { type: "object", required: ["quote_id"], properties: { quote_id: { type: "string" } } },
    precheck({ quote_id }) {
      const q = needQuote(quote_id);
      if (q.status !== "leased") throw new OawError("NOT_LEASED", "Only an active lease can be released.");
      if (cards.find((c) => c.quote_id === quote_id)?.status !== "Leased") throw new OawError("NOT_LEASED", "Only an active lease can be released.");
    },
    describe({ quote_id }, ctx) {
      const q = needQuote(quote_id);
      const card = cards.find((c) => c.quote_id === quote_id);
      return {
        price: q.total, currency: q.currency,
        summary: "Release this lease and return the unit to Available. This action cannot be undone.",
        lines: [
          ["Unit", q.device],
          ["Lease", card?.lease_id || "—"],
          ["Window", `${q.window_start} → ${q.window_end} (${q.duration_hours}h)`],
          ["Agreed total", money(q.total, q.currency)],
          ["Requested by", ctx.origin && ctx.origin !== location.origin ? host(ctx.origin) : "walk-in lessee"],
        ],
      };
    },
    handler({ quote_id }) {
      const q = needQuote(quote_id);
      const card = cards.find((c) => c.quote_id === quote_id);
      if (!card) throw new OawError("NO_CARD", "That lease is not on the board.");
      Object.assign(card, { status: "Available", released_at: new Date().toISOString() });
      q.status = "released";
      store.save(cards);
      drawBoard();
      drawQuote(q);
      return { quote_id, status: "Available", column: card.status, lease_id: card.lease_id || null };
    },
  },
};

runtime = new AgentRuntime({ site: "lab-oven", manifest, network, agentImpl, tools, settingsKey: subscriber.settings_key, approve });
runtime.on((e) => stream.add(e));

/* ---------------------------------------------------- settings + inspector */

createStatusPill($("#pill"), runtime);
const settings = createSettings({ runtime });
$("#settingsBtn").addEventListener("click", () => settings.open());
const inspector = createInspector({
  getEntries: () => [{ label: "This device", url: new URL("agent-manifest.json", location.href).href, manifest, network, cors: "*" }],
});
$("#manifestBtn").addEventListener("click", () => inspector.open());

/* ---------------------------------------------------------- direct use */

async function runDirect(prompt, rfq = null) {
  const label = rfq
    ? `${prompt || "Lease request"} · ${rfq.window_start || "?"} → ${rfq.window_end || "?"}`
    : String(prompt || "Lease request");
  runtime.emit({ type: "run_start", prompt: label });
  try {
    const q = await designAndQuote(rfq ? { rfq, request: prompt || "" } : { request: String(prompt || "") }, { log: true });
    runtime.emit({
      type: "run_end",
      ok: q.status === "quoted",
      summary: q.status === "quoted" ? `${q.device} · ${q.duration_hours}h · ${money(q.total, q.currency)}` : undefined,
      error: q.status === "quoted" ? undefined : (q.message || q.reason || "No quote"),
    });
    return q;
  } catch (e) {
    runtime.emit({ type: "run_end", ok: false, error: `${e.code || "ERROR"}: ${e.message}` });
    throw e;
  }
}

function collectRfq() {
  const ask = $("#ask").value.trim();
  const parsed = ask ? L.parseLeaseRequest(ask) : null;
  const tempRaw = $("#tempC").value;
  const temp = Number(tempRaw);
  return {
    capability: subscriber.capability,
    zone: parsed?.zone || subscriber.zone || null,
    window_start: $("#windowStart").value || parsed?.window_start || null,
    window_end: $("#windowEnd").value || parsed?.window_end || null,
    qty: 1,
    max_budget: parsed?.max_budget ?? null,
    currency: "USD",
    prefs: parsed?.prefs || [],
    temp_c: tempRaw !== "" && Number.isFinite(temp) ? temp : null,
  };
}

const localDT = (offsetDays, hhmm) => {
  const d = new Date(Date.now() + offsetDays * 86400000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}T${hhmm}`;
};
$("#windowStart").value = localDT(1, "09:00");
$("#windowEnd").value = localDT(1, "11:00");

$("#quoteForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const btn = $("#runQuote");
  btn.disabled = true;
  try { await runDirect($("#ask").value.trim(), collectRfq()); } catch {} finally { btn.disabled = false; }
});
for (const ex of [
  "heat in Lab 2 on 2027-06-12 from 09:00 to 11:00, budget $40",
  "oven in Lab 2 2027-06-13 14:00 to 16:00, quiet",
  "heat 2027-06-14 08:00 to 10:30, budget $35",
]) {
  $("#examples").append(h("button", {
    class: "chip", type: "button", text: ex,
    onclick: () => {
      $("#ask").value = ex;
      const p = L.parseLeaseRequest(ex);
      $("#windowStart").value = p.window_start;
      $("#windowEnd").value = p.window_end;
      $("#ask").focus();
    },
  }));
}

/* ------------------------------------------------------- interoperability */

const trusted = Array.isArray(manifest.rpc?.trusted_origins) ? manifest.rpc.trusted_origins : [];
serveRpc({
  runtime,
  trustedOrigins: trusted,
  consent: (r) => consent({ ...r, direction: "inbound" }),
  methods: {
    ping: () => ({ site: subscriber.id, name: manifest.name, ready: true, provider: runtime.describeProvider().label }),
    manifest: () => manifest,
    getState: () => getState(),
    run: ({ prompt }, ctx) => designAndQuote({ request: String(prompt || "") }, { ...ctx, log: false }),
    // The directory reads { ok, result } / { ok, error }; hotel-style peers read { status, result }.
    // One envelope carries both so either consumer works.
    callTool: async ({ tool, args }, ctx) => {
      const r = await runtime.callTool(String(tool), args || {}, ctx);
      const out = { ...r, ok: r?.status === "succeeded" };
      if (!out.ok && !out.error) out.error = r?.status === "declined" ? "Declined on the device site." : `Tool ${tool} ${r?.status || "failed"}.`;
      return out;
    },
  },
});

function getState() {
  return {
    site: "lab-oven",
    provider: runtime.describeProvider(),
    device: {
      id: subscriber.id, name: subscriber.name, kind: subscriber.kind,
      capability: subscriber.capability, zone: subscriber.zone,
      base_rate: subscriber.base_rate, currency: subscriber.currency, envelope: subscriber.envelope,
    },
    board: { columns: COLUMNS, cards: cards.map((c) => ({ ...c })) },
    quotes: [...quotes.values()].map(publicQuote),
    units: inventory.units.units.map((u) => ({ id: u.id, label: u.label, capability: u.capability, zone: u.zone, base_rate: u.base_rate, envelope: u.envelope, telemetry: u.telemetry })),
    stats: { ...runtime.stats },
  };
}
exposeGlobal({
  manifest,
  run: (prompt) => runDirect(String(prompt || "")),
  callTool: (name, args) => runtime.callTool(name, args, { origin: location.origin }),
  getState,
});

/* ----------------------------------------------------------------- boot */

drawTelemetry();
drawEnvelope();
drawBoard();
drawQuote(null);
await Promise.race([runtime.probeNano(), new Promise((r) => setTimeout(r, 2500))]);
stream.add({
  type: "note",
  text: `Build ${BUILD} · network "${network.metadata.name}" loaded from agent-manifest.json · ${runtime.describeProvider().label}${embedded ? " · embedded by a directory site" : ""}`,
});
document.body.dataset.ready = "true";
