import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';

const ROOT = join(__dirname, '..');
const FONTS = join(ROOT, 'static', 'fonts');

const css = readFileSync(join(FONTS, 'brand.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const files = readdirSync(FONTS);

const faces = [...css.matchAll(/@font-face \{([^}]*)\}/g)].map(([, body]) => {
  const value = (name: string): string => {
    const found = new RegExp(`${name}: ([^;]+);`).exec(body);
    if (!found) throw new Error(`a font face without ${name}`);
    return found[1];
  };
  return {
    font: `${value('font-family').replace(/'/g, '')} ${value('font-style')} ${value('font-weight')}`,
    src: value('src'),
    range: value('unicode-range'),
  };
});

describe('the brand fonts', () => {
  it('cover what the apps used to load from the web', () => {
    // devtools draws with Geist, and example-blog with the italics of Space Mono.
    expect([...new Set(faces.map(({ font }) => font))].sort()).toEqual([
      'Gabarito normal 400 900',
      'Geist Mono normal 100 900',
      'Geist normal 100 900',
      'Public Sans normal 100 900',
      'Space Mono italic 400',
      'Space Mono italic 700',
      'Space Mono normal 400',
      'Space Mono normal 700',
    ]);
  });

  it('have basic Latin in every face, and letters such as ő in their own files', () => {
    for (const font of new Set(faces.map((face) => face.font))) {
      const ranges = faces.filter((face) => face.font === font).map(({ range }) => range);
      expect(ranges.filter((range) => range.includes('U+20-7E'))).toHaveLength(1);
      expect(ranges.filter((range) => /U\+100-|U\+14A-14D, U\+150-151/.test(range))).toHaveLength(1);
    }
  });

  it('come from this folder, and every file in it is used', () => {
    // A name without a path or a host: the policy of m3.html allows this origin only.
    const named = faces.map(({ src }) => /^url\('([a-z0-9-]+\.woff2)'\) format\('woff2'\)$/.exec(src)?.[1]);
    expect(named.sort()).toEqual(files.filter((file) => file.endsWith('.woff2')).sort());
    expect(css).not.toMatch(/@import|https?:/);
    for (const file of named) {
      expect(readFileSync(join(FONTS, file!)).toString('latin1', 0, 4)).toBe('wOF2');
    }
  });

  it('come with the licence of each family', () => {
    const families = new Set(faces.map(({ font }) => font.replace(/ (normal|italic) .*/, '').replace(' ', '')));
    expect(files.filter((file) => file.startsWith('LICENSE-')).sort()).toEqual(
      [...families].map((family) => `LICENSE-${family}.txt`).sort(),
    );
  });

  it.each(['index.html', 'm3.html'])('are linked by %s, so that no app has to name them', (document) => {
    const html = readFileSync(join(ROOT, 'src', document), 'utf8').replace(/<!--[\s\S]*?-->/g, '');
    expect(html).toContain('<link rel="stylesheet" href="/fonts/brand.css" />');
  });

  it('may be read from the opaque origin of the frame, on both Hosting sites', () => {
    const { hosting } = JSON.parse(readFileSync(join(ROOT, 'firebase.json'), 'utf8')) as {
      hosting: { headers: { source: string; headers: { key: string; value: string }[] }[] }[];
    };
    expect(hosting).toHaveLength(2);
    for (const site of hosting) {
      const openTo = site.headers
        .filter((block) => block.headers.some((h) => h.key === 'Access-Control-Allow-Origin' && h.value === '*'))
        .map((block) => block.source);
      expect(openTo).toContain('/fonts/*.css');
      expect(openTo.some((source) => source.startsWith('**/*.@(') && source.includes('|woff2|'))).toBe(true);
    }
  });
});
