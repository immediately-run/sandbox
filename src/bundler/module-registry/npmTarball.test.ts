import { gzipSync } from 'node:zlib';

import { npmTarball } from '../testHarness/pinnedFixture';
import { unpackNpmTarball } from './npmTarball';

const decode = (files: Map<string, Uint8Array>): Record<string, string> =>
  Object.fromEntries([...files].map(([rel, bytes]) => [rel, new TextDecoder().decode(bytes)]));

/** One header block and its body, padded the way tar pads it. */
const entry = (name: string, size: string, body = '', { type = '0', prefix = '' } = {}): Buffer => {
  const header = Buffer.alloc(512);
  header.write(name, 0);
  header.write(size, 124);
  header.write(type, 156);
  header.write(prefix, 345);
  return Buffer.concat([header, Buffer.from(body), Buffer.alloc((512 - (body.length % 512)) % 512)]);
};
const tgz = (...entries: Buffer[]): Uint8Array => new Uint8Array(gzipSync(Buffer.concat(entries)));

describe('unpackNpmTarball', () => {
  it('reads every file, one that fills its last block included', async () => {
    const files = { 'package.json': '{}', 'a/full.js': 'x'.repeat(512), 'a/next.js': 'next', 'empty.js': '' };
    expect(decode(await unpackNpmTarball(npmTarball(files)))).toEqual(files);
  });

  it('joins a long path from its two fields, and skips what is not a file', async () => {
    const bytes = tgz(
      entry('package/dir/', '0', '', { type: '5' }),
      entry('pax', '3', 'abc', { type: 'x' }),
      entry('modules/es.array.at.js', '2', 'ok', { prefix: 'package/deep' }),
    );
    expect(decode(await unpackNpmTarball(bytes))).toEqual({ 'deep/modules/es.array.at.js': 'ok' });
  });

  it('refuses an entry whose size cannot be read', async () => {
    await expect(unpackNpmTarball(tgz(entry('package/a.js', 'zz')))).rejects.toThrow('unreadable entry size');
  });
});
