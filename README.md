# Open Agentic Device Directory

A lessee's agent queries a **pluggable directory** of independent agentic device sites and service-provider operators, compares lease quotes with safety envelopes, negotiates the rate, and leases a device — all in the visitor's browser. Zero backend, zero dependencies.

Built for the [Cognizant Open Agentic Web Challenge](https://github.com/cognizant-ai-labs/agentic-web).

| Site | Role | Local | Live |
| --- | --- | --- | --- |
| **OpenAgentic Device Directory** (`device-hub/`) | Lessee agent: lease RFQ, subscriber discovery, quote comparison with envelopes, negotiation, approved lease | http://localhost:62270 | *(after deploy)* |
| **Lab Oven A** (`lab-oven/`) | Single device: heat · Lab 2 · 250 °C envelope · static data | http://localhost:62271 | *(after deploy)* |
| **FloorBot 3** (`floorbot/`) | Single device: clean · Atrium · 1.2 m/s envelope · static data | http://localhost:62272 | *(after deploy)* |
| **Northwing Ops** (`northwing-ops/`) | **Service-provider operator**: controls 4 units (lock, sense, clean, lift) across zones | http://localhost:62273 | *(after deploy)* |
| **Main Gate Lock** (`gate-lock/`) | **External plug-in sample**: same contract, inventory fetched over HTTP from a swappable data source | http://localhost:62274 | *(after deploy)* |

## Run locally

```bash
npm start    # 5 sites with CORS on, no install needed (Node 18+)
npm run verify
```

Open http://localhost:62270, type a need (capability, zone, window, budget) and press **Run lease search**:

1. The hub's `intake_agent` writes a lease RFQ; `discovery_agent` shortlists subscribers that publish `device.lease`.
2. Subscribers quote side by side — hourly rate, total, **safety envelope**, live telemetry.
3. **Choose this lease** or **Let the agent pick** (within budget → lowest total → highest battery).
4. The hub negotiates only with the chosen subscriber (never above your budget; never below its floor).
5. Approve on the hub, then the subscriber's irreversible `confirm_lease` asks again on its own page.

Comparison quotes write nothing: only the subscriber you choose puts the lease on its board.

## What makes a device site

Every subscriber publishes an **agent-manifest** with `device.lease` plus capability tags from a closed vocab:

`heat · move · clean · patrol · lock · sense · charge · dispense · lift`

Each unit carries a **safety envelope** (max temp, max speed, geofence, interlock) enforced in pure code — the model cannot talk past it. Operators (service providers) control a roster of units and quote from it.

## Pluggable data source

Each `subscriber.json` declares where the roster lives:

```json
"data_source": { "type": "static", "path": "./data/" }
"data_source": { "type": "http",  "base_url": "./mock-api/" }
```

`shared/device-data.js` implements both as the same interface (`getUnits` / `getRates`). Swapping to a published sheet, vendor API or CMS is a config edit. **Gate Lock** demonstrates the `http` seam.

## Adding a subscriber

1. Publish `agent-manifest.json` + network + a page that registers the site tools (see `CONTRACTS.md`).
2. The hub's **Directory** panel → paste the URL → it validates the manifest, checks `device.lease`, previews the subscriber.
3. Or add the URL to `device-hub/devices.json` and rebuild.

## Architecture

- **Agents are data.** Each site's network JSON holds instructions and output schemas; the runtime loads them from `agent-manifest.json`.
- **Envelope is law.** Quote and confirm clamp into the unit envelope in `device-data.js` / `device-logic.js` — never trust the model for safety.
- **Approval is mandatory.** `hold_lease` and `confirm_lease` pause for human approval; `confirm_lease` is irreversible.
- **postMessage RPC** between hub and subscribers with origin allowlists.

See `CONTRACTS.md` for the frozen interfaces (RFQ, lease quote, tools, boards).

## Build for GitHub Pages

```bash
npm run build:pages   # -> docs/ with localhost URLs rewritten
npm run verify:pages  # after enabling Pages on main → /docs
```
