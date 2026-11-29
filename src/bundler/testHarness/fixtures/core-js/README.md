Recorded verbatim from core-js@3.51.0, modules/esnext.iterator.constructor.js,
via the existing unpkgFileUrl source loader on 2026-11-29. This wrapper exposed
the missing-relative-file fallback during the compiled-edit staging check.

The sibling `../unpkg/mdx-plugins-0.8.0.meta.json` records the complete response
from https://unpkg.com/@immediately-run/mdx-plugins@0.8.0/?meta on 2026-11-29.
The native file-index loader's acceptance test consumes that real producer output.
