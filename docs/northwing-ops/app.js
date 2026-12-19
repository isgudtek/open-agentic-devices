/**
 * Northwing Ops — service-provider operator over four units (lock, sense, clean, lift).
 * dispatcher -> rate_manager -> reservations (rule-based lease board).
 * Modeled on hotel-aurora/app.js with an operator twist: quote_lease picks one unit
 * from the roster, clamps the request into that unit's envelope, and log:false never
 * touches the board.
 */
import { AgentRuntime, serveRpc, exposeGlobal, OawError, uid } from "./shared/oaw-core.js?v=3479cabaa5";
import { h, $, money, createStream, createApproval, createConsent, createSettings, createStatusPill, createInspector } from "./shared/oaw-ui.js?v=3479cabaa5";
import { createDataSource } from "./shared/device-data.js?v=3479cabaa5";
import * as L from "./shared/device-logic.js?v=3479cabaa5";

const embedded = window.parent !== window || new URLSearchParams(location.search).has("embedded");
document.body.classList.toggle("embedded", embedded);

const BUILD = document.querySelector('meta[name="oaw-build"]')?.content || "dev";
const subscriber = await (await fetch("./subscriber.json", { cache: "no-store" })).json();
L.configureDevice(subscriber);
document.title = `${subscriber.name} — open agentic operator`;
$("#siteName").textContent = subscriber.name;
$("#siteSub").textContent = subscriber.tagline || `Service provider · controls ${subscriber.controls?.length || 1} units`;
const manifest = await (await fetch("./agent-manifest.json", { cache: "no-store" })).json();
const network = await (await fetch(`./${manifest.networks[0].hocon}`, { cache: "no-store" })).json();
const host = (origin) => { try { return new URL(origin).host; } catch { return origin; } };

/* ----------------------------------------------------------- board store */

class BoardStore {
  constructor(key) { this.key = key; }
  load() { try { const v = JSON.parse(localStorage.getItem(this.key) || "[]"); return Array.isArray(v) ? v : []; } catch { return []; } }
  save(cards) { localStorage.setItem(this.key, JSON.stringify(cards)); }
}
const COLUMNS = ["Incoming RFQ", "Lease Held", "Leased"];
const store = new BoardStore(subscriber.board_key);
// Cards persist across sessions; backfill the window fields the availability check needs.
let cards = store.load().map((c) => {
  const [ws, we] = String(c.window || "").split(" → ");
  return { ...c, window_start: c.window_start || ws || null, window_end: c.window_end || we || null };
});
const quotes = new Map();

/* ----------------------------------------------------------- roster data */

const ds = createDataSource(subscriber.data_source);
const inventory = { units: await ds.getUnits(), rates: await ds.getRates() };
const unitById = new Map(inventory.units.units.map((u) => [u.id, u]));
const UNQUOTEABLE = ["maintenance", "offline"];
const currency = () => inventory.rates?.currency || subscriber.currency || "USD";

/** Units that may be quoted right now: right capability, no maintenance/offline, no overlapping hold or lease. */
function quoteableUnits(rfq) {
  const a = L.parseWindow(rfq?.window_start), b = L.parseWindow(rfq?.window_end);
  const busy = new Set();
  if (Number.isFinite(a) && Number.isFinite(b)) {
    for (const c of cards) {
      if (c.status !== "Lease Held" && c.status !== "Leased") continue;
      const x = L.parseWindow(c.window_start), y = L.parseWindow(c.window_end);
      if (Number.isFinite(x) && Number.isFinite(y) && a < y && x < b) busy.add(c.unit_id);
    }
  }
  return {
    units: inventory.units.units.filter((u) =>
      !UNQUOTEABLE.includes(u.telemetry?.status)
      && !busy.has(u.id)
      && (!rfq?.capability || u.capability === rfq.capability)),
  };
}

/** Board state of a unit: quoted | held | leased | null. */
function unitBoardState(unitId) {
  const card = cards.find((c) => c.unit_id === unitId && COLUMNS.includes(c.status));
  if (!card) return null;
  return card.status === "Lease Held" ? "held" : card.status === "Leased" ? "leased" : "quoted";
}
function unitStatus(u) {
  return unitBoardState(u.id) || u.telemetry?.status || "idle";
}
const STATUS_LABEL = {
  idle: "idle", busy: "busy", maintenance: "maintenance", offline: "offline",
  quoted: "quoted", held: "held", leased: "leased",
};

/* ---------------------------------------------------------- UI helpers */

const stream = createStream($("#stream"));
const approve = createApproval();
const consent = createConsent();

function drawHero() {
  const units = inventory.units.units;
  const caps = [...new Set(units.map((u) => u.capability))];
  const zones = [...new Set(units.map((u) => u.zone).filter(Boolean))];
  $("#heroKind").textContent = subscriber.kind === "operator" ? "Service provider operator" : "Device site";
  $("#heroName").textContent = subscriber.name;
  $("#heroBadge").textContent = subscriber.kind || "operator";
  $("#heroControls").textContent = `controls ${subscriber.controls?.length || units.length} units`;
  $("#heroZones").textContent = zones.length ? `· ${zones.join(" · ")}` : "";
  $("#heroUnits").textContent = String(units.length);
  $("#heroCaps").replaceChildren(
    ...caps.map((c) => h("span", { class: "cap op", text: c })),
    h("span", { class: "cap op", text: "device.lease" }),
  );
}

function drawRoster() {
  const units = inventory.units.units;
  const free = units.filter((u) => unitStatus(u) === "idle").length;
  $("#rosterCount").textContent = `· ${units.length} units · ${free} ready`;
  $("#roster").replaceChildren(...units.map((u) => {
    const st = unitStatus(u);
    const batt = Number.isFinite(Number(u.telemetry?.battery)) ? `${Math.round(Number(u.telemetry.battery) * 100)}%` : "—";
    const pct = Number.isFinite(Number(u.telemetry?.battery)) ? Math.max(0, Math.min(100, Math.round(Number(u.telemetry.battery) * 100))) : 0;
    return h("div", { class: "roster-row", "data-unit": u.id },
      h("span", { class: `dot ${st} pulse`, title: STATUS_LABEL[st] || st }),
      h("div", { class: "rmain" },
        h("strong", { class: "rlabel", text: u.label }),
        h("span", { class: "id", text: `${u.id} · ${u.zone || "no zone"} · $${u.base_rate}/h` })),
      h("span", { class: "cap op", text: u.capability }),
      h("span", { class: `st ${st}`, text: STATUS_LABEL[st] || st }),
      h("div", { class: "rbat" },
        h("span", { class: "bnum", text: batt }),
        h("div", { class: "batt" }, h("i", { style: `width:${pct}%` }))));
  }));
}

function drawEnvNotes() {
  $("#envNotes").replaceChildren(...inventory.units.units.map((u) => h("div", { class: "env" },
    h("span", { class: "env-h", text: `${u.label} · ${u.capability}` }),
    ...Object.entries(u.envelope || {}).map(([k, v]) => h("span", { class: "pair" },
      h("dt", { text: k }), h("dd", { text: String(v) }))),
    ...(u.blocked_windows || []).length
      ? [h("span", { class: "pair" }, h("dt", { text: "blocked" }), h("dd", { text: u.blocked_windows.join(", ") }))]
      : [],
  )));
}

function drawBoard() {
  for (const col of COLUMNS) {
    const list = $(`[data-col="${col}"] .cards`);
    const items = cards.filter((c) => c.status === col);
    $(`[data-col="${col}"] .count`).textContent = String(items.length);
    list.replaceChildren(...items.map((c) => {
      const q = quotes.get(c.quote_id);
      return h("li", { class: "bcard" },
        h("p", { class: "btitle", text: c.title }),
        h("p", { class: "bmeta", text: `${c.window || `${c.window_start} → ${c.window_end}`} · ${c.hours}h · ${money(c.total, c.currency || currency())}` }),
        h("p", { class: "bmeta", text: `${c.unit_id} · ${c.buyer === location.origin ? "walk-in" : `agent: ${host(c.buyer)}`}` }),
        c.lease_id ? h("p", { class: "bmeta", text: `Lease ${c.lease_id}` }) : null,
        col === "Incoming RFQ" && q && (q.status === "open" || q.status === "accepted")
          ? h("button", { class: "oaw-btn small", type: "button", text: "Hold lease", onclick: () => act(() => runtime.callTool("hold_lease", { quote_id: c.quote_id })) })
          : null,
        col === "Lease Held" && q && q.status !== "leased"
          ? h("button", { class: "oaw-btn small primary", type: "button", text: "Confirm lease", onclick: () => act(() => runtime.callTool("confirm_lease", { quote_id: c.quote_id, total: q.total })) })
          : null,
        col === "Leased" && q
          ? h("button", { class: "oaw-btn small", type: "button", text: "Release lease", onclick: () => act(() => runtime.callTool("release_lease", { quote_id: c.quote_id })) })
          : null,
      );
    }));
  }
  drawRoster();
}

function drawQuote(q) {
  const box = $("#quote");
  if (!q) {
    box.replaceChildren(h("p", { class: "oaw-muted", text: "Ask the dispatcher or pick a window to get a lease quote." }));
    return;
  }
  if (q.status === "rejected") {
    box.replaceChildren(
      h("p", { class: "qkicker", text: "Unable to quote" }),
      h("p", { class: "qmsg", text: q.message || q.reason || "No unit is available for that window." }),
    );
    return;
  }
  const card = cards.find((c) => c.quote_id === q.quote_id);
  const boardState = card ? card.status : "not logged";
  const env = q.envelope ? Object.entries(q.envelope).map(([k, v]) => `${k}=${v}`).join(" · ") : "";
  box.replaceChildren(...[
    h("div", { class: "qhead" },
      h("div", {},
        h("p", { class: "qkicker", text: q.status === "leased" ? "Lease confirmed" : q.status === "held" ? "Lease held" : "Lease quote" }),
        h("p", { class: "qprice", text: money(q.total, q.currency) }),
        q.list_total && q.list_total !== q.total ? h("p", { class: "oaw-muted small", text: `List total ${money(q.list_total, q.currency)}` }) : null,
      ),
      h("dl", { class: "qkv" }, ...[
        ["Quote", q.quote_id],
        ["Unit", `${q.device} (${q.device_id})`],
        ["Operator", q.operator || subscriber.name],
        ["Capability", q.capability || "—"],
        ["Zone", q.zone || "—"],
        ["Window", `${q.window_start} → ${q.window_end}`],
        ["Hours", String(q.duration_hours)],
        ["Hourly", money(q.hourly_rate, q.currency)],
        ["Floor", money(q.floor, q.currency)],
        ["Board", boardState],
        ["Requester", q.buyer === location.origin ? "walk-in" : host(q.buyer)],
      ].flatMap(([k, v]) => [h("dt", { text: k }), h("dd", { text: String(v) })]))),
    env ? h("div", { class: "env" },
      h("span", { class: "env-h", text: "Envelope (law)" }),
      ...Object.entries(q.envelope || {}).map(([k, v]) => h("span", { class: "pair" }, h("dt", { text: k }), h("dd", { text: String(v) })))) : null,
    q.telemetry && Object.keys(q.telemetry).length
      ? h("p", { class: "oaw-muted small", text: `Telemetry · ${Object.entries(q.telemetry).map(([k, v]) => `${k}: ${v}`).join(" · ")}` })
      : null,
    q.message ? h("p", { class: "qmsg", text: q.message }) : null,
    q.history?.length > 1 ? h("ol", { class: "qhist" }, ...q.history.map((x) => h("li", { class: x.by }, `${x.by === "lessee" ? "Lessee" : "Operator"}: ${money(x.price, q.currency)}${x.note ? ` · ${x.note}` : ""}`))) : null,
    h("div", { class: "oaw-row" },
      q.status === "open" || q.status === "accepted"
        ? h("button", { class: "oaw-btn", type: "button", text: "Hold lease", onclick: () => act(() => runtime.callTool("hold_lease", { quote_id: q.quote_id })) })
        : null,
      ["open", "accepted", "held"].includes(q.status)
        ? h("button", { class: "oaw-btn primary", type: "button", text: `Confirm lease at ${money(q.total, q.currency)}`, onclick: () => act(() => runtime.callTool("confirm_lease", { quote_id: q.quote_id, total: q.total })) })
        : null,
      q.status === "leased"
        ? h("button", { class: "oaw-btn", type: "button", text: "Release lease", onclick: () => act(() => runtime.callTool("release_lease", { quote_id: q.quote_id })) })
        : null,
      q.status === "released" ? h("span", { class: "oaw-muted small", text: "Released — this unit is back on the roster as available." }) : null,
    ),
  ].filter(Boolean));
}

async function act(fn) {
  try {
    const r = await fn();
    if (r?.status === "failed") stream.add({ type: "error", text: r.error });
    else if (r?.status === "declined") stream.add({ type: "note", text: "Rejected — nothing was written to the board." });
  } catch (e) { stream.add({ type: "error", text: e.message }); }
}

/* ------------------------------------------------------- agents + tools */

const quoteFrom = (input) => L.normalizeRfq(input?.rfq || null, { request: input?.request || "" });
const buildFor = (rfq) => L.buildQuote(rfq, {
  units: quoteableUnits(rfq), rates: inventory.rates, operatorName: subscriber.name,
});

function normalizeDispatcher(out, input) {
  const rfq = quoteFrom(input);
  const cur = currency();
  const base = buildFor(rfq);
  if (base.status !== "quoted") {
    const reason = base.reason || "No unit is available for that window.";
    return {
      status: "rejected", quote_id: "", operator: subscriber.name,
      device: "", device_id: "", capability: rfq.capability || "", zone: rfq.zone || null,
      window_start: rfq.window_start || "", window_end: rfq.window_end || "",
      duration_hours: 0, hourly_rate: 0, total: 0, floor: 0, currency: cur,
      envelope: {}, telemetry: {}, message: reason, reason,
    };
  }
  // The model may name another roster unit; honour it only when the site's own rules allow it.
  let q = base;
  const pick = typeof out?.device_id === "string" ? unitById.get(out.device_id) : null;
  if (pick && pick.id !== base.device_id && (!rfq.zone || !pick.zone || pick.zone === rfq.zone)) {
    const allowed = quoteableUnits(rfq).units.some((u) => u.id === pick.id);
    const alt = allowed
      ? L.buildQuote(rfq, { units: { units: [pick] }, rates: inventory.rates, operatorName: subscriber.name })
      : { status: "rejected" };
    if (alt.status === "quoted") q = alt;
  }
  return {
    ...q,
    status: "quoted",
    quote_id: typeof out?.quote_id === "string" && /^LQ[\w-]*$/.test(out.quote_id) ? out.quote_id : uid("LQ"),
    message: typeof out?.message === "string" && out.message.trim() ? out.message.slice(0, 400) : q.message,
  };
}

function logRfq(q) {
  const existing = cards.find((c) => c.quote_id === q.quote_id);
  if (existing) return existing;
  const card = {
    id: uid("card"), quote_id: q.quote_id, unit_id: q.device_id, title: q.device,
    window: `${q.window_start} → ${q.window_end}`,
    window_start: q.window_start, window_end: q.window_end,
    hours: q.duration_hours,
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
  dispatcher: {
    prompt: (input) => (input?.rfq ? `Lease RFQ for the fleet:\n${JSON.stringify(input.rfq)}` : `Lease request:\n${input?.request || ""}`),
    deterministic: (input) => buildFor(quoteFrom(input)),
    normalize: (out, input) => normalizeDispatcher(out, input),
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
      if (price !== raw) runtime?.emit?.({ type: "note", agent: "rate_manager", text: `Operator policy: clamped offer to the ${money(floor, "USD")} discount floor` });
      if (r.policy) runtime?.emit?.({ type: "note", agent: "rate_manager", text: `Operator policy: ${r.policy}` });
      return { action: r.action, price, message: r.message };
    },
  },
  reservations: {
    ruleBased: true,
    async run({ quote_id, log, hold, confirm, release, price }) {
      const q = needQuote(quote_id);
      let card = cards.find((c) => c.quote_id === quote_id) || null;
      if (log && !card) card = logRfq(q);
      if (hold && q.status !== "held" && q.status !== "leased") await runtime.callTool("hold_lease", { quote_id });
      if (confirm && q.status !== "leased") {
        const total = Number.isFinite(Number(price)) ? Number(price) : q.total;
        await runtime.callTool("confirm_lease", { quote_id, total });
      }
      if (release && q.status === "leased") await runtime.callTool("release_lease", { quote_id });
      card = cards.find((c) => c.quote_id === quote_id) || card;
      return {
        quote_id, logged: !!card, column: card?.status || null,
        held: q.status === "held", leased: q.status === "leased",
      };
    },
  },
};

const publicQuote = (q) => ({
  status: "quoted",
  quote_id: q.quote_id,
  operator: q.operator || subscriber.name,
  device: q.device,
  device_id: q.device_id,
  capability: q.capability,
  zone: q.zone,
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
  prefs_matched: q.prefs_matched,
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
  const out = await runtime.runAgent("dispatcher", { rfq: parsed, request: request || "" }, { from });
  if (out.status !== "quoted") {
    runtime.emit({ type: "note", agent: "dispatcher", text: out.message || out.reason || "No unit could be quoted." });
    drawQuote(out);
    return out;
  }
  const q = {
    ...out,
    list_total: out.total,
    rounds: 0,
    status: "open",
    buyer: ctx.origin || location.origin,
    history: [{ by: "operator", price: out.total, note: "list total" }],
    created: Date.now(),
  };
  quotes.set(q.quote_id, q);
  await runtime.runAgent("reservations", { quote_id: q.quote_id, log: ctx.log !== false }, { from: "dispatcher" });
  drawQuote(q);
  return publicQuote(q);
}

const publicUnit = (u) => ({
  id: u.id, label: u.label, capability: u.capability, zone: u.zone || null,
  base_rate: u.base_rate, envelope: u.envelope || {}, telemetry: u.telemetry || {},
  blocked_windows: u.blocked_windows || [], prefs: u.prefs || [],
  state: unitStatus(u), board: unitBoardState(u.id),
  quoteable: !UNQUOTEABLE.includes(u.telemetry?.status),
});

const tools = {
  get_device_state: {
    effect: "read", rpc: true, title: "Read the operator state",
    description: "Operator profile, full roster with per-unit state, rates and board columns for grounding.",
    input_schema: { type: "object", properties: {} },
    handler: () => ({
      operator: {
        id: subscriber.id, name: subscriber.name, kind: subscriber.kind,
        controls: subscriber.controls, zone: subscriber.zone ?? null,
        max_discount: subscriber.max_discount, base_rate: subscriber.base_rate,
        currency: currency(), tagline: subscriber.tagline,
      },
      units: inventory.units.units.map(publicUnit),
      rates: {
        currency: currency(), taxes_pct: inventory.rates.taxes_pct, peaks: inventory.rates.peaks,
      },
      board_columns: COLUMNS,
      board: { columns: COLUMNS, cards: cards.map((c) => ({ ...c })) },
    }),
  },
  list_units: {
    effect: "read", rpc: true, title: "List the fleet roster",
    description: "Operator-only extra: every unit with its live state (idle/maintenance/offline, held, leased), battery and envelope.",
    input_schema: { type: "object", properties: {} },
    handler: () => ({
      operator: subscriber.name,
      count: inventory.units.units.length,
      units: inventory.units.units.map((u) => {
        const card = cards.find((c) => c.unit_id === u.id && (c.status === "Lease Held" || c.status === "Leased"));
        return {
          id: u.id, label: u.label, capability: u.capability, zone: u.zone || null,
          base_rate: u.base_rate, state: unitStatus(u),
          battery: Number.isFinite(Number(u.telemetry?.battery)) ? Number(u.telemetry.battery) : null,
          envelope: u.envelope || {}, telemetry: u.telemetry || {},
          quote_id: card?.quote_id || null,
          window: card ? (card.window || `${card.window_start} → ${card.window_end}`) : null,
          quoteable: !UNQUOTEABLE.includes(u.telemetry?.status),
        };
      }),
    }),
  },
  search_availability: {
    effect: "read", rpc: true, title: "Search availability",
    description: "Units free for a window, with hourly and total rates and the reason any unit is not.",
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
      if (!hours) {
        return { status: "rejected", reason: "window_end must be after window_start.", window_start, window_end, hours: 0, units: [] };
      }
      const free = quoteableUnits({ window_start, window_end });
      const freeIds = new Set(free.units.map((u) => u.id));
      const rows = inventory.units.units
        .filter((u) => !capability || u.capability === capability)
        .map((u) => {
          const q = L.quoteLease({ unit: u, rates: inventory.rates, windowStart: window_start, windowEnd: window_end });
          const state = unitStatus(u);
          const reason = !freeIds.has(u.id)
            ? (UNQUOTEABLE.includes(u.telemetry?.status) ? `${u.label} is ${u.telemetry.status}` : `${u.label} is ${state} for that window`)
            : (q.ok ? null : (q.reason || `${u.label} is not available.`));
          return {
            id: u.id, label: u.label, capability: u.capability, zone: u.zone || null,
            available: !reason,
            hourly_rate: q.ok ? q.hourly_rate : null,
            total: q.ok ? q.list_total : null,
            currency: q.ok ? q.currency : currency(),
            state, reason,
            telemetry: u.telemetry || {},
          };
        });
      return {
        status: "ok", window_start, window_end, hours,
        capability: capability || null, units: rows,
        available_count: rows.filter((r) => r.available).length,
      };
    },
  },
  quote_lease: {
    effect: "read", rpc: true, title: "Quote a lease",
    description: "Build a Lease quote from an RFQ against this operator's roster; the dispatcher picks a unit matching capability and zone. log:false is a comparison quote; nothing is written to the board.",
    input_schema: {
      type: "object", required: ["rfq"],
      properties: { rfq: { type: "object" }, log: { type: "boolean", description: "false for comparison quotes; default true" } },
    },
    handler: ({ rfq, log }, ctx) => designAndQuote({ rfq }, { ...ctx, log: log !== false }),
  },
  negotiate_lease: {
    effect: "read", rpc: true, title: "Counter a lease quote",
    description: "Non-binding counter-offer on an open quote. Max 3 rounds; never below the operator's discount floor.",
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
      }, { from: ctx.remote ? `lessee_agent@${host(ctx.origin)}` : "user" });
      q.total = Number(out.price);
      if (out.action === "accept") q.status = "accepted";
      if (out.message) q.message = out.message;
      q.history.push({ by: "operator", price: q.total, note: out.action === "accept" ? "accepted" : out.action === "final" ? "final offer" : "counter" });
      runtime.emit({ type: "negotiation", text: out.action === "accept" ? `Operator accepts ${money(q.total, q.currency)}` : `Operator ${out.action === "final" ? "final offer" : "counters"} ${money(q.total, q.currency)}` });
      const card = cards.find((c) => c.quote_id === quote_id);
      if (card) { card.total = q.total; store.save(cards); drawBoard(); }
      drawQuote(q);
      return { ...publicQuote(q), action: out.action, accepted: out.action === "accept", final: out.action === "final" };
    },
  },
  hold_lease: {
    effect: "write", rpc: true, title: "Hold this lease",
    description: "Move a quoted lease to Lease Held on the board.",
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
          ["Unit", `${q.device} (${q.device_id})`],
          ["Window", `${q.window_start} → ${q.window_end} (${q.duration_hours} hours)`],
          ["Total", money(q.total, q.currency)],
          ["Envelope", Object.entries(q.envelope || {}).map(([k, v]) => `${k}=${v}`).join(" · ") || "—"],
          ["Requester", q.buyer === location.origin ? "walk-in" : host(q.buyer)],
        ],
      };
    },
    handler({ quote_id }) {
      const q = needQuote(quote_id);
      let card = cards.find((c) => c.quote_id === quote_id);
      if (!card) {
        card = {
          id: uid("card"), quote_id, unit_id: q.device_id, title: q.device,
          window: `${q.window_start} → ${q.window_end}`,
          window_start: q.window_start, window_end: q.window_end,
          hours: q.duration_hours,
          total: q.total, currency: q.currency, buyer: q.buyer, status: "Incoming RFQ",
          created: new Date().toISOString(),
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
    description: "Confirm the lease at the agreed total and move the unit to Leased. Cannot be undone; the total must match the quote within $0.50 and the envelope is re-checked.",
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
      const unit = unitById.get(q.device_id);
      if (!unit) throw new OawError("NO_UNIT", `Unit ${q.device_id} is no longer in the roster.`);
      if (UNQUOTEABLE.includes(unit.telemetry?.status)) {
        throw new OawError("UNIT_UNAVAILABLE", `${unit.label} is ${unit.telemetry.status} and cannot be leased.`);
      }
      const env = L.clampEnvelope({ zone: q.zone || unit.zone }, unit.envelope || {});
      if (!env.ok) throw new OawError("ENVELOPE", `Envelope violation: ${env.reason}.`);
    },
    describe({ quote_id, total }, ctx) {
      const q = needQuote(quote_id);
      return {
        price: total, currency: q.currency,
        summary: "Confirm this lease and move the unit to Leased. This action cannot be undone.",
        lines: [
          ["Destination", `${location.origin} · board → Leased`],
          ["Unit", `${q.device} (${q.device_id})`],
          ["Window", `${q.window_start} → ${q.window_end} (${q.duration_hours} hours)`],
          ["Agreed total", money(total, q.currency)],
          ["Envelope", Object.entries(q.envelope || {}).map(([k, v]) => `${k}=${v}`).join(" · ") || "—"],
          ["Requested by", ctx.origin && ctx.origin !== location.origin ? host(ctx.origin) : "walk-in"],
        ],
      };
    },
    handler({ quote_id, total, lessee_ref }) {
      const q = needQuote(quote_id);
      let card = cards.find((c) => c.quote_id === quote_id);
      if (!card) {
        card = {
          id: uid("card"), quote_id, unit_id: q.device_id, title: q.device,
          window: `${q.window_start} → ${q.window_end}`,
          window_start: q.window_start, window_end: q.window_end,
          hours: q.duration_hours,
          total: q.total, currency: q.currency, buyer: q.buyer, status: "Incoming RFQ",
          created: new Date().toISOString(),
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
        total: q.total, currency: q.currency, operator: subscriber.name,
        device: q.device, device_id: q.device_id,
        window_start: q.window_start, window_end: q.window_end,
      };
    },
  },
  release_lease: {
    effect: "write", rpc: true, title: "Release this lease",
    description: "Return a held or leased unit to the board as Available.",
    input_schema: { type: "object", required: ["quote_id"], properties: { quote_id: { type: "string" } } },
    precheck({ quote_id }) {
      const q = needQuote(quote_id);
      if (q.status !== "held" && q.status !== "leased") {
        throw new OawError("NO_ACTIVE_LEASE", "This quote is not held or leased, so there is nothing to release.");
      }
    },
    describe({ quote_id }) {
      const q = needQuote(quote_id);
      return {
        summary: "Release this unit back to Available. The lease ends and the unit returns to the roster.",
        lines: [
          ["Unit", `${q.device} (${q.device_id})`],
          ["Window", `${q.window_start} → ${q.window_end}`],
          ["Status", q.status === "leased" ? "Leased" : "Lease Held"],
        ],
      };
    },
    handler({ quote_id }) {
      const q = needQuote(quote_id);
      cards = cards.filter((c) => c.quote_id !== quote_id);
      q.status = "released";
      store.save(cards);
      drawBoard();
      drawQuote(q);
      runtime.emit({ type: "note", agent: "reservations", text: `${q.device} released — back to Available on the roster.` });
      return { quote_id, status: "Available", device_id: q.device_id, released_at: new Date().toISOString() };
    },
  },
};

runtime = new AgentRuntime({
  site: "northwing-ops", manifest, network, agentImpl, tools,
  settingsKey: subscriber.settings_key, approve,
});
runtime.on((e) => stream.add(e));

/* ---------------------------------------------------- settings + inspector */

createStatusPill($("#pill"), runtime);
const settings = createSettings({ runtime });
$("#settingsBtn").addEventListener("click", () => settings.open());
const inspector = createInspector({
  getEntries: () => [{ label: "This operator", url: new URL("agent-manifest.json", location.href).href, manifest, network, cors: "*" }],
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
      summary: q.status === "quoted"
        ? `${q.device} · ${q.duration_hours}h · ${money(q.total, q.currency)}`
        : undefined,
      error: q.status === "quoted" ? undefined : (q.message || q.reason || "No quote"),
    });
    return q;
  } catch (e) {
    runtime.emit({ type: "run_end", ok: false, error: `${e.code || "ERROR"}: ${e.message}` });
    throw e;
  }
}

/** Capability named in free text, or null when the ask leaves it open. */
function capabilityFromText(text) {
  const t = String(text || "");
  if (!t.trim()) return null;
  const hit = L.CAPABILITIES.find((c) => new RegExp(`\\b${c}s?\\b`, "i").test(t));
  if (hit) return hit;
  const lower = t.toLowerCase();
  if (/\boven|bake|heat|kiln\b/.test(lower)) return "heat";
  if (/\bvacuum|mop|clean|sweep\b/.test(lower)) return "clean";
  if (/\block|door\b/.test(lower)) return "lock";
  if (/\bsensor|monitor|air quality\b/.test(lower)) return "sense";
  if (/\barm|lift|pick\b/.test(lower)) return "lift";
  if (/\bpatrol|guard\b/.test(lower)) return "patrol";
  if (/\brobot|deliver|move\b/.test(lower)) return "move";
  return null;
}

function collectRfq() {
  const ask = $("#ask").value.trim();
  const parsed = ask ? L.parseLeaseRequest(ask) : null;
  const capSel = $("#capability").value || null;
  const ws = $("#windowStart").value || null;
  const we = $("#windowEnd").value || null;
  const textDates = /\d{4}-\d{2}-\d{2}/.test(ask);
  const rfq = L.normalizeRfq({
    capability: capSel || capabilityFromText(ask) || parsed?.capability || null,
    zone: parsed?.zone || null,
    window_start: textDates && parsed?.window_start ? parsed.window_start : ws,
    window_end: textDates && parsed?.window_end ? parsed.window_end : we,
    duration_hours: textDates ? undefined : (ws && we ? L.hoursBetween(ws, we) : parsed?.duration_hours),
    qty: 1,
    max_budget: parsed?.max_budget ?? null,
    currency: "USD",
    prefs: parsed?.prefs || [],
  }, { request: ask });
  // "any" stays open: normalizeRfq always falls back to a concrete capability.
  if (!capSel && !capabilityFromText(ask)) rfq.capability = null;
  return rfq;
}

const day = (offset) => {
  const d = new Date(Date.now() + offset * 86400000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
$("#windowStart").value = `${day(1)}T09:00`;
$("#windowEnd").value = `${day(1)}T11:00`;

$("#quoteForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const btn = $("#runQuote");
  btn.disabled = true;
  try { await runDirect($("#ask").value.trim(), collectRfq()); } catch {} finally { btn.disabled = false; }
});
for (const ex of [
  "clean the atrium 2027-06-13 09:00 to 11:00, quiet, budget $40",
  "lock in Lobby 2027-06-14 22:00 to 23:30, budget $20",
  "sense air quality in Lab 2 2027-06-17 08:00 to 10:00, budget $15",
  "lift in Bay 3 2027-06-16 13:00 to 15:00, budget $90",
]) {
  $("#examples").append(h("button", { class: "chip", type: "button", text: ex, onclick: () => { $("#ask").value = ex; $("#ask").focus(); } }));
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
    site: "northwing-ops",
    provider: runtime.describeProvider(),
    operator: {
      id: subscriber.id, name: subscriber.name, kind: subscriber.kind,
      controls: subscriber.controls, max_discount: subscriber.max_discount, currency: currency(),
    },
    board: { columns: COLUMNS, cards: cards.map((c) => ({ ...c })) },
    quotes: [...quotes.values()].map(publicQuote),
    units: inventory.units.units.map(publicUnit),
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

drawHero();
drawEnvNotes();
drawBoard();
drawQuote(null);
await Promise.race([runtime.probeNano(), new Promise((r) => setTimeout(r, 2500))]);
stream.add({
  type: "note",
  text: `Build ${BUILD} · network "${network.metadata.name}" loaded from agent-manifest.json · ${runtime.describeProvider().label}${embedded ? " · embedded by a peer site" : ""}`,
});
document.body.dataset.ready = "true";
