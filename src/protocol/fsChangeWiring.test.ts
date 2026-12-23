// A WIRING guard for the working-tree `fs-change` admission.
//
// `FsChangeGate` is unit-tested next door, but the frame that calls it lives on
// `SandpackInstance`, which is constructed at module scope
// (`window['sandpack'] = new SandpackInstance()`) and cannot be driven from a test.
// An adversarial review exploited exactly that: it gutted the handler's admission —
// leaving the gate correct and simply not consulted — and the ENTIRE suite stayed
// green, restoring in full the production recompile loop the gate exists to stop
// (~7 full compiles/sec in a live preview, from one keystroke).
//
// So the call site is asserted against the source text, the way this repo already
// asserts the served CSP (`security/m3Csp.test.ts`). It is a coarse instrument, but
// the alternative measured here is zero coverage of the only line that ships.
import { readFileSync } from 'fs';
import { join } from 'path';

const INDEX = readFileSync(join(__dirname, '..', 'index.ts'), 'utf8');

/** The body of the `case FS_CHANGE:` arm, up to the next `case`. */
const fsChangeBranch = (): string => {
  const start = INDEX.indexOf('case FS_CHANGE:');
  expect(start).toBeGreaterThan(-1);
  const rest = INDEX.slice(start + 'case FS_CHANGE:'.length);
  const end = rest.indexOf('\n      case ');
  return end === -1 ? rest : rest.slice(0, end);
};

describe('the fs-change handler consults the admission gate', () => {
  it('connects mount batches to the tested refresh handler and real bundler scheduler', () => {
    const branch = fsChangeBranch();
    const end = branch.indexOf('// The parent observed');
    expect(end).toBeGreaterThan(-1);
    const mount = branch.slice(0, end);
    expect(mount).toMatch(/applyMountChange\(message\.mount,\s*\{/);
    expect(mount).toMatch(/emit: \(path, changes\) => mountWatchRelay\.emit\(path, changes\)/);
    expect(mount).toMatch(/getModule: \(path\) => this\.bundler\.getModule\(path\)/);
    expect(mount).toMatch(/markFilesChanged: \(paths\) => this\.bundler\.markFilesChanged\(paths\)/);
    expect(mount).toMatch(/scheduleCompile: \(\) => this\.compileDebouncer\.debounce\(\(\) => this\.runCompile\(\)\)/);
    expect(mount).not.toMatch(/fsChangeGate\.admit/);
  });

  it('connects working-tree batches to the tested function, the frame gate and the real bundler', () => {
    // Whitespace-exact and uncommented, so a commented-out or wrapped line fails.
    expect(fsChangeBranch()).toContain(`
            applyWorktreeBatch({ ...message, paths: message.paths ?? [] }, this.fsChangeGate, {
              markFilesChanged: (paths) => this.bundler.markFilesChanged(paths),
              scheduleCompile: () => this.compileDebouncer.debounce(() => this.runCompile()),
              announce: (paths) => this.filesChanged.announce(paths),
            });
          })`);
  });

  it('publishes the announcer on the discovery global', () => {
    expect(INDEX).toMatch(
      /\n      onFilesChanged: \(listener: \(paths: string\[\]\) => void\) => this\.filesChanged\.subscribe\(listener\),\n/,
    );
  });

  it('keeps the gate as instance state, so its memory spans batches', () => {
    // A gate constructed per message would remember nothing and admit everything.
    expect(INDEX).toMatch(/private\s+fsChangeGate\s*=\s*new\s+FsChangeGate\(\)\s*;/);
    expect(fsChangeBranch()).not.toMatch(/new\s+FsChangeGate\(/);
  });
});
