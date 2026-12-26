import { Errno } from 'kerium';

import { assetMimeType } from './mime';

/**
 * Whether a failed read says that an asset is listed and this reader can't have it: an image kept
 * in Git LFS, for a reader who isn't signed in (LARGE_FILE_SUPPORT_SPEC §4.6). The host answers
 * `ENOMEDIUM` for it, and for nothing else. It is told by its number, because an error keeps no
 * other mark of its own on the way from the host.
 *
 * Only an asset can be left out: nothing honest can stand in for code.
 */
export const isUnavailableAsset = (filepath: string, cause: unknown): boolean =>
  assetMimeType(filepath) !== undefined && (cause as { errno?: unknown } | null)?.errno === Errno.ENOMEDIUM;
