import { rejectedRow } from '@immediately-run/mdx-plugins/frontmatter';
import { FrontmatterParseError, type FrontmatterParseResult, parseFrontmatter } from '@immediately-run/transpiler';

/** A source's frontmatter as the metadata store holds it. */
export interface DerivedFrontmatter extends FrontmatterParseResult {
  /** Set when the block was rejected: `data` is then the marker row alone, `content` empty. */
  rejected?: FrontmatterParseError;
}

/**
 * Derive the metadata row of an MDX/Markdown source.
 *
 * A block the parser rejects gives a row that SAYS so, not an absent one (R3-1352). Its keys
 * are unreadable, a `render: safe` among them, and Grove takes "no row" for "no frontmatter"
 * and runs the page as code. Any other throw is the caller's.
 *
 * The live scan and the sidecar spot-check both derive rows, and compare equal only while
 * they do it the same way, so both call this.
 */
export function deriveFrontmatter(source: string): DerivedFrontmatter {
  try {
    return parseFrontmatter(source);
  } catch (e) {
    if (!(e instanceof FrontmatterParseError)) throw e;
    return { data: rejectedRow(e), content: '', rejected: e };
  }
}
