/**
 * device-data.js: pluggable roster/rates backend for agentic device sites.
 *
 * A device site is static (GitHub Pages), but the units it quotes from may live
 * wherever the operator already keeps them — bundled JSON, a published sheet
 * exported as JSON, a vendor API, a small CMS. DataSource is the seam:
 *
 *   { type: "static", path: "./data/" }           → fetch relative JSON (default)
 *   { type: "http",  base_url: "https://…" }      → fetch an absolute or relative API root
 *
 * Both implement the same interface, so swapping the backend is a config edit,
 * not a code change. Availability is deterministic from a seed of (unit, window)
 * so demos are reproducible without a real calendar service.
 */

/** Fetch JSON with a clear error. */
async function fetchJSON(url) {
  let res;
  try { res = await fetch(url, { credentials: "omit", cache: "no-store" }); }
  catch (e) { throw new Error(`Could not reach ${url}: ${e.message || "network error"}`); }
  if (!res.ok) throw new Error(`${url} → HTTP ${res.status}`);
  return res.json();
}

/** Resolve a path against the site page (works for ./data/ and absolute APIs). */
function resolveRoot(base) {
  try { return new URL(base, location.href).href.replace(/\/?$/, "/"); }
  catch { return base.replace(/\/?$/, "/"); }
}

export class StaticDataSource {
  constructor(cfg = {}) { this.type = "static"; this.root = resolveRoot(cfg.path || "./data/"); }
  getUnits() { return fetchJSON(`${this.root}units.json`); }
  getRates() { return fetchJSON(`${this.root}rates.json`); }
}

export class HttpDataSource {
  constructor(cfg = {}) { this.type = "http"; this.root = resolveRoot(cfg.base_url || "./"); }
  getUnits() { return fetchJSON(`${this.root}units.json`); }
  getRates() { return fetchJSON(`${this.root}rates.json`); }
}

/** Build the data source described by a subscriber.json `data_source` block. */
export function createDataSource(cfg = {}) {
  return cfg.type === "http" ? new HttpDataSource(cfg) : new StaticDataSource(cfg);
}

/** Stable 32-bit hash (FNV-1a) for deterministic availability seeds. */
export function hashSeed(text) {
  let h = 2166136261;
  const s = String(text);
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}

/** Parse "YYYY-MM-DDTHH:MM" (or with seconds / Z) → epoch ms; NaN if bad. */
export function parseWindow(t) {
  if (typeof t !== "string" || !t) return NaN;
  const s = t.length <= 16 ? `${t}:00` : t;
  return Date.parse(s);
}

/** Duration in hours between two window strings (ceil to 0.25h). */
export function hoursBetween(start, end) {
  const a = parseWindow(start), b = parseWindow(end);
  if (!Number.isFinite(a) || !Number.isFinite(b) || b <= a) return 0;
  return Math.max(0.25, Math.ceil(((b - a) / 3600000) * 4) / 4);
}

/** Overlap test between [aStart,aEnd) and [bStart,bEnd) in epoch ms. */
function overlaps(aStart, aEnd, bStart, bEnd) {
  return aStart < bEnd && bStart < aEnd;
}

/**
 * Deterministic availability. A unit may declare `blocked_windows`
 * ["YYYY-MM-DDTHH:MM/YYYY-MM-DDTHH:MM", …] for hard busy slots; otherwise the
 * window is available so demos never randomly reject a quote.
 * Soft deterministic busy: ~6% of unit×hour cells.
 */
export function isWindowFree(unit, windowStart, windowEnd, blocked = []) {
  const a = parseWindow(windowStart), b = parseWindow(windowEnd);
  if (!Number.isFinite(a) || !Number.isFinite(b) || b <= a) return false;
  for (const w of Array.isArray(blocked) ? blocked : []) {
    const [bs, be] = String(w).split("/");
    const x = parseWindow(bs), y = parseWindow(be);
    if (Number.isFinite(x) && Number.isFinite(y) && overlaps(a, b, x, y)) return false;
  }
  // Soft deterministic busy: walk hour cells, ~6% hashed busy.
  for (let t = a; t < b; t += 3600000) {
    const hourKey = `${unit.id}|${new Date(t).toISOString().slice(0, 13)}`;
    if (hashSeed(hourKey) % 100 < 6) return false;
  }
  return true;
}

/** Peak multiplier from rates.json peak bands (HH:MM ranges, may wrap midnight). */
export function peakMult(rates, windowStart) {
  const hhmm = String(windowStart).slice(11, 16);
  if (!hhmm) return 1;
  for (const band of rates?.peaks || []) {
    const from = band.from, to = band.to;
    const inBand = from <= to ? (hhmm >= from && hhmm < to) : (hhmm >= from || hhmm < to);
    if (inBand) return band.mult ?? 1;
  }
  return 1;
}

/**
 * Price a lease. Pure and deterministic given (unit, rates, window).
 * Returns { ok, hourly_rate, total, list_total, fees, hours, reason? }.
 */
export function quoteLease({ unit, rates, windowStart, windowEnd }) {
  const hours = hoursBetween(windowStart, windowEnd);
  if (hours <= 0) return { ok: false, reason: "window_end must be after window_start." };
  if (!isWindowFree(unit, windowStart, windowEnd, unit.blocked_windows)) {
    return { ok: false, reason: `${unit.label} is not available for that window.` };
  }
  const mult = peakMult(rates, windowStart);
  const hourly = Math.round((unit.base_rate ?? 10) * mult);
  const subtotal = hourly * hours;
  const fees = Math.round(subtotal * (rates.taxes_pct ?? 0.08));
  return {
    ok: true,
    hours,
    hourly_rate: hourly,
    list_total: subtotal + fees,
    fees,
    currency: rates.currency || "USD",
    peak_mult: mult,
  };
}

/** Never quote below the operator's discount floor. */
export function floorTotal(listTotal, maxDiscount) {
  return Math.ceil(listTotal * (1 - (maxDiscount ?? 0.1)));
}

/**
 * Envelope clamp: pure-code safety law. Returns
 * { ok, clamped?, reason? }. The model cannot talk past this.
 */
export function clampEnvelope(request, envelope = {}) {
  const out = { ...request };
  const notes = [];
  if (envelope.max_temp_c != null && Number(request.temp_c) > envelope.max_temp_c) {
    out.temp_c = envelope.max_temp_c;
    notes.push(`temp_c clamped to envelope max ${envelope.max_temp_c}°C`);
  }
  if (envelope.max_speed_mps != null && Number(request.speed_mps) > envelope.max_speed_mps) {
    out.speed_mps = envelope.max_speed_mps;
    notes.push(`speed_mps clamped to envelope max ${envelope.max_speed_mps}`);
  }
  if (envelope.geofence && request.zone && request.zone !== envelope.geofence && request.zone !== "*") {
    return { ok: false, reason: `zone "${request.zone}" outside geofence "${envelope.geofence}"` };
  }
  if (envelope.interlock === "door_closed" && request.override_interlock === true) {
    return { ok: false, reason: "interlock door_closed cannot be overridden" };
  }
  return { ok: true, clamped: out, notes };
}
