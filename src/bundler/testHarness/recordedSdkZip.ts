import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { SELFHOST_INDEX_PATH } from '@immediately-run/platform-constants';
import { TRANSPILER_VERSION } from '@immediately-run/transpiler';

import { EMBEDDED_TOOLCHAIN_HASH } from '../artifacts/embeddedToolchainHash';

const FIXTURE_DIR = join(__dirname, '..', 'artifacts', 'fixtures', 'selfhost-sdk-0.93.0');

export { SELFHOST_INDEX_PATH };

export const recordedSdkPins = (): Record<string, string> =>
  JSON.parse(readFileSync(join(FIXTURE_DIR, 'host-pin.json'), 'utf8'));

/**
 * The CLI's recorded SDK section of a cache zip. Its compiles are accepted only under the
 * transpiler that wrote them, so the recording is given this runtime's stamp.
 */
export const recordedSdkZip = (): Record<string, string> => {
  const zip: Record<string, string> = JSON.parse(readFileSync(join(FIXTURE_DIR, 'zip-entries.json'), 'utf8'));
  const index = JSON.parse(zip[SELFHOST_INDEX_PATH]);
  Object.assign(index.toolchain, { version: TRANSPILER_VERSION, toolchainHash: EMBEDDED_TOOLCHAIN_HASH });
  return { ...zip, [SELFHOST_INDEX_PATH]: JSON.stringify(index) };
};
