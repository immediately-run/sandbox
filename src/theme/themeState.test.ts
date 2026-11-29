import { REQUEST_THEME, THEME } from '../generated/protocol';
import { DEFAULT_THEME, REQUEST_THEME_MESSAGE, THEME_MESSAGE, themesEqual } from './themeState';

describe('theme wire declaration support', () => {
  it('uses the protocol producer for push and poll names', () => {
    expect(THEME_MESSAGE).toBe(THEME);
    expect(REQUEST_THEME_MESSAGE).toBe(REQUEST_THEME);
  });

  it('defaults to dark before the host reports', () => {
    expect(DEFAULT_THEME).toBe('dark');
  });

  it.each(['dark', 'light'] as const)('compares %s against both supported polarities', (theme) => {
    expect(themesEqual(theme, theme)).toBe(true);
    expect(themesEqual(theme, theme === 'dark' ? 'light' : 'dark')).toBe(false);
  });
});
