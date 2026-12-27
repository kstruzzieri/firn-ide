import { Browser, Clipboard, Events, Window } from '@wailsio/runtime';
import { registerEvent } from './runtime-helpers';

// v2-shaped runtime surface backed by the v3 runtime. Consumers are
// untouched by the migration; only this file knows @wailsio/runtime.
//
// Window.SetTitle and Browser.OpenURL return Promise<void> in v3, but the
// exported signatures stay void (spec S5) so callers are unchanged. A
// rejected promise is caught here and logged instead of becoming an
// unhandled rejection. WindowRaise follows the same rule.

// Generated binding functions return CancellablePromise, so tests need the
// class to build doubles. Re-exported here (value + type) so they get it
// without importing @wailsio/runtime themselves.
export { CancellablePromise } from '@wailsio/runtime';

export function EventsOn<T>(name: string, cb: (data: T) => void): () => void {
  return registerEvent(Events, name, cb);
}

export function WindowSetTitle(title: string): void {
  Window.SetTitle(title).catch((err: unknown) => {
    console.warn('WindowSetTitle failed:', err);
  });
}

/**
 * Bring this window in front of the user: a question or a notice in a
 * minimised or covered window reaches nobody. A window the user is already in
 * needs nothing and is not touched. The runtime's UnMinimise does nothing to a
 * window that is not minimised, so a maximised one keeps its size.
 *
 * Known gap: a window manager set to focus the window under the pointer
 * without raising it can leave a focused window partly covered, and that
 * window is not raised.
 */
export function WindowRaise(): void {
  if (document.hasFocus()) return;
  Window.UnMinimise()
    .then(() => Window.Show())
    .then(() => Window.Focus())
    .catch((err: unknown) => {
      console.warn('WindowRaise failed:', err);
    });
}

export function BrowserOpenURL(url: string): void {
  Browser.OpenURL(url).catch((err: unknown) => {
    console.warn('BrowserOpenURL failed:', err);
  });
}

export function ClipboardSetText(text: string): Promise<void> {
  return Clipboard.SetText(text);
}
