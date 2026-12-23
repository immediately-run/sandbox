import { PLATFORM_PACKAGES } from '@immediately-run/transpiler';

import { alignReactPeers, IMPLICIT_SDK_PEERS, sdkPeerDependencies } from './selfHostPeers';
import { INSTALLED_SDK_PACKAGE_JSON, SELF_HOSTED_SDK_PACKAGE_JSON } from './testHarness/bundlerHarness';

describe('sdkPeerDependencies', () => {
  const selfHosted = JSON.parse(SELF_HOSTED_SDK_PACKAGE_JSON) as Record<string, unknown>;
  const npmPkg = JSON.parse(INSTALLED_SDK_PACKAGE_JSON) as {
    dependencies?: Record<string, string>;
    peerDependencies: Record<string, string>;
  };

  it('returns IMPLICIT_SDK_PEERS for the real self-hosted manifest, which has no peerDependencies', () => {
    expect(selfHosted.peerDependencies).toBeUndefined();
    expect(sdkPeerDependencies(selfHosted)).toEqual({
      react: PLATFORM_PACKAGES.react.version,
      'react-dom': PLATFORM_PACKAGES['react-dom'].version,
    });
  });

  it('returns a copy, so a caller cannot mutate the constant', () => {
    const peers = sdkPeerDependencies(selfHosted);
    peers.react = 'mutated';
    expect(IMPLICIT_SDK_PEERS.react).toBe(PLATFORM_PACKAGES.react.version);
  });

  it('prefers a manifest that declares peerDependencies over the constant', () => {
    const peers = sdkPeerDependencies({ ...selfHosted, peerDependencies: { react: '^20.0.0' } });
    expect(peers).toEqual({ react: '^20.0.0' });
  });

  it("does not return the SDK's own dependencies", () => {
    const peers = sdkPeerDependencies({ ...npmPkg, dependencies: { 'not-a-peer': '^1.0.0' } });
    expect(peers['not-a-peer']).toBeUndefined();
  });

  it('drops a peer marked optional in peerDependenciesMeta', () => {
    const peers = sdkPeerDependencies({
      ...npmPkg,
      peerDependenciesMeta: { 'react-dom': { optional: true } },
    });
    expect(peers['react-dom']).toBeUndefined();
    expect(peers.react).toBe(npmPkg.peerDependencies.react);
  });

  it("(d) IMPLICIT_SDK_PEERS names the installed npm SDK's non-optional peers, at versions they allow", () => {
    // Drift guard: an SDK release that changes its peers fails here until the constant follows.
    const npmPeers = sdkPeerDependencies(JSON.parse(INSTALLED_SDK_PACKAGE_JSON) as Record<string, unknown>);
    expect(Object.keys(IMPLICIT_SDK_PEERS).sort()).toEqual(Object.keys(npmPeers).sort());
    for (const [name, range] of Object.entries(npmPeers)) {
      expect(range).toBe('^19.0.0');
      expect(IMPLICIT_SDK_PEERS[name]).toMatch(/^19\.\d+\.\d+$/);
    }
  });
});

describe('alignReactPeers', () => {
  const peers = { ...IMPLICIT_SDK_PEERS };

  it('keeps both versions for an app that declares neither', () => {
    expect(alignReactPeers(peers, { jose: '^6.0.0' })).toEqual(peers);
  });

  it('gives the other one the range the app declared', () => {
    expect(alignReactPeers(peers, { react: '^19.2.0' })['react-dom']).toBe('^19.2.0');
    expect(alignReactPeers(peers, { 'react-dom': '^19.2.0' }).react).toBe('^19.2.0');
  });

  it('does not copy a non-registry reference to the sibling peer', () => {
    expect(alignReactPeers(peers, { react: 'github:org/react#main' })).toEqual(peers);
    expect(alignReactPeers(peers, { 'react-dom': 'org/react-dom#main' })).toEqual(peers);
    expect(alignReactPeers(peers, { react: 'file:../react' })).toEqual(peers);
  });

  it('adds no peer the SDK does not have', () => {
    expect(alignReactPeers({ react: '^20.0.0' }, { react: '^18.0.0' })).toEqual({ react: '^20.0.0' });
  });
});
