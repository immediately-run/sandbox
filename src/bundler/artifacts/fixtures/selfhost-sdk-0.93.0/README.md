# SDK 0.93.0 zip-carried fixture (R3-1440)

`zip-entries.json` is the `.immediately.run/selfhost/` part of a cache zip as the CLI's own
emitter writes it (`emitSelfHost`, immediately-run-cli R3-1439), over three files copied
verbatim on 2026-12-05 from the published payload at
`https://immediately-run.github.io/immediately-run-sdk/v/0.93.0/`: `RoutingSpec.js`,
`version.js` and `chunk-VHAA22YE.js`. They were picked because their imports close over each
other, so the seeded modules' dependencies resolve in the harness.

`host-pin.json` is the host pin the tests install. For the three module files it equals the
SDK repo's trust root (`integrity/v0.93.0/integrity.json`); the generator checked that. The
`manifest.json` entry is the hash of a trimmed manifest that lists only these three files, so
it has no trust-root counterpart.

The toolchain stamp is transpiler 0.13.0 with the hash the runtime embeds
(`embeddedToolchainHash.ts`). Regenerate both files when either moves.
