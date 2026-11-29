import { IDisposable } from '../utils/Disposable';
import { Emitter } from '../utils/emitter';
import { IFrameParentMessageBus } from '../protocol/iframe';
import {
  HostTheme,
  HostThemeSelection,
  DEFAULT_THEME,
  DEFAULT_THEME_KEY,
  THEME_MESSAGE,
  selectionsEqual,
} from './themeState';

/**
 * Caches the host UI theme the parent relays over postMessage and exposes it to
 * app code (through the bundler, via the SDK's getHostTheme / onHostThemeChange
 * / useHostTheme). Mirrors `AuthService`.
 *
 * Two access patterns, mirroring the SDK surface:
 *  - `getTheme()` — a pollable snapshot of the latest known theme.
 *  - `getSelection()` / `onSelectionChange(listener)` — the same for the whole
 *    selection: which theme, which of its modes, and the polarity.
 *  - `onChange(listener)` — fires on every change and, BehaviorSubject-style,
 *    immediately replays the current value to a new listener so late
 *    subscribers (app code boots after the iframe registers) don't miss it.
 *
 * Instantiated as early as possible (in the `SandpackInstance` constructor) so a
 * `theme` message that arrives before the bundler exists is still captured.
 */
export class ThemeService {
  private selection: HostThemeSelection = {
    theme: DEFAULT_THEME,
    themeKey: DEFAULT_THEME_KEY,
    modeId: DEFAULT_THEME,
  };
  private changeEmitter = new Emitter<HostTheme>();
  private selectionEmitter = new Emitter<HostThemeSelection>();

  constructor(messageBus: IFrameParentMessageBus) {
    messageBus.onMessage((msg: any) => {
      if (msg && msg.type === THEME_MESSAGE && (msg.theme === 'light' || msg.theme === 'dark')) {
        // A host that predates the widened push sends only the polarity. It has only the
        // built-in theme, whose mode ids are the polarities.
        this.setSelection({
          theme: msg.theme,
          themeKey: typeof msg.themeKey === 'string' ? msg.themeKey : DEFAULT_THEME_KEY,
          modeId: typeof msg.modeId === 'string' ? msg.modeId : msg.theme,
        });
      }
    });
  }

  private setSelection(next: HostThemeSelection): void {
    const prev = this.selection;
    if (selectionsEqual(prev, next)) {
      return;
    }
    this.selection = next;
    if (prev.theme !== next.theme) {
      this.changeEmitter.fire(next.theme);
    }
    this.selectionEmitter.fire(next);
  }

  /** Pollable snapshot of the current host theme polarity. */
  getTheme(): HostTheme {
    return this.selection.theme;
  }

  /** Pollable snapshot of the current host theme selection. */
  getSelection(): HostThemeSelection {
    return this.selection;
  }

  /**
   * Subscribe to polarity changes. The listener is invoked immediately with the
   * current theme, then again on every change. Returns a disposable.
   */
  onChange(listener: (theme: HostTheme) => void): IDisposable {
    const disposable = this.changeEmitter.event(listener);
    listener(this.selection.theme);
    return disposable;
  }

  /**
   * Subscribe to selection changes, a custom theme of the same polarity included.
   * Replays the current selection immediately, like {@link onChange}.
   */
  onSelectionChange(listener: (selection: HostThemeSelection) => void): IDisposable {
    const disposable = this.selectionEmitter.event(listener);
    listener(this.selection);
    return disposable;
  }
}
