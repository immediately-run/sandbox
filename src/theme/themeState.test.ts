import { REQUEST_THEME, THEME } from '../generated/protocol';
import { DEFAULT_THEME, REQUEST_THEME_MESSAGE, THEME_MESSAGE, selectionsEqual } from './themeState';

describe('theme wire declaration support', () => {
  it('uses the protocol producer for push and poll names', () => {
    expect(THEME_MESSAGE).toBe(THEME);
    expect(REQUEST_THEME_MESSAGE).toBe(REQUEST_THEME);
  });

  it('defaults to dark before the host reports', () => {
    expect(DEFAULT_THEME).toBe('dark');
  });

  it.each(['dark', 'light'] as const)('compares %s against both supported polarities', (theme) => {
    const selection = { theme, themeKey: 'immediately-run-default', modeId: theme };
    expect(selectionsEqual(selection, { ...selection })).toBe(true);
    expect(selectionsEqual(selection, { ...selection, theme: theme === 'dark' ? 'light' : 'dark' })).toBe(false);
  });

  it('tells selections apart by theme key and mode, not only polarity', () => {
    const selection = { theme: 'dark' as const, themeKey: 'custom-theme', modeId: 'night' };
    expect(selectionsEqual(selection, { ...selection, themeKey: 'other-theme' })).toBe(false);
    expect(selectionsEqual(selection, { ...selection, modeId: 'dusk' })).toBe(false);
  });
});
