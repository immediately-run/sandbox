import { Emitter } from '../utils/emitter';
import { IFrameParentMessageBus } from '../protocol/iframe';
import { ThemeService } from './ThemeService';
import { THEME_MESSAGE, HostTheme, type ThemeMessage } from './themeState';

// Minimal stand-in for the message bus: ThemeService only consumes `onMessage`.
const makeBus = () => {
  const emitter = new Emitter<any>();
  const bus = { onMessage: emitter.event } as unknown as IFrameParentMessageBus;
  return { bus, fire: (msg: any) => emitter.fire(msg) };
};

const themeMsg = (theme: HostTheme) => ({ type: THEME_MESSAGE, theme });

describe('ThemeService', () => {
  it('starts at the default theme (dark)', () => {
    const { bus } = makeBus();
    expect(new ThemeService(bus).getTheme()).toBe('dark');
  });

  it('caches the latest theme from theme messages', () => {
    const { bus, fire } = makeBus();
    const theme = new ThemeService(bus);
    fire(themeMsg('light'));
    expect(theme.getTheme()).toBe('light');
    fire(themeMsg('dark'));
    expect(theme.getTheme()).toBe('dark');
  });

  it('accepts the full current theme wire shape without changing its polarity-only API', () => {
    const { bus, fire } = makeBus();
    const theme = new ThemeService(bus);
    const message: ThemeMessage = {
      type: THEME_MESSAGE,
      theme: 'light',
      themeKey: 'custom-theme',
      modeId: 'day',
      modeSelection: 'system',
    };
    fire(message);
    expect(theme.getTheme()).toBe('light');
  });

  it('ignores unrelated messages and malformed theme values', () => {
    const { bus, fire } = makeBus();
    const theme = new ThemeService(bus);
    fire({ type: 'urlchange', url: '/foo' });
    fire({ type: THEME_MESSAGE, theme: 'rainbow' }); // not light|dark
    expect(theme.getTheme()).toBe('dark');
  });

  it('replays the current theme immediately to new subscribers', () => {
    const { bus, fire } = makeBus();
    const theme = new ThemeService(bus);
    fire(themeMsg('light'));
    const seen: HostTheme[] = [];
    theme.onChange((t) => seen.push(t));
    expect(seen).toEqual(['light']);
  });

  it('fires on change but suppresses no-op updates', () => {
    const { bus, fire } = makeBus();
    const theme = new ThemeService(bus);
    const seen: HostTheme[] = [];
    theme.onChange((t) => seen.push(t)); // initial replay: dark
    fire(themeMsg('light'));
    fire(themeMsg('light')); // no-op
    fire(themeMsg('dark'));
    expect(seen).toEqual(['dark', 'light', 'dark']);
  });

  it('stops notifying after dispose', () => {
    const { bus, fire } = makeBus();
    const theme = new ThemeService(bus);
    const seen: HostTheme[] = [];
    theme.onChange((t) => seen.push(t)).dispose();
    fire(themeMsg('light'));
    expect(seen).toEqual(['dark']); // only the replay
  });

  const pink = { type: THEME_MESSAGE, theme: 'dark', themeKey: 'my-custom-pink-theme', modeId: 'midnight' };
  const PINK = { theme: 'dark', themeKey: 'my-custom-pink-theme', modeId: 'midnight' };

  it('starts at the built-in theme in its dark mode', () => {
    const { bus } = makeBus();
    expect(new ThemeService(bus).getSelection()).toEqual({
      theme: 'dark',
      themeKey: 'immediately-run-default',
      modeId: 'dark',
    });
  });

  it('carries which theme and which mode, and not the user choice behind it', () => {
    const { bus, fire } = makeBus();
    const theme = new ThemeService(bus);
    fire({ ...pink, modeSelection: 'system' });
    expect(theme.getSelection()).toEqual(PINK);
    expect(theme.getTheme()).toBe('dark');
  });

  it('a custom theme of the same polarity changes the selection, not the polarity', () => {
    const { bus, fire } = makeBus();
    const theme = new ThemeService(bus);
    const polarities: HostTheme[] = [];
    const keys: string[] = [];
    theme.onChange((t) => polarities.push(t));
    theme.onSelectionChange((s) => keys.push(`${s.themeKey}/${s.modeId}`));
    fire(pink);
    fire(pink); // no-op
    fire({ ...pink, modeId: 'dusk' });
    expect(polarities).toEqual(['dark']);
    expect(keys).toEqual([
      'immediately-run-default/dark',
      'my-custom-pink-theme/midnight',
      'my-custom-pink-theme/dusk',
    ]);
  });

  it('a polarity flip fires both, and each listener already sees the new selection', () => {
    const { bus, fire } = makeBus();
    const theme = new ThemeService(bus);
    const seen: string[] = [];
    theme.onChange(() => seen.push(theme.getSelection().modeId));
    theme.onSelectionChange((s) => seen.push(s.modeId));
    fire({ ...pink, theme: 'light', modeId: 'blossom' });
    expect(seen).toEqual(['dark', 'dark', 'blossom', 'blossom']);
  });

  it('a host that sends only the polarity means the built-in theme, after a custom one too', () => {
    const { bus, fire } = makeBus();
    const theme = new ThemeService(bus);
    fire(pink);
    fire(themeMsg('light'));
    expect(theme.getSelection()).toEqual({ theme: 'light', themeKey: 'immediately-run-default', modeId: 'light' });
  });

  it('a malformed key or mode does not cost the polarity', () => {
    const { bus, fire } = makeBus();
    const theme = new ThemeService(bus);
    fire({ type: THEME_MESSAGE, theme: 'light', themeKey: 7, modeId: null });
    expect(theme.getSelection()).toEqual({ theme: 'light', themeKey: 'immediately-run-default', modeId: 'light' });
  });

  it('stops notifying selection listeners after dispose', () => {
    const { bus, fire } = makeBus();
    const theme = new ThemeService(bus);
    const keys: string[] = [];
    theme.onSelectionChange((s) => keys.push(s.themeKey)).dispose();
    fire(pink);
    expect(keys).toEqual(['immediately-run-default']);
  });
});
