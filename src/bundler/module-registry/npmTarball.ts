const BLOCK = 512;

const text = (block: Uint8Array, start: number, length: number): string => {
  const field = block.subarray(start, start + length);
  const end = field.indexOf(0);
  return new TextDecoder().decode(end < 0 ? field : field.subarray(0, end));
};

/**
 * The files of an npm tarball, keyed by path inside the package. Reads the plain ustar entries
 * npm writes; every other entry type is skipped. Callers check the tarball's hash first.
 */
export async function unpackNpmTarball(tgz: Uint8Array): Promise<Map<string, Uint8Array>> {
  const stream = new Blob([tgz as BlobPart]).stream().pipeThrough(new DecompressionStream('gzip'));
  const tar = new Uint8Array(await new Response(stream).arrayBuffer());
  const files = new Map<string, Uint8Array>();
  for (let at = 0; at + BLOCK <= tar.length; ) {
    const header = tar.subarray(at, at + BLOCK);
    const name = text(header, 0, 100);
    if (name === '') break; // the zero blocks that end the archive
    const size = parseInt(text(header, 124, 12).trim(), 8);
    if (!Number.isFinite(size)) throw new Error('npm tarball: unreadable entry size');
    const type = header[156];
    if (type === 0 || type === 0x30) {
      const prefix = text(header, 345, 155);
      const path = prefix ? `${prefix}/${name}` : name;
      // npm's one top directory, `package/`.
      files.set(path.slice(path.indexOf('/') + 1), tar.subarray(at + BLOCK, at + BLOCK + size));
    }
    at += BLOCK + Math.ceil(size / BLOCK) * BLOCK;
  }
  return files;
}
