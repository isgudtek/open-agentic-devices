/**
 * device-logic.js: pure policy and parsing for agentic device sites.
 * No DOM, no fetch — unit-testable in Node. The model proposes; these functions decide.
 */
import { quoteLease, floorTotal, hoursBetween, isWindowFree, clampEnvelope, parseWindow } from "./device-data.js?v=3479cabaa5";

export const MAX_ROUNDS = 3;
export const CAPABILITIES = ["heat", "move", "clean", "patrol", "lock", "sense", "charge", "dispense", "lift"];

/** Mutable device/operator profile; configureDevice(subscriber.json) fills it. */
export const DEVICE = {
  id: "device", id_prefix: "DV", name: "Device", kind: "device",
  capability: "sense", zone: null,
  max_discount: 0.1, base_rate: 10, currency: "USD",
  controls: [],
};
export function configureDevice(cfg = {}) {
  Object.assign(DEVICE, {
    id: cfg.id || DEVICE.id,
    id_prefix: cfg.id_prefix || DEVICE.id_prefix,
    name: cfg.name || DEVICE.name,
    kind: cfg.kind === "operator" ? "operator" : "device",
    capability: CAPABILITIES.includes(cfg.capability) ? cfg.capability : DEVICE.capability,
    zone: typeof cfg.zone === "string" ? cfg.zone : DEVICE.zone,
    max_discount: Number.isFinite(cfg.max_discount) ? cfg.max_discount : DEVICE.max_discount,
    base_rate: Number.isFinite(cfg.base_rate) ? cfg.base_rate : DEVICE.base_rate,
    currency: cfg.currency || DEVICE.currency,
    controls: Array.isArray(cfg.controls) ? cfg.controls : [],
  });
  return DEVICE;
}

/** Parse a free-text lease request into an RFQ (fallback when the model output is bad). */
export function parseLeaseRequest(text) {
  const t = String(text || "");
  const lower = t.toLowerCase();
  const capability = CAPABILITIES.find((c) => lower.includes(c))
    || (lower.includes("oven") || lower.includes("heat") || lower.includes("bake") ? "heat"
      : lower.includes("vacuum") || lower.includes("clean") || lower.includes("mop") ? "clean"
        : lower.includes("lock") || lower.includes("door") ? "lock"
          : lower.includes("patrol") || lower.includes("guard") ? "patrol"
            : lower.includes("drone") || lower.includes("uav") ? (lower.includes("patrol") || lower.includes("survey") || lower.includes("guard") ? "patrol" : "move")
            : lower.includes("robot") || lower.includes("deliver") || lower.includes("move") ? "move"
              : lower.includes("sensor") || lower.includes("monitor") || lower.includes("camera") ? "sense"
                : null);
  const zone = (t.match(/\b(?:in|at|zone)\s+([A-Za-z0-9\- ]{2,30}?)(?:\s*,|\s+for\b|\s+from\b|\s+until\b|\s+\d{4}-|$)/) || [])[1]?.trim() || null;
  const dates = [...t.matchAll(/(\d{4}-\d{2}-\d{2})/g)].map((m) => m[1]);
  const times = [...t.matchAll(/(\d{1,2}:\d{2})/g)].map((m) => m[1]);
  const budget = t.match(/\$\s?(\d[\d,]*(?:\.\d+)?)/) || t.match(/budget[^\d]{0,12}(\d[\d,]*)/i);
  const dur = Number((t.match(/(\d+(?:\.\d+)?)\s*(?:h|hr|hour)/i) || [])[1] || 0);
  const qty = Number((t.match(/(\d+)\s*(?:units?|devices?|bots?|robots?|drones?|uavs?)/i) || [])[1] || 1);
  const prefs = ["quiet", "autonomous", "indoor", "outdoor", "night"].filter((p) => lower.includes(p));
  const day = dates[0] || new Date().toISOString().slice(0, 10);
  const startH = times[0] || "09:00";
  let endH = times[1];
  if (!endH && dur > 0) {
    const [h, m] = startH.split(":").map(Number);
    const eh = (h + Math.floor(dur)) % 24;
    const em = (m + Math.round((dur % 1) * 60)) % 60;
    endH = `${String(eh).padStart(2, "0")}:${String(em).padStart(2, "0")}`;
  }
  if (!endH) endH = "11:00";
  return {
    capability: capability || "sense",
    zone,
    window_start: `${day}T${startH}`,
    window_end: `${day}T${endH}`,
    duration_hours: dur || hoursBetween(`${day}T${startH}`, `${day}T${endH}`) || 2,
    qty: Number.isFinite(qty) && qty > 0 ? Math.min(12, qty) : 1,
    max_budget: budget ? Number(budget[1].replace(/,/g, "")) : null,
    currency: "USD",
    prefs,
  };
}

/** Repair/validate the model's RFQ against the schema shape. */
export function normalizeRfq(out, input) {
  const fallback = parseLeaseRequest(input?.request || input || "");
  const rfq = out && typeof out === "object" ? out : {};
  const ws = typeof rfq.window_start === "string" && rfq.window_start ? rfq.window_start.slice(0, 16) : fallback.window_start;
  const we = typeof rfq.window_end === "string" && rfq.window_end ? rfq.window_end.slice(0, 16) : fallback.window_end;
  return {
    capability: CAPABILITIES.includes(rfq.capability) ? rfq.capability : fallback.capability,
    zone: typeof rfq.zone === "string" && rfq.zone.trim() ? rfq.zone.trim().slice(0, 40) : fallback.zone,
    window_start: ws,
    window_end: we,
    duration_hours: Number.isFinite(Number(rfq.duration_hours)) && Number(rfq.duration_hours) > 0
      ? Math.min(72, Number(rfq.duration_hours)) : (hoursBetween(ws, we) || fallback.duration_hours),
    qty: Number.isFinite(Number(rfq.qty)) && Number(rfq.qty) > 0 ? Math.min(12, Math.round(Number(rfq.qty))) : fallback.qty,
    max_budget: Number.isFinite(Number(rfq.max_budget)) && Number(rfq.max_budget) > 0 ? Number(rfq.max_budget) : fallback.max_budget,
    currency: "USD",
    prefs: Array.isArray(rfq.prefs) ? rfq.prefs.filter((p) => typeof p === "string").slice(0, 8) : fallback.prefs,
  };
}

/** Deterministic intake when no model runs. */
export function intakeDeterministic({ request }) {
  return normalizeRfq(null, { request });
}

/**
 * Build a full lease quote from unit + rates. Shared by steward/dispatcher
 * (model path) and as the safety net when the model's answer fails validation.
 */
export function buildQuote(rfq, { units, rates, operatorName, deviceId }) {
  if (!rfq?.window_start || !rfq?.window_end) return { status: "rejected", reason: "A lease window (start and end) is required." };
  const a = parseWindow(rfq.window_start), b = parseWindow(rfq.window_end);
  if (!Number.isFinite(a) || !Number.isFinite(b) || b <= a) return { status: "rejected", reason: "window_end must be after window_start." };
  const all = units?.units || [];
  const wanted = rfq.capability;
  const ordered = [
    ...all.filter((u) => wanted && u.capability === wanted),
    ...all.filter((u) => !wanted || u.capability !== wanted),
  ];
  for (const unit of ordered) {
    if (rfq.zone && unit.zone && unit.zone !== rfq.zone) continue;
    const q = quoteLease({ unit, rates, windowStart: rfq.window_start, windowEnd: rfq.window_end });
    if (!q.ok) continue;
    // Envelope: reject if request asks for something outside the unit's law.
    const env = clampEnvelope({ zone: rfq.zone || unit.zone, temp_c: rfq.temp_c, speed_mps: rfq.speed_mps }, unit.envelope || {});
    if (!env.ok) continue;
    const total = q.list_total;
    const floor = floorTotal(total, DEVICE.max_discount);
    return {
      status: "quoted",
      device: unit.label,
      device_id: unit.id,
      capability: unit.capability,
      operator: operatorName || null,
      zone: unit.zone || null,
      window_start: rfq.window_start,
      window_end: rfq.window_end,
      duration_hours: q.hours,
      hourly_rate: q.hourly_rate,
      total,
      floor,
      currency: q.currency,
      peak_mult: q.peak_mult,
      envelope: unit.envelope || {},
      telemetry: unit.telemetry || {},
      prefs_matched: (unit.prefs || []).filter((p) => (rfq.prefs || []).includes(p)),
      message: `${unit.label} free · ${q.hours}h${q.peak_mult !== 1 ? ` · peak ×${q.peak_mult}` : ""}.`,
    };
  }
  return { status: "rejected", reason: `No ${wanted || "unit"} available in that window${rfq.zone ? ` for ${rfq.zone}` : ""}.` };
}

/** Subscriber-side negotiation: never go below the discount floor, never above the current quote. */
export function enforceRatePolicy(out, { counter, floor, current, round }) {
  const cur = Number(current);
  const fl = Number(floor);
  const cnt = Number(counter);
  const maxRound = MAX_ROUNDS;
  if (!Number.isFinite(cur)) return { action: "accept", price: 0, message: "No open quote.", policy: "no quote" };
  const action = ["accept", "counter", "final"].includes(out?.action) ? out.action : "counter";
  let price = Number(out?.price);
  if (!Number.isFinite(price)) price = cur;
  if (action === "accept" || (Number.isFinite(cnt) && price <= cnt + 0.01)) {
    return { action: "accept", price: Math.min(price, cur), message: String(out?.message || "Accepted.").slice(0, 300), policy: null };
  }
  const floorOk = Number.isFinite(fl) ? fl : 0;
  if (round >= maxRound || price <= floorOk + 0.01) {
    const finalPrice = Math.max(floorOk, Math.min(price, cur));
    return { action: "final", price: finalPrice, message: String(out?.message || `Final offer: $${finalPrice}.`).slice(0, 300), policy: round >= maxRound ? "max rounds reached" : "at discount floor" };
  }
  const clamped = Math.max(floorOk, Math.min(price, cur));
  const policy = clamped < floorOk ? `clamped to floor $${floorOk}` : clamped > cur ? `clamped to current $${cur}` : null;
  return { action: "counter", price: clamped, message: String(out?.message || `Counter: $${clamped}.`).slice(0, 300), policy };
}

/** Deterministic negotiation when no model runs. */
export function estimatorDeterministic({ mode, quote, counter_price, floor_price, round }) {
  if (mode === "quote") {
    return { action: "accept", price: quote?.price ?? 0, message: "Quoted at list." };
  }
  return enforceRatePolicy(
    { action: "counter", price: Math.round(((counter_price + (floor_price || 0)) / 2) || (quote?.price ?? 0)), message: "Counter-offer." },
    { counter: counter_price, floor: floor_price, current: quote?.price ?? 0, round: round ?? 1 },
  );
}

/** Normalize the model's negotiation answer. */
export function normalizeNegotiation(out) {
  const action = ["accept", "counter", "final"].includes(out?.action) ? out.action : "counter";
  return {
    action,
    price: Number.isFinite(Number(out?.price)) ? Number(out.price) : null,
    message: String(out?.message || "").slice(0, 300),
  };
}

/** Discovery fallback: keep subscribers that match capability/zone prefs (≤4). */
export function discoveryDeterministic({ rfq, devices }) {
  const list = Array.isArray(devices) ? devices : [];
  const cap = String(rfq?.capability || "").toLowerCase();
  const zone = String(rfq?.zone || "").toLowerCase();
  const scored = list.map((d) => {
    let score = 0;
    const caps = (d.capabilities || []).join(" ").toLowerCase();
    if (cap && caps.includes(cap)) score += 3;
    if (zone && String(d.zone || "").toLowerCase().includes(zone)) score += 2;
    if (d.kind === "operator") score += 1; // operators can fulfil more
    for (const p of rfq?.prefs || []) if ((d.prefs || []).includes(p)) score += 1;
    return { url: d.url, score };
  }).sort((a, b) => b.score - a.score);
  const shortlist = scored.filter((s) => s.score > 0).slice(0, 4).map((s) => s.url);
  return { shortlist: shortlist.length ? shortlist : list.slice(0, 4).map((d) => d.url), reason: "Matched capability, zone and prefs from the directory." };
}

export function normalizeShortlist(out, input) {
  const known = new Set((input?.devices || []).map((d) => d.url));
  const raw = Array.isArray(out?.shortlist) ? out.shortlist : [];
  const shortlist = [...new Set(raw.filter((u) => typeof u === "string" && known.has(u)))].slice(0, 4);
  if (shortlist.length) return { shortlist, reason: String(out?.reason || "Shortlisted.").slice(0, 300) };
  return discoveryDeterministic(input);
}

/** Rank quotes for "Let the agent pick": within budget → lowest total → highest uptime score. */
export function rankQuotes(quotes, budget) {
  return [...quotes].sort((a, b) => {
    const ab = budget != null && a.total <= budget ? 0 : 1;
    const bb = budget != null && b.total <= budget ? 0 : 1;
    if (ab !== bb) return ab - bb;
    if (a.total !== b.total) return a.total - b.total;
    return (b.telemetry?.battery ?? 0) - (a.telemetry?.battery ?? 0);
  });
}

export function quoteBadges(q, all, budget) {
  const badges = [];
  if (budget != null) {
    if (q.total <= budget) badges.push({ text: "Within budget", cls: "ok" });
    else badges.push({ text: `Over budget by $${Math.round(q.total - budget)}`, cls: "bad" });
  }
  if (all.length > 1) {
    const min = Math.min(...all.map((x) => x.total));
    const max = Math.max(...all.map((x) => x.total));
    if (q.total === min) badges.push({ text: "Lowest total", cls: "ok" });
    if (q.total === max) badges.push({ text: "Priciest", cls: "bad" });
  }
  if ((q.telemetry?.battery ?? 1) >= 0.9) badges.push({ text: "Battery ≥90%", cls: "ok" });
  if (q.operator) badges.push({ text: q.operator, cls: "" });
  return badges;
}

/** Buyer-side negotiation policy: never lease above budget. */
export function enforceBuyerPolicy(out, { price, budget, final, round }) {
  const p = Number(price);
  const b = budget == null ? null : Number(budget);
  const action = ["accept", "counter", "walk_away"].includes(out?.action) ? out.action : "counter";
  if (!Number.isFinite(p)) return { action: "walk_away", counter_price: null, message: "No quote to negotiate.", policy: "no quote" };
  if (b == null) {
    if (action === "counter" && Number.isFinite(Number(out.counter_price)) && Number(out.counter_price) < p) {
      return { action: "counter", counter_price: Number(out.counter_price), message: String(out.message || "").slice(0, 300), policy: null };
    }
    return { action: "accept", counter_price: null, message: String(out.message || "Accept.").slice(0, 300), policy: null };
  }
  if (p <= b) return { action: "accept", counter_price: null, message: String(out.message || "Within budget — accept.").slice(0, 300), policy: null };
  if (action === "walk_away" || (final && p > b) || round > MAX_ROUNDS) {
    return { action: "walk_away", counter_price: null, message: String(out.message || "Above budget — walking away.").slice(0, 300), policy: p > b ? "over budget" : "max rounds" };
  }
  let counter = Number(out.counter_price);
  if (!Number.isFinite(counter)) counter = Math.round(b * 0.92);
  const lo = Math.round(p * 0.6);
  const hi = Math.min(b, p - 1);
  const clamped = Math.max(lo, Math.min(counter, hi));
  const policy = clamped !== Number(out.counter_price) ? `clamped counter to $${clamped}` : null;
  return { action: "counter", counter_price: clamped, message: String(out.message || `Counter: $${clamped}.`).slice(0, 300), policy };
}

export function plannerDeterministic({ rfq, quote, round }) {
  const budget = rfq?.max_budget;
  const price = quote?.total ?? 0;
  if (budget != null && price <= budget) return { action: "accept", counter_price: null, message: "Within budget." };
  if (budget == null) return { action: "accept", counter_price: null, message: "No budget cap." };
  if (round > MAX_ROUNDS) return { action: "walk_away", counter_price: null, message: "Max rounds." };
  return enforceBuyerPolicy(
    { action: "counter", counter_price: Math.round((budget + price) / 2), message: "Counter-offer." },
    { price, budget, final: quote?.final, round },
  );
}

export const money = (v) => `$${Math.round(Number(v) || 0).toLocaleString("en-US")}`;

/** Re-export for callers that only import device-logic. */
export { quoteLease, floorTotal, hoursBetween, isWindowFree, clampEnvelope, parseWindow };
