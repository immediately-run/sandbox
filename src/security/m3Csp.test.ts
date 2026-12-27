import { readFileSync } from 'fs';
import { join } from 'path';
import { runInNewContext } from 'vm';

import { PLATFORM_PACKAGES } from '@immediately-run/transpiler';

import { CDN_ROOT, ESM_ORIGIN, npmTarballUrl, SELF_HOST_BASES, UNPKG_ROOT } from '../bundler/moduleOrigins';
import {
  M3_CONNECT_SOURCES,
  M3_CSP_DIRECTIVES,
  M3_PERMISSIONS_POLICY,
  buildM3ConnectionAllowlist,
  buildM3Csp,
} from './m3Csp';

const SRC = join(__dirname, '..');

const readMetaCsp = (html: string): string | null => {
  const meta = /<meta\s+http-equiv="Content-Security-Policy"\s+content="([^"]*)"/i.exec(html);
  return meta ? meta[1] : null;
};

/**
 * Every row of a Hosting site that sets one of the M3 policies, as `<path> <header>`. Hosting
 * applies all blocks that match a path, header names ignore case, and a later row replaces an
 * earlier one. So a second row anywhere can switch a policy off.
 */
const policyRows = (site: { headers: { source?: string; regex?: string; headers: { key: string }[] }[] }): string[] =>
  site.headers
    .flatMap((block) => block.headers.map(({ key }) => `${block.source ?? block.regex} ${key.toLowerCase()}`))
    .filter((row) => / (content-security-policy|permissions-policy|connection-allowlist)$/.test(row))
    .sort();

const WEBRTC_STUB = /<script data-m3-webrtc-stub>([\s\S]*?)<\/script>/;

const directive = (csp: string, name: string): string[] => {
  const found = csp
    .split(';')
    .map((d) => d.trim())
    .find((d) => d === name || d.startsWith(`${name} `));
  if (!found) throw new Error(`no ${name} directive in policy`);
  return found.slice(name.length).trim().split(/\s+/).filter(Boolean);
};

describe('M3 per-frame CSP (UI_AS_APPS §G1a / R3-234)', () => {
  const policy = buildM3Csp();

  describe('the document carries the policy', () => {
    it('m3.html embeds exactly the generated policy (drift gate)', () => {
      // The policy has ONE source of truth. A hand-edit to either side — or a
      // changed module origin that only `m3Csp.ts` learns about — fails here
      // rather than silently breaking every M3 app in production.
      const html = readFileSync(join(SRC, 'm3.html'), 'utf8');
      expect(readMetaCsp(html)).toBe(policy);
    });

    it('index.html carries NO CSP — M0-M2 frames stay byte-identical', () => {
      // §G1a: containment is M3-only. A policy leaking onto the baseline
      // document would break trusted-author apps (product value 3).
      const html = readFileSync(join(SRC, 'index.html'), 'utf8');
      expect(readMetaCsp(html)).toBeNull();
      expect(html).not.toMatch(/Content-Security-Policy/i);
    });

    it('m3.html loads the SAME bundler entry point as index.html', () => {
      // The two documents must differ ONLY in the policy, the WebRTC stub and the script
      // that closes what a policy cannot (`m3NetworkGuard.test.ts`): an M3 app has to run
      // the same bundler, or "M3" quietly becomes a different product.
      const strip = (html: string) =>
        html
          .replace(/<!--[\s\S]*?-->/g, '')
          .replace(/<meta[^>]*Content-Security-Policy[\s\S]*?\/>/i, '')
          .replace(WEBRTC_STUB, '')
          .replace(/<script>[\s\S]*?<\/script>/, '');
      const normalize = (html: string) => strip(html).replace(/\s+/g, ' ').trim();
      expect(normalize(readFileSync(join(SRC, 'm3.html'), 'utf8'))).toBe(
        normalize(readFileSync(join(SRC, 'index.html'), 'utf8')),
      );
    });
  });

  describe('the WebRTC stub', () => {
    const html = readFileSync(join(SRC, 'm3.html'), 'utf8');

    /** Runs the stub that `m3.html` carries against a window with both constructors. */
    const stubbedWindow = (): Record<string, unknown> => {
      const window: Record<string, unknown> = {
        RTCPeerConnection: class {},
        webkitRTCPeerConnection: class {},
      };
      runInNewContext(WEBRTC_STUB.exec(html)![1], { window });
      return window;
    };

    it('comes before the bundler entry script, so no app code runs first', () => {
      const stub = html.search(WEBRTC_STUB);
      expect(stub).toBeGreaterThan(-1);
      expect(stub).toBeLessThan(html.indexOf('<script type="module"'));
    });

    it('is not on index.html, where apps use WebRTC today', () => {
      expect(readFileSync(join(SRC, 'index.html'), 'utf8')).not.toMatch(/RTCPeerConnection/);
    });

    it.each(['RTCPeerConnection', 'webkitRTCPeerConnection'])('%s throws an error that says what to do', (name) => {
      const Stub = stubbedWindow()[name] as new () => unknown;
      expect(() => new Stub()).toThrow(
        'WebRTC is not available to this app. Peer rooms will provide it: see PEER_ROOMS_SPEC.',
      );
    });

    it.each(['RTCPeerConnection', 'webkitRTCPeerConnection'])('%s cannot be put back', (name) => {
      expect(Object.getOwnPropertyDescriptor(stubbedWindow(), name)).toMatchObject({
        writable: false,
        configurable: false,
      });
    });
  });

  describe('the Connection-Allowlist header', () => {
    const allowlist = buildM3ConnectionAllowlist();
    const items = /^\((.*)\);redirects=allow$/.exec(allowlist)![1].split(' ');

    it('has an entry for every address in connect-src, and for nothing else', () => {
      const urls = M3_CONNECT_SOURCES.filter((source) => source.startsWith('https:'));
      expect(urls).not.toHaveLength(0);
      expect(items).toEqual(['response-origin', ...urls.map((url) => `"${url}*"`)]);
    });

    it('lists only hosts that the host page is known to keep out of its frame-src', () => {
      // A page on a listed address is outside the header's protection (`m3Csp.ts`). If this
      // fails, make the same change to `M3_CONNECT_HOSTS` in
      // `site-main/src/security/csp.test.ts`, which checks the host page's `frame-src` against it.
      const hosts = M3_CONNECT_SOURCES.filter((source) => source.startsWith('https:')).map((s) => new URL(s).hostname);
      expect([...new Set(hosts)]).toEqual([
        'sandpack-cdn-staging.blazingly.io',
        'unpkg.com',
        'registry.npmjs.org',
        'esm.sh',
        'immediately-run.github.io',
      ]);
    });

    it('never mentions webrtc, which the default blocks', () => {
      expect(allowlist).not.toMatch(/webrtc/i);
    });

    it('refuses a source it cannot express, instead of leaving it out', () => {
      expect(() => buildM3ConnectionAllowlist(["'self'", 'wss:'])).toThrow(/no Connection-Allowlist form.*wss:/);
    });
  });

  describe('the bulk-egress channels §G1a names are closed', () => {
    it('starts from default-src none', () => {
      expect(directive(policy, 'default-src')).toEqual(["'none'"]);
    });

    it.each([
      ['form-action', 'native form POST'],
      ['frame-src', 'nested-frame GET'],
      ['child-src', 'nested browsing contexts'],
      ['object-src', 'plugin content'],
      ['base-uri', 'base-tag retargeting'],
    ])('%s is none (%s)', (name) => {
      expect(directive(policy, name)).toEqual(["'none'"]);
    });

    it.each(['img-src', 'media-src', 'font-src'])('%s admits no external origin (pixel exfil)', (name) => {
      // Only the frame's own origin plus the blob:/data: URLs the bundler mints
      // for in-mount assets (the asset transformer emits base64 data: URLs).
      expect(directive(policy, name).sort()).toEqual(["'self'", 'blob:', 'data:']);
    });

    it('connect-src admits no attacker-choosable origin', () => {
      const external = directive(policy, 'connect-src').filter((s) => s.startsWith('http'));
      expect(external).not.toHaveLength(0);
      for (const source of external) {
        // Every entry is a fully-qualified https origin (never a scheme-only or
        // wildcard source, which would re-open arbitrary egress).
        expect(source).toMatch(/^https:\/\/[a-z0-9.-]+\//);
        expect(source).not.toContain('*');
      }
    });
  });

  describe('connect-src is exactly the origins the bundler itself fetches', () => {
    // The R3-234 finding: the app shares this document with the bundler, so
    // `connect-src 'none'` (as §G1a writes it) would break module loading
    // rather than contain egress. The deviation is bounded by this test — the
    // allowlist may hold the bundler's own origins and NOTHING else, read out
    // of the fetching modules rather than restated here.
    const sources = new Set(M3_CONNECT_SOURCES);

    const covers = (url: string): boolean => [...sources].some((s) => s.startsWith('http') && url.startsWith(s));

    it('covers dependency resolution (/dep_tree/, not parent-mediated)', () => {
      expect(covers(`${CDN_ROOT}dep_tree/abc`)).toBe(true);
    });

    it('covers the package-bundle direct-fetch fallback', () => {
      expect(covers(`${CDN_ROOT}package/abc`)).toBe(true);
    });

    it('covers the unpkg registry reads', () => {
      expect(covers(`${UNPKG_ROOT}react@19.1.0/index.js`)).toBe(true);
    });

    it('covers the tarball of every platform package that loads whole, and no other npm path', () => {
      for (const [name, entry] of Object.entries(PLATFORM_PACKAGES)) {
        if (!('bootFiles' in entry)) expect(covers(npmTarballUrl(name, entry.version))).toBe(true);
      }
      expect(covers('https://registry.npmjs.org/some-package')).toBe(false);
    });

    it('covers the esm.sh fallback', () => {
      expect(covers(`${ESM_ORIGIN}/lucide-react@1.21.0?target=es2022`)).toBe(true);
    });

    it('covers every self-hosted module base', () => {
      for (const base of Object.values(SELF_HOST_BASES)) {
        expect(covers(`${base}/v/0.16.0/index.js`)).toBe(true);
      }
    });

    it('does NOT cover an arbitrary origin', () => {
      expect(covers('https://attacker.example/?d=secret')).toBe(false);
      expect(covers('https://sandpack-cdn-staging.blazingly.io.attacker.example/x')).toBe(false);
    });

    it('scopes the module CDN by path, so only its two endpoints are reachable', () => {
      expect(covers(`${CDN_ROOT}?d=secret`)).toBe(false);
    });
  });

  describe('the prod hosting config reinforces the document policy', () => {
    // Defence in depth only: Hosting headers are prod-only, so the <meta> above
    // is the delivery (it is what makes this verifiable on local.immediately.run
    // at all). This block must not DRIFT from it, though — a header that
    // contradicts the meta would apply BOTH policies, i.e. their intersection,
    // and quietly break M3 apps in prod and nowhere else.
    const hosting = JSON.parse(readFileSync(join(SRC, '..', 'firebase.json'), 'utf8')).hosting[0];
    const m3Block = hosting.headers.find((h: { source: string }) => h.source === '/m3.html');
    const header = (key: string): string | undefined =>
      m3Block?.headers.find((h: { key: string }) => h.key === key)?.value;

    it('serves the identical CSP on /m3.html', () => {
      expect(header('Content-Security-Policy')).toBe(policy);
    });

    it('serves the Connection-Allowlist, which has no <meta> form', () => {
      expect(header('Connection-Allowlist')).toBe(buildM3ConnectionAllowlist());
    });

    it('serves the Permissions-Policy the <meta> form cannot carry', () => {
      expect(header('Permissions-Policy')).toBe(M3_PERMISSIONS_POLICY);
    });

    it('limits policy headers to the hardened document and companion runtime assets, each set once', () => {
      expect(policyRows(hosting)).toEqual([
        '/companion-stage/compiler-*.js content-security-policy',
        '/companion-stage/runner.html content-security-policy',
        '/companion-stage/runner.html permissions-policy',
        '/m3.html connection-allowlist',
        '/m3.html content-security-policy',
        '/m3.html permissions-policy',
      ]);
    });

    it('no *.html can be FABRICATED by the SPA rewrite (R3-353/R3-354)', () => {
      // Hosting serves a matching static file before consulting rewrites, and
      // parcel emits dist/m3.html as a second entry — but if that entry ever
      // stopped being emitted, the old `**/!(*.@(js|js.map))` rewrite silently
      // served index.html (NO CSP) in its place: a containment document that
      // 404s INTO the policy-free one, i.e. fail-open by construction. Excluding
      // `html` from the rewrite makes a missing document a real 404 — a bad day
      // rather than a silent uncontained boot.
      expect(hosting.rewrites).toEqual([{ source: '**/!(*.@(js|js.map|html))', destination: '/index.html' }]);
    });
  });

  describe('the hardened ORIGIN carries the policy (R3-353 origin separation)', () => {
    // The finding: a policy that arrives with ONE document is only as strong as
    // the frame's inability to fetch a different one — and a sandboxed frame may
    // always navigate itself. The fix is to make the policy a property of the
    // ORIGIN: a second Hosting site serving the same `dist`, where every path
    // answers with the M3 policy and every extensionless route resolves to the
    // hardened document. There is then no policy-free document to reach
    // same-origin, whatever the frame navigates to. The header's policy is the wider
    // one, though: only `m3.html` has the stub and the strict `script-src`.
    const hosting = JSON.parse(readFileSync(join(SRC, '..', 'firebase.json'), 'utf8')).hosting;
    const m3Site = hosting.find((h: { site: string }) => h.site.endsWith('-m3'));

    it('exists as its own Hosting site serving the same artifact set', () => {
      expect(m3Site).toBeDefined();
      expect(m3Site.public).toBe(hosting[0].public);
    });

    it('applies the policy to EVERY path, not just /m3.html', () => {
      // `source: '**'` is the whole point — a per-file header would leave
      // `/test-realm.html` on this origin policy-free, which is the hole again.
      const catchAll = m3Site.headers.find((h: { source: string }) => h.source === '**');
      expect(catchAll).toBeDefined();
      const value = (key: string) => catchAll.headers.find((h: { key: string }) => h.key === key)?.value;
      expect(value('Content-Security-Policy')).toBe(policy);
      expect(value('Permissions-Policy')).toBe(M3_PERMISSIONS_POLICY);
      expect(value('Connection-Allowlist')).toBe(buildM3ConnectionAllowlist());
    });

    it('sets each policy once, so no other block can replace it', () => {
      expect(policyRows(m3Site)).toEqual([
        '** connection-allowlist',
        '** content-security-policy',
        '** permissions-policy',
      ]);
    });

    it('resolves extensionless routes to the HARDENED document', () => {
      // An app's client-side routes must keep working (value 3), and on this
      // origin they must land on m3.html — never index.html.
      expect(m3Site.rewrites).toEqual([{ source: '**/!(*.@(js|js.map|html))', destination: '/m3.html' }]);
    });

    it.each(['/index.html', '/'])('redirects %s to the hardened document', (source) => {
      // Hosting serves `index.html` for both, before it looks at the rewrites.
      expect(m3Site.redirects).toContainEqual({ source, destination: '/m3.html', type: 302 });
    });

    it('does not have index.html at all, so an address that no redirect matches is a 404', () => {
      expect(m3Site.ignore).toEqual(['index.html', ...hosting[0].ignore]);
    });

    it('leaves the first site, which serves index.html to every other stance, as it was', () => {
      expect(hosting[0].redirects).toBeUndefined();
      expect(hosting[0].ignore).not.toContain('index.html');
    });

    it('keeps the CORS headers the opaque-origin frame needs for its own chunks', () => {
      // The frame runs at an opaque origin, so every subresource request it makes
      // carries `Origin: null` — without `Access-Control-Allow-Origin: *` the
      // chunks die on CORS before CSP is ever consulted, which reads exactly like
      // a CSP failure. Copied from the baseline site rather than re-derived.
      const jsBlock = m3Site.headers.find((h: { source: string }) => h.source.includes('js|js.map'));
      expect(jsBlock?.headers).toEqual(
        hosting[0].headers.find((h: { source: string }) => h.source.includes('js|js.map'))?.headers,
      );
    });
  });

  it('serializes one directive per entry, semicolon-separated', () => {
    expect(policy.split('; ')).toHaveLength(M3_CSP_DIRECTIVES.length);
    expect(policy).not.toContain(';;');
  });
});
