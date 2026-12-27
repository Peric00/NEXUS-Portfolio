## Overview

**NEXUS** is a 3D dashboard for controlling a PlayStation 5 and Govee LED lights. Select a room, switch the lights on or put the console in rest mode. Gaming Mode brings both devices together in one action.

The interface is in Swedish. You can [try the local demo](#getting-started) without a console, lights or cloud account.

## Screenshots

These screenshots show a fictional home and simulated devices.

![3D view of the upper floor with room labels and quick controls](docs/dashboard.png)

*Floor overview. Select a room or use the quick controls in the top right.*

<details>
<summary>View the ground floor</summary>

![Ground floor with a staircase leading up from the entrance](docs/ground-floor.png)

*The staircase connects the entrance to the upstairs lounge.*

</details>

![Gaming room with separate PS5 and LED controls above the desk](docs/room.png)

*Gaming room. The console and lights are off. Each control shows what a tap will do.*

![Gaming Mode with the PS5 and LED lights on, a lit monitor and blue light on the wall](docs/gaming.png)

*Gaming Mode. Both devices report that they are on. The monitor lights up and the wall glows blue.*

<p align="center">
  <img width="310" src="docs/mobile.png" alt="The gaming room open on a phone with PS5, LED and Gaming Mode controls">
  <br>
  <em>Mobile view. All three controls stay visible in portrait mode.</em>
</p>

## Features

- Explore two floors and open a room to control its devices.
- Wake the PS5, put it in rest mode or switch the lights on and off.
- Activate Gaming Mode to prepare the room for play. Turn it off to request rest mode and switch off the lights.
- See when a device is offline or its last update is too old to trust.
- Let JARVIS check device status and request actions through the API.

## System Architecture

In the connected system, the web dashboard and JARVIS send requests to a Cloudflare Worker. The Worker checks access and passes requests to a Durable Object that stores commands and the latest device reports.

```mermaid
flowchart TD
    Web["Web dashboard"] <-->|HTTPS| Worker
    Jarvis["JARVIS"] <-->|Widget API over HTTPS| Worker

    subgraph Cloudflare
        Worker["Worker API"] <-->|Commands and status| Queue["Durable Object"]
    end

    Queue -->|WebSocket commands| Board["ESP32"]
    Board -->|Acknowledgements and status| Queue
    Board <-->|Wake, rest and status| Console["PlayStation 5"]
    Board <-->|Lighting control and status| Lights["Govee LED lights"]
```

The ESP32 opens the WebSocket connection and communicates with the devices on the local network. The dashboard waits for a device report before showing that a change took effect.

The [integration guide](docs/INTEGRATIONS.md) explains how NEXUS handles authentication, retries and device status.

## Tech Stack

| Component | Technology |
| --- | --- |
| 3D dashboard | React, TypeScript, Three.js and Vite |
| API and command queue | Cloudflare Workers and Durable Objects |
| Device communication | ESP32, C++ and WebSockets |
| Earlier web client | C# and .NET 10 Blazor WebAssembly |

See the [code map and testing guide](docs/DEVELOPMENT.md) for implementation details, automated tests and a Wireshark exercise.

## Getting Started

Install Node.js 24 and npm. From the repository root, run

```sh
npm ci --prefix nexus-web
npm --prefix nexus-web run dev:mock
```

Open the local address printed by Vite. At the demo login, enter any non-empty text such as `demo`. Use a made-up value.

Select **Spelrum** (gaming room), then **Gaming Mode**. After a few seconds, both controls should show **På** (on) and the wall should glow blue. The demo runs entirely with simulated devices.

[Third-party notices](THIRD_PARTY.md)
