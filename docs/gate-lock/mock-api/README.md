# mock-api — the HTTP seam

This folder is what makes `gate-lock/` an **external plug-in sample**.

`subscriber.json` declares:

```json
"data_source": { "type": "http", "base_url": "./mock-api/" }
```

so `createDataSource()` in `shared/device-data.js` returns an `HttpDataSource`, and the
site fetches `units.json` (the roster) and `rates.json` (currency, fees, peak bands)
over HTTP at load time instead of bundling them under `./data/`.

Nothing in `app.js` changes when the backend does: swap `data_source` for
`{ "type": "static", "path": "./data/" }` or point `base_url` at any public JSON API
that answers with the same two files and the site keeps quoting. That is the whole point
of the sample — the contract (`CONTRACTS.md`) is identical to the first-party devices.

Files here are served with `Access-Control-Allow-Origin: *` by `dev-server.js`, so the
directory on `http://localhost:62270` can read them too.
