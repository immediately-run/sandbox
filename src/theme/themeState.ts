/**
 * Host UI theme mirrored from the parent window into the sandbox.
 *
 * The parent (immediately.run host) owns the real theme (its next-themes state)
 * and relays it over the parent→iframe postMessage channel as a `theme` message.
 * The sandbox caches the latest value (see `ThemeService`) so app code can poll
 * it or subscribe via the SDK and render to match the host chrome.
 *
 * Baseline capability `theme:read` (UI_AS_APPS_SPEC §5.4 / §8.2): every app may
 * read the host theme. Writing it (`theme:set`) is a separate, elevated action.
 */
import { THEME, REQUEST_THEME } from '../generated/protocol';

export type HostTheme = 'light' | 'dark';

/**
 * Theme assumed before the parent has reported. Dark is the platform default
 * (design system), so this minimizes the flash for the common case; the
 * `request-theme` poll on registration fetches the real value promptly.
 */
export const DEFAULT_THEME: HostTheme = 'dark';

/** The built-in theme's registry key: the host's and SDK's first-paint default. */
export const DEFAULT_THEME_KEY = 'immediately-run-default';

/**
 * What is on screen (HOST_THEMING_SPEC §9.1). `themeKey` says WHICH theme is active (the
 * built-in one or a custom one), `modeId` which of its modes, `theme` whether that mode
 * is light or dark.
 */
export interface HostThemeSelection {
  theme: HostTheme;
  themeKey: string;
  modeId: string;
}

/** Identity message the parent sends to push the current host theme. */
export const THEME_MESSAGE = THEME;

/** Sent by the sandbox once registered, asking the parent to reply with theme. */
export const REQUEST_THEME_MESSAGE = REQUEST_THEME;

/** True when two selections are equal (used to suppress no-op change events). */
export const selectionsEqual = (a: HostThemeSelection, b: HostThemeSelection): boolean =>
  a.theme === b.theme && a.themeKey === b.themeKey && a.modeId === b.modeId;

/** The full theme push wire shape. Older hosts sending just `theme` remain
 * accepted by ThemeService's runtime guard. */
export interface ThemeMessage {
  type: typeof THEME_MESSAGE;
  theme: HostTheme;
  themeKey: string;
  modeId: string;
  /** What the user chose, `system` included. Read by the SDK, not by the frame. */
  modeSelection?: string;
}
