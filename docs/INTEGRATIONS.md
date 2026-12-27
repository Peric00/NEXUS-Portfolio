# Following a command through NEXUS

Start with the [React controller](../nexus-web/src/state/controller.ts) and its [tests](../nexus-web/src/state/controller.test.ts). For the earlier C# design, compare the [Blazor service](../Nexus.App/Services/NexusApiService.cs) and [state checks](../tests/Nexus.StateChecks/Program.cs). Both clients keep HTTP concerns separate from decisions about what a reported state means.

## Trust boundaries

The browser uses the [same-origin API](../nexus-web/src/api/client.ts). The [Worker](../nexus-api/src/index.ts) checks the login password using scrypt, signs the session cookie and verifies the origin of browser writes. The ESP32 opens the authenticated WebSocket at `/api/esp32/connect`. The browser never needs a device credential or a LAN address.

The [Durable Object](../nexus-api/src/Ps5CommandQueue.ts) persists commands before delivery. A command has a unique ID and a 60-second lifetime. A reconnect can replay pending work. Consumers should tolerate repeated delivery. A successful submission, a matching acknowledgement and a fresh device report answer three different questions. A timeout can leave the outcome unknown.

## Console and lighting

| Intent | Browser request | Device boundary |
| --- | --- | --- |
| Wake | POST `/api/ps5/start` | `START_PS5` also turns on and configures the lighting |
| Rest | POST `/api/ps5/rest` | `REST_PS5` requires a recent running state and rest capability |
| Lights | POST `/api/govee/on` or `/api/govee/off` | The device receives `GOVEE_ON` or `GOVEE_OFF` |
| Request a measurement | POST `/api/govee/refresh` | `GOVEE_STATUS` requests a new observation |
| Read telemetry | GET `/api/ps5/status` or `/api/govee/status` | Reads stored reports |

The [ESP32 excerpt](../firmware/NexusPS5/Ps5RemotePlay.h) covers the control session for standby. It loads provisioned credentials, opens the local connection, exchanges control frames and returns a task result. The subsequent discovery report is what confirms rest. The full wake implementation, device provisioning data and Govee driver live outside this snapshot. The example header declares only the dependency interface.

## Gaming Mode

Activation uses the state of both devices. A console wake already includes lighting, so the controller avoids a duplicate light command. When only lighting needs attention it sends the light command alone. Deactivation requests console rest and lights off. The controller checks later telemetry before displaying a confirmed result. Partial success is possible. See the [rest tests](../nexus-api/test/ps5-rest.spec.ts) and [lighting tests](../nexus-api/test/govee-status.spec.ts).

## JARVIS and widget clients

A read-only bearer credential grants GET `/api/widget/status`. Writes use a distinct control credential. Both POST endpoints accept exactly an action and a UUID requestId.

| Endpoint | Actions |
| --- | --- |
| `/api/widget/device` | `ps5_on`, `ps5_off`, `govee_on`, `govee_off` |
| `/api/widget/gaming-mode` | `activate`, `deactivate` |

Here `ps5_off` means rest mode. Both routes share an operation ledger and overlap protection. If a response is lost, retry the same logical operation with the same request ID. Creating a different ID represents new intent. The [widget tests](../nexus-api/test/widget-gaming-mode.spec.ts) exercise this boundary without the external JARVIS host.

## Reproducing the demo

Follow the [mock-mode instructions](../README.md). Select Spelrum to inspect the controls, then change floors. Mock mode replaces the API client in the dev server. It exercises UI behavior independently of Worker authentication, device networking and physical state. Run the Worker suite separately for those server-side contracts.
