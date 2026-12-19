# Open Agentic Devices — internal contracts

Frozen interfaces so the hub and device sites can be built in parallel. Do not change these
without updating every site.

## Capability

- Every subscriber (device site or operator) MUST publish `capabilities: ["device.lease", …]`.
- Hub's `peers.required_capability` is `"device.lease"`.
- Capability tags are a closed vocab used for shortlisting:
  `heat · move · clean · patrol · lock · sense · charge · dispense · lift`

## Ports (dev)

| Site | Port | Folder | Kind |
|---|---|---|---|
| Device Hub | 62270 | `device-hub/` | directory + planner |
| Lab Oven | 62271 | `lab-oven/` | single device (static) |
| FloorBot | 62272 | `floorbot/` | single device (static) |
| Northwing Ops | 62273 | `northwing-ops/` | **service-provider operator** (multi-unit) |
| Gate Lock (sample) | 62274 | `gate-lock/` | external plug-in (http data source) |

## Lease RFQ (hub intake_agent output / what subscribers receive)

```json
{
  "capability": "heat|move|clean|patrol|lock|sense|charge|dispense|lift",
  "zone": "string|null",
  "window_start": "YYYY-MM-DDTHH:MM",
  "window_end": "YYYY-MM-DDTHH:MM",
  "duration_hours": 2,
  "qty": 1,
  "max_budget": 50,
  "currency": "USD",
  "prefs": ["quiet", "autonomous", "indoor"]
}
```

## Lease quote (subscriber `quote_lease` / hub receives via RPC)

```json
{
  "status": "quoted|rejected",
  "quote_id": "LQ…",
  "device": "Lab Oven A",
  "device_id": "oven-a",
  "capability": "heat",
  "operator": "Northwing Ops|null",
  "zone": "Lab 2",
  "window_start": "YYYY-MM-DDTHH:MM",
  "window_end": "YYYY-MM-DDTHH:MM",
  "duration_hours": 2,
  "hourly_rate": 12,
  "total": 24,
  "floor": 20,
  "currency": "USD",
  "envelope": {
    "max_temp_c": 250,
    "geofence": "lab-2",
    "interlock": "door_closed"
  },
  "telemetry": { "status": "idle", "battery": 0.92, "last_seen": "…" },
  "message": "…"
}
```

- `total` is the negotiation price (hourly × hours + fees). `floor` = operator's max discount floor.
- Comparison quotes: hub calls with `log: false` — subscriber MUST NOT write to its board.
- Confirmed leases: board → `Leased`.

## Lease state machine

`available → quoted → held → leased → released → available`
plus side states `maintenance` and `offline` (never quoteable).

## Network names (partner URLs = site base + network name)

| Site | Network name | front_man |
|---|---|---|
| device-hub | `lease_directory` | `intake_agent` |
| lab-oven | `oven_lease` | `steward` |
| floorbot | `floorbot_lease` | `steward` |
| northwing-ops | `northwing_fleet` | `dispatcher` |
| gate-lock | `gate_lease` | `steward` |

Hub agent `tools` partner entries (localhost form, rewritten at build):
- `http://localhost:62271/oven_lease`
- `http://localhost:62272/floorbot_lease`
- `http://localhost:62273/northwing_fleet`
- `http://localhost:62274/gate_lease`

## Hub agents (`device_hub.network.json`)

1. **intake_agent** (front) → Lease RFQ schema above. tools: `["discovery_agent"]`
2. **discovery_agent** → `{ shortlist: string[] (≤4, from given list), reason }`. tools: `["discover_devices", "planner_agent"]`
3. **planner_agent** → `{ choice: "quote_id"|"auto", reason }`. tools: `["request_lease_quote", "send_counter_offer", "confirm_lease", <partner URLs>]`

## Subscriber agents (`*.network.json`)

1. **steward** / **dispatcher** (front) → builds lease quote from RFQ via DataSource.
   - output: same shape as Lease quote. Operators add `unit` selection across their roster.
2. **rate_manager** → `{ action: "accept|counter|final", price, message }`. tools: `["reservations"]`
3. **reservations** (`rule_based: true`) → hold/confirm/release on board. tools: `[site tools…]`

## Site tools

### Device / operator sites (`tools` registry in app.js)

| name | effect | requires_approval | rpc | notes |
|---|---|---|---|---|
| `get_device_state` | read | false | true | profile + units + envelope + telemetry (grounded P3) |
| `search_availability` | read | false | true | `{window_start, window_end, capability?}` |
| `quote_lease` | read | false | true | `{rfq, log?}` → Lease quote; `log:false` = comparison, no board write |
| `negotiate_lease` | read | false | true | `{quote_id, counter_price, message?}` |
| `hold_lease` | write | **true** | true | board → Lease Held |
| `confirm_lease` | **irreversible** | **true** | true | board → Leased; `precheck` total match ±0.5 |
| `release_lease` | write | **true** | true | board → Available |

Operator-only extra:

| name | effect | requires_approval | rpc | notes |
|---|---|---|---|---|
| `list_units` | read | false | true | roster with per-unit state (dispatcher) |

Manifest `tools[]` entries must list `effect` + `requires_approval` matching the above.
`validateManifest` accepts effects `read|preview|write|irreversible`; write AND irreversible require `requires_approval: true`.

### Hub tools

| name | effect | rpc | notes |
|---|---|---|---|
| `discover_devices` | read | false | fetch manifests (consent first) |
| `request_lease_quote` | read | false | RPC `quote_lease` with `log:false` |
| `send_counter_offer` | read | false | RPC `negotiate_lease` |
| `confirm_lease` | write | false | RPC subscriber `confirm_lease` (subscriber owns irreversible approval) |
| `list_leases` | read | false | local leases |

## subscriber.json profile (device site)

```json
{
  "id": "lab-oven", "id_prefix": "OV",
  "name": "Lab Oven A", "kind": "device",
  "capability": "heat",
  "zone": "Lab 2",
  "base_rate": 12,
  "currency": "USD",
  "max_discount": 0.10,
  "envelope": { "max_temp_c": 250, "geofence": "lab-2", "interlock": "door_closed" },
  "telemetry_default": { "status": "idle", "battery": 0.98 },
  "data_source": { "type": "static", "path": "./data/" },
  "settings_key": "ov.oaw.settings.v1",
  "board_key": "devices.ov.board.v1",
  "theme": { "primary": "#a3e635", "accent": "#d9f99d", "bg": "#0a0e12" }
}
```

Operator profile adds:

```json
{
  "id": "northwing-ops", "id_prefix": "NW",
  "name": "Northwing Ops", "kind": "operator",
  "controls": ["nw-lock-1", "nw-sensor-4", "nw-vac-2"],
  "max_discount": 0.12,
  ...
}
```

Sample site uses `"data_source": { "type": "http", "base_url": "./mock-api/" }`.

## Data files (static or under http base_url)

**`units.json`** — the roster (1 unit for devices, N for operators)
```json
{
  "units": [
    {
      "id": "oven-a", "label": "Lab Oven A", "capability": "heat",
      "zone": "Lab 2", "base_rate": 12,
      "envelope": { "max_temp_c": 250, "geofence": "lab-2", "interlock": "door_closed" },
      "telemetry": { "status": "idle", "battery": 0.98, "last_seen": "2027-06-12T09:00:00Z" },
      "blocked_windows": ["2027-06-12T13:00/2027-06-12T15:00"],
      "prefs": ["quiet", "indoor"]
    }
  ]
}
```

**`rates.json`**
```json
{
  "currency": "USD",
  "taxes_pct": 0.08,
  "peaks": [ { "from": "08:00", "to": "18:00", "mult": 1.25 } ]
}
```

## Board columns (subscribers)

`["Incoming RFQ", "Lease Held", "Leased"]`

## Hub board / steps

STEPS = `["Intake", "Discovery", "Quotes", "Choose", "Negotiate", "Approve", "Confirmed"]`

## Envelope enforcement (pure code — model cannot bypass)

- `quote_lease` clamps requested params into the unit envelope; out-of-envelope requests are rejected with a reason.
- `confirm_lease` re-checks envelope + total before writing `Leased`.
- `act`-style future tools MUST sit behind the same clamp. Envelope is law.

## Manifest required fields (per site)

Same shape as hotels, with:
- `capabilities` includes `device.lease` plus capability tags
- `peers.required_capability: "device.lease"` on the hub
- `rpc.trusted_origins` set to hub origin at build time

## Page / conformance (from diorama Stage 1)

- `data-agent-check="input"` on message field, `"send"` on send button, `"key"` / `"key-save"` on Otari key + Save.
- Settings MUST be a `<details>` panel (shared/oaw-ui.js `detailsPanel` already does this) — never native `<dialog>`.
- Approval/consent stay native `<dialog>` (checker answers those).
- `confirm_lease` is `irreversible` → approval dialog must show destination + args.
- Model reply text is emitted as a stream `note` (shared oaw-core runAgent already does this).
- Tools are offered as OpenAI functions from the `tools` registry (shared oaw-core already does this).

## Shared modules

- `oaw-core.js` — AgentRuntime, RPC, providers, tool loop (effects include irreversible approval)
- `oaw-ui.js` / `oaw-ui.css` — stream, approval, consent, details settings, inspector
- `device-data.js` — createDataSource, quoteLease, isWindowFree, floorTotal, hoursBetween
- `device-logic.js` — configureDevice, parseLeaseRequest, normalizeRfq, buildQuote, enforceRatePolicy, rankQuotes, discovery helpers
- `device-ui.css` — fresh dark + electric-lime design tokens and device components

Import from hub/device as `./shared/<module>.js` (build copies shared/ into each site).
