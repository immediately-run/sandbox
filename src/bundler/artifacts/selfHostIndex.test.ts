import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { parseSelfHostIndex, selfHostEntry, withinSelfHost } from './selfHostIndex';

// PRETRANSPILED_ARTIFACTS_SPEC §4.5 (R3-1440). The input is the CLI's own emission
// (fixtures/selfhost-sdk-0.93.0/README.md), so a shape drift between the emitter and this
// reader fails here rather than as a silent zero-seed in production.
const ZIP: Record<string, string> = JSON.parse(
  readFileSync(join(__dirname, 'fixtures', 'selfhost-sdk-0.93.0', 'zip-entries.json'), 'utf8'),
);
const RAW = JSON.parse(ZIP['.immediately.run/selfhost/index.json']);
const SDK = '@immediately-run/sdk';
const clone = () => JSON.parse(JSON.stringify(RAW));

describe('parseSelfHostIndex', () => {
  it("accepts the CLI's emission and confines every path under the sidecar", () => {
    const index = parseSelfHostIndex(RAW);
    expect(index?.toolchain.version).toBe('0.13.0');
    const entry = index && selfHostEntry(index, SDK, '0.93.0');
    expect(entry?.bundle).toBe('.immediately.run/selfhost/@immediately-run/sdk/0.93.0/bundle.json');
    expect(Object.keys(entry?.files ?? {}).sort()).toEqual(['RoutingSpec.js', 'chunk-VHAA22YE.js', 'version.js']);
    expect(entry?.files['version.js']).toEqual({
      srcIntegrity: RAW.modules[SDK].files['version.js'].srcIntegrity,
      out: '.immediately.run/selfhost/@immediately-run/sdk/0.93.0/transpiled/version.js',
      deps: ['./chunk-VHAA22YE.js'],
    });
    // Every path the index names is a file the CLI actually wrote into the zip.
    for (const f of Object.values(entry?.files ?? {})) expect(ZIP[f.out]).toEqual(expect.any(String));
    expect(ZIP[entry!.bundle]).toEqual(expect.any(String));
  });

  it('drops one malformed file entry and keeps the rest', () => {
    const raw = clone();
    raw.modules[SDK].files['version.js'].deps = [null];
    const files = parseSelfHostIndex(raw)!.modules[SDK].files;
    expect(Object.keys(files).sort()).toEqual(['RoutingSpec.js', 'chunk-VHAA22YE.js']);
  });

  it('drops an entry whose srcIntegrity is not a sha384', () => {
    const raw = clone();
    raw.modules[SDK].files['version.js'].srcIntegrity = 'sha256-abc';
    expect(parseSelfHostIndex(raw)!.modules[SDK].files['version.js']).toBeUndefined();
  });

  it.each([
    ['climbs out of selfhost/', 'selfhost/../artifacts/index.json'],
    ['is absolute', '/selfhost/x.js'],
    ['names the selfhost dir itself', 'selfhost'],
  ])('drops a compile path that %s', (_name, out) => {
    const raw = clone();
    raw.modules[SDK].files['version.js'].out = out;
    expect(parseSelfHostIndex(raw)!.modules[SDK].files['version.js']).toBeUndefined();
  });

  it('drops a module whose bundle path escapes the sidecar', () => {
    const raw = clone();
    raw.modules[SDK].bundle = '../../package.json';
    expect(parseSelfHostIndex(raw)!.modules[SDK]).toBeUndefined();
  });

  it.each([
    ['an unknown schemaVersion', (r: any) => (r.schemaVersion = 2)],
    ['a toolchain without a hash', (r: any) => delete r.toolchain.toolchainHash],
    ['no modules object', (r: any) => (r.modules = [])],
  ])('rejects the whole index for %s', (_name, edit) => {
    const raw = clone();
    edit(raw);
    expect(parseSelfHostIndex(raw)).toBeNull();
  });

  it('selfHostEntry answers only for the exact version, and never off the prototype chain', () => {
    const index = parseSelfHostIndex(RAW)!;
    expect(selfHostEntry(index, SDK, '0.94.0')).toBeNull();
    expect(selfHostEntry(index, 'toString', '0.93.0')).toBeNull();
  });

  it('withinSelfHost confines like outWithinArtifacts', () => {
    expect(withinSelfHost('selfhost/a/b.js')).toBe('.immediately.run/selfhost/a/b.js');
    expect(withinSelfHost('selfhost/a/../../x')).toBeNull();
    expect(withinSelfHost(42)).toBeNull();
  });
});
