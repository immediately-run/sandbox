# Cache zip from CLI 0.13.0 (R3-1354)

`zip-entries.json` is every file of the zip `@immediately-run/cli@0.13.0` wrote on 2026-12-22 for
a five-file repository, with `cache-zip . --owner fixture --repo stale-sidecar --ref main
--default-branch main --no-lockset`. That CLI embeds transpiler 0.9.1, so its artifact index
carries a stamp this runtime does not match.

`content/list.mdx` is why it is recorded rather than typed. Its frontmatter block is a list and
its body has a `<More />` excerpt: 0.9.1 wrote an `{ excerpt }`-only row for it, and the parser
since 0.10.0 rejects the block, so a live scan writes a row that marks the rejection instead.

It does not need regenerating when the transpiler moves: it stays older than the runtime.
