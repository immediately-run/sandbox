import { readdirSync, statSync } from 'node:fs';
import { join, sep } from 'node:path';

import { ROOT } from './wrangler-dev.mjs';

/** The address of every file under a directory of this repository. */
export const addressesOf = (directory) =>
  readdirSync(join(ROOT, directory), { recursive: true })
    .filter((name) => statSync(join(ROOT, directory, name)).isFile())
    .map((name) => `/${name.split(sep).join('/')}`)
    .sort();

/** The one built file whose name has this shape. */
export const builtFile = (directory, shape) => {
  const found = addressesOf(directory).filter((address) => shape.test(address));
  if (found.length === 0) throw new Error(`${directory} has no file like ${shape}. Run \`npm run build\` first.`);
  return found[0];
};
