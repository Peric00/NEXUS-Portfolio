# Third-party notices

## Console interoperability

The [Remote Play control excerpt](firmware/NexusPS5/Ps5RemotePlay.h) implements the session, framing and login protocol with reference to [Playactor at the reviewed revision](https://github.com/dhleong/playactor/tree/93ee087445db368acaba9ad50099bce56ca9141d). Its [package metadata](https://github.com/dhleong/playactor/blob/93ee087445db368acaba9ad50099bce56ca9141d/package.json) names Daniel Leong and declares ISC. The [ISC notice](licenses/Playactor-ISC.txt) credits the upstream project using the standard ISC text. No standalone upstream license file was found in that revision. Pairing data and protocol key tables are excluded.

## Distributed source and assets

- [Worker runtime declarations](nexus-api/worker-configuration.d.ts) contain Cloudflare and Microsoft attribution. See [Apache License 2.0](licenses/Apache-2.0.txt).
- Inter and Space Grotesk are bundled with the respective [Inter](nexus-web/public/fonts/Inter-OFL.txt) and [Space Grotesk](nexus-web/public/fonts/SpaceGrotesk-OFL.txt) copyright and SIL Open Font License notices.
- [Runtime dependency notices](licenses/Runtime-MIT.txt) reproduce the installed MIT notices for the direct and transitive npm production packages identified in the lockfiles. The package source trees and built bundles are excluded.

## Scope

Build tools, .NET packages, the Arduino environment, ArduinoJson and mbed TLS are external dependencies. Their licenses apply separately. Product names identify compatible devices and services. This project is independent of their manufacturers. These notices do not grant rights to the original NEXUS code or to third-party services.
