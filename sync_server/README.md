# Product Ledger sync server

This is the independently deployable online sync service used by the Flutter
client. It accepts product changes from devices and returns changes made by
other devices.

## Run locally

Requires Node.js 22.5 or later.

```sh
node reference_server.mjs
```

It listens on `http://localhost:8080` by default. On an Android emulator use
`http://10.0.2.2:8080` as the client endpoint.

## Environment

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `8080` | Port to listen on |
| `HOST` | `0.0.0.0` | Interface to bind |
| `DB_PATH` | `./sync_server.db` | Persistent SQLite database path |
| `SYNC_TOKEN` | empty | Optional bearer token required by `/sync/*` |

For production deploy this folder on a Node host with a persistent volume,
set `DB_PATH` inside that volume, set a strong `SYNC_TOKEN`, and use HTTPS.
All devices must use the same public server URL and token.
