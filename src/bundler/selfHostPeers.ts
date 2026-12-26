import {
  PLATFORM_PACKAGES,
  rootRuntimeDependencies,
  type DepMap,
  type RootPackageShape,
} from '@immediately-run/transpiler';

import { parseGitDependency } from './gitDependency';

/**
 * The SDK's peers, for a vendored SDK whose manifest does not declare them.
 *
 * The `package.json` `vendorModuleFrom` writes under `/node_modules/@immediately-run/sdk/`
 * is the SELF-HOST manifest, not npm's: the SDK's self-host build
 * (`immediately-run-sdk/scripts/build-selfhost.mjs`) writes only `{ name, main, module,
 * types }`, so no published self-hosted version carries `peerDependencies` (checked
 * 0.16.0 to 0.57.0, 2026-11-04; 0.93.2, 2026-11-23; 0.96.0, 2026-11-25; 0.102.0, 2026-12-26). These are the peers every published SDK declares on npm
 * (`npm view @immediately-run/sdk@<v> peerDependencies` for 0.16.0, 0.46.0 and latest all
 * give react and react-dom at `^19.0.0`). This is their one home in the sandbox;
 * `selfHostPeers.test.ts` fails if the installed npm SDK's peers drift from it. The versions
 * are the platform's exact ones, which the host has hashes for (IR-150).
 */
export const IMPLICIT_SDK_PEERS: Readonly<Record<string, string>> = Object.freeze({
  react: PLATFORM_PACKAGES.react.version,
  'react-dom': PLATFORM_PACKAGES['react-dom'].version,
});

/**
 * The SDK's peers for an app that declares only one of react and react-dom. React refuses to
 * run beside another version of react-dom, so the other one follows the app's range: held at
 * the platform's version, it would break the app when React's next release came out.
 */
export function alignReactPeers(peers: DepMap, rootDependencies: DepMap): DepMap {
  const { react, 'react-dom': reactDom } = rootDependencies;
  const isRegistry = (value: string): boolean => !parseGitDependency(value) && !/[:/\\]/.test(value);
  return {
    ...peers,
    ...(react && reactDom === undefined && peers['react-dom'] !== undefined && isRegistry(react)
      ? { 'react-dom': react }
      : {}),
    ...(reactDom && react === undefined && peers.react !== undefined && isRegistry(reactDom)
      ? { react: reactDom }
      : {}),
  };
}

/**
 * The non-optional peers the vendored SDK brings into an app.
 *
 * The bundler vendors the SDK into every app whether or not the app declares it, so
 * the app's manifest is not the place its peers are answered: an app that never chose
 * the SDK has no reason to declare react. The platform made the SDK implicit, so it
 * makes the SDK's peers implicit beside it.
 *
 * When the vendored manifest has a `peerDependencies` field (a future self-host build
 * that emits it), its non-optional peers win: only the peer fields are passed to
 * `rootRuntimeDependencies`, so this is that function's peer rule (optional peers in
 * `peerDependenciesMeta` skipped) without the module's own `dependencies`, which the CDN
 * closure already resolves. When it has none, which is every self-host manifest
 * published so far, the answer is `IMPLICIT_SDK_PEERS`.
 */
export function sdkPeerDependencies(pkg: RootPackageShape | undefined | null): Record<string, string> {
  if (pkg?.peerDependencies === undefined) return { ...IMPLICIT_SDK_PEERS };
  return rootRuntimeDependencies({
    peerDependencies: pkg.peerDependencies,
    peerDependenciesMeta: pkg.peerDependenciesMeta,
  });
}
