# NEXUS

A Swedish-language dashboard for controlling a PlayStation 5 and Govee lighting. NEXUS connects a 3D browser interface to a local ESP32 through a Cloudflare Worker. A separate API lets JARVIS read device status and request actions.

![NEXUS 3D floor overview with room labels, staircase and quick controls](docs/dashboard.png)

*Floor overview — select a room to move closer or use the quick controls from anywhere.*

<details>
<summary>Explore the ground floor</summary>

![Ground floor with the timber staircase leading up from the entrance](docs/ground-floor.png)

*Ground floor ? the staircase connects the entrance to the upstairs lounge.*

</details>

## Run the demo

Use Node.js 24 and npm. From the repository root, run

```sh
npm ci --prefix nexus-web
npm --prefix nexus-web run dev:mock
```

Open the local address printed by Vite. Enter any non-empty demo text at the login screen. Never enter a real password. Try Gaming Mode and the individual device controls. Mock mode disables the API proxy and keeps the simulated session in the browser tab. The production build excludes the simulator.

[Integration guide](docs/INTEGRATIONS.md) · [Third-party notices](THIRD_PARTY.md)

## Inside the gaming room

![Desk, console and lighting controls in the 3D gaming room](docs/room.png)

*Room controls — the PS5 and LED lighting are both off. Select either device to control it independently.*

![Gaming Mode active with the PS5 display on and blue LED light across the wall](docs/gaming.png)

*Gaming Mode — both devices report on, the monitor wakes up and the wall lights up in blue.*

<p align="center">
  <img width="310" src="docs/mobile.png" alt="Portrait view of the gaming room with PS5, LED and Gaming Mode controls">
  <br>
  <em>Mobile view — the same three controls stay within reach in portrait mode.</em>
</p>

## How a command reaches the room

```mermaid
flowchart LR
  UI[React + Three.js] -->|HTTPS and session cookie| API[Cloudflare Worker]
  J[JARVIS] -->|Widget API| API
  API --> Q[Durable Object]
  Q <-->|WebSocket| E[ESP32]
  E --> P[PS5]
  E --> G[Govee lights]
```

The Worker authenticates browser requests with a signed session cookie and checks the origin of writes. Password verification uses scrypt. JARVIS uses separate credentials for status and control. The ESP32 authenticates its WebSocket independently.

The queue persists commands and handles expiry, acknowledgements and reconnects. A successful HTTP response means the request was accepted. An acknowledgement identifies a command the device received. Telemetry supplies the evidence for a power-state change. Keeping these signals separate lets the dashboard show uncertainty when a device stops reporting.

## Engineering highlights

- **3D interface** · [React and TypeScript](nexus-web/src) with a Three.js scene, lighting, device controls and a responsive Swedish UI.
- **C# and .NET 10** · The [earlier Blazor WebAssembly client](Nexus.App) demonstrates asynchronous HTTP services, component state and rendering. The current site build serves the React client.
- **Cloudflare Workers** · [API routes](nexus-api/src/index.ts) and a [Durable Object](nexus-api/src/Ps5CommandQueue.ts) coordinate browser and device traffic.
- **IoT and networking** · The [ESP32 C++ excerpt](firmware/NexusPS5) illustrates local Remote Play communication. Gaming Mode coordinates console startup and lighting.
- **JARVIS** · The integration boundary includes GET `/api/widget/status`, POST `/api/widget/device` and POST `/api/widget/gaming-mode`. The external assistant runs separately.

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

The site build writes to `dist/site`. The Worker tests exercise local bindings. For optional local API work, copy [the variable template](nexus-api/.dev.vars.example) to `nexus-api/.dev.vars` and supply independent disposable development values. The demo needs no secrets.

### Inspecting network traffic with Wireshark

For a reproducible exercise, capture only loopback traffic while opening the mock demo. Filter with `tcp.port == 5173` if Vite uses its default port. Inspect the TCP handshake, HTTP asset requests and Vite's WebSocket upgrade. That socket carries development updates. The ESP32 connection belongs to the separate Worker architecture. Keep captures private, as they can contain headers and payloads.

## Scope of this snapshot

All screenshots were captured in the local simulator using a fictional floor plan. The Worker has a local project name. This repository excludes deployment state, private configuration, packet captures, pairing material, the JARVIS host and the complete device sketch. The firmware excerpt has a reserved example host and deliberately omits key material. It cannot be flashed as supplied. No hardware is required for the browser demo.
