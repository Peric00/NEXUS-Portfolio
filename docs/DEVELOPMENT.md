# Development and testing

Start with the [local demo](../README.md#getting-started). For a walkthrough of authentication, device commands and status updates, see the [integration guide](INTEGRATIONS.md).

## Code map

| Area | Where to start | What to look for |
| --- | --- | --- |
| React and Three.js | [Scene](../nexus-web/src/scene/house.ts) | Room selection, camera transitions and lighting |
| TypeScript | [Controller](../nexus-web/src/state/controller.ts) | How the UI handles stale telemetry and commands in progress |
| Cloudflare Workers | [HTTP API](../nexus-api/src/index.ts) | Session cookies, scrypt password verification and JARVIS access |
| Durable Objects | [Command queue](../nexus-api/src/Ps5CommandQueue.ts) | WebSocket delivery, expiry, acknowledgements and reconnects |
| ESP32 and C++ | [Remote Play excerpt](../firmware/NexusPS5/Ps5RemotePlay.h) | How the controller requests PS5 rest mode |
| C# and .NET 10 | [Blazor service](../Nexus.App/Services/NexusApiService.cs) | How the earlier WebAssembly client calls the API |

## Local verification

Install the API dependencies and build the assets before running the Worker tests. Use the .NET 10 SDK for the last two commands.

```sh
npm ci --prefix nexus-api
npm --prefix nexus-web test
npm --prefix nexus-web run build:site
cd nexus-api
npx tsc --noEmit
npm test -- --run --testTimeout=30000 --hookTimeout=30000 --maxWorkers=2
cd ..
dotnet build Nexus.App
dotnet run --project tests/Nexus.StateChecks
```

The site build writes to `dist/site`. The Worker tests exercise local bindings. For optional local API work, copy [the variable template](../nexus-api/.dev.vars.example) to `nexus-api/.dev.vars` and supply independent disposable development values. The demo needs no secrets.

## Inspecting network traffic with Wireshark

For a reproducible exercise, capture only loopback traffic while opening the mock demo. Filter with `tcp.port == 5173` if Vite uses its default port. Inspect the TCP handshake, HTTP asset requests and Vite's WebSocket upgrade. That socket carries development updates. The ESP32 connection belongs to the separate Worker architecture. Keep captures private, as they can contain headers and payloads.

## What the public demo includes

The demo runs in the browser with simulated devices. The Worker has a separate project name. This repository excludes deployment state, private configuration, packet captures, pairing material, the JARVIS host and the complete device sketch. The ESP32 excerpt uses an example host and omits key material. It cannot be flashed as supplied.

See [third-party notices](../THIRD_PARTY.md) for attribution and licenses.
