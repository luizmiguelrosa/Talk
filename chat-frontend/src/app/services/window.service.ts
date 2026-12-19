import { Injectable, signal } from '@angular/core';

import { isTauri } from '@tauri-apps/api/core';
import { LogicalSize } from '@tauri-apps/api/dpi';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { UserAttentionType, getCurrentWindow } from '@tauri-apps/api/window';

type WindowSize = { width: number; height: number };

/**
 * The auth screens are a centred form, so the window is pinned to one size and
 * refuses to be resized or maximized — a login form stretched across a 4K
 * display is not the same screen. The app takes the whole display instead.
 */
const AUTH_SIZE = { width: 480, height: 720 } satisfies WindowSize;

/**
 * Minimum dimensions for the app view to ensure the chat interface remains usable.
 */
const MIN_APP_SIZE = { width: 800, height: 600 } satisfies WindowSize;

type SizeMode = 'auth' | 'app';

/** Emitted by the Rust shell between `WM_ENTERSIZEMOVE` and `WM_EXITSIZEMOVE`. */
const RESIZE_START_EVENT = 'talk://resize-start';
const RESIZE_END_EVENT = 'talk://resize-end';

/**
 * How long after the last resize event the settled-size work runs. Long enough
 * that a continuous drag produces none of it, short enough that a snap or a
 * keyboard resize is corrected before the user notices.
 */
const RESIZE_SETTLE_MS = 120;

@Injectable({ providedIn: 'root' })
export class WindowService {
  // `getCurrentWindow` is only meaningful inside the Tauri shell; in a plain
  // browser the IPC calls below would reject.
  private readonly appWindow = isTauri() ? getCurrentWindow() : null;
  private current: SizeMode | null = null;

  /** Drives the restore/maximize icon in the title bar. */
  readonly maximized = signal(false);

  /**
   * True for exactly as long as the user is dragging a window edge, driven by
   * the OS rather than by resize events.
   *
   * A drag emits one resize per frame, and the chat layout is expensive enough
   * that repainting it at that rate is what made dragging feel heavy and show
   * torn frames. `WM_ENTERSIZEMOVE`/`WM_EXITSIZEMOVE` bracket the drag itself,
   * so the app can drop its transitions, shadows and backdrop blur for exactly
   * that window and restore them the moment the mouse is released — no debounce
   * guess, and no effect on a programmatic resize.
   */
  readonly resizing = signal(false);

  readonly isMaximized = this.maximized.asReadonly();

  private unlistenResize: UnlistenFn[] = [];
  private watchingResize = false;
  /** Pending coalesced resize-settle, so a burst of events costs one pass. */
  private settleTimer: ReturnType<typeof setTimeout> | null = null;

  async applyRoute(url: string): Promise<void> {
    if (!this.appWindow) {
      return;
    }

    const mode: SizeMode = this.isAuthRoute(url) ? 'auth' : 'app';
    if (mode === this.current) {
      return;
    }
    this.current = mode;

    try {
      if (mode === 'app') {
        await this.applyAppSize();
      } else {
        await this.applyAuthSize();
      }
    } catch (err) {
      console.error('WindowService: could not resize the window', err);
    }
  }

  async minimize(): Promise<void> {
    await this.run(() => this.appWindow!.minimize());
  }

  async toggleMaximize(): Promise<void> {
    await this.run(async () => {
      const appWindow = this.appWindow!;
      const wasMaximized = await appWindow.isMaximized();

      // tao's `setMinSize` re-applies the window's current inner size, and doing
      // that while maximized clears the maximized flag and drops the window back
      // to a full-size, non-maximized state. The floor is therefore only applied
      // while the window is restored: before maximizing, and again after
      // restoring — never while it is maximized.
      if (!wasMaximized) {
        await appWindow.setMinSize(new LogicalSize(MIN_APP_SIZE.width, MIN_APP_SIZE.height));
      }

      await appWindow.toggleMaximize();

      // A maximized window has no meaningful position, so centering only applies
      // once it comes back to a normal size. Without this, restoring lands on
      // whatever geometry Windows last remembered, which can be off-screen.
      const maximized = await appWindow.isMaximized();
      this.maximized.set(maximized);

      if (!maximized) {
        await appWindow.setMinSize(new LogicalSize(MIN_APP_SIZE.width, MIN_APP_SIZE.height));
        await this.enforceMinFloor();
        await appWindow.center();
      }
    });
  }

  async close(): Promise<void> {
    await this.run(() => this.appWindow!.close());
  }

  /**
   * Whether the app window is in front. Used by the notification rule: a message
   * for the conversation already on screen is not announced while the window is
   * focused, because the user is reading it as it arrives.
   *
   * Outside the Tauri shell there is no window API, so `document.hasFocus()` is
   * the equivalent signal — it reports the same thing for a browser tab.
   */
  async isFocused(): Promise<boolean> {
    if (!this.appWindow) {
      return typeof document !== 'undefined' && document.hasFocus();
    }

    try {
      return await this.appWindow.isFocused();
    } catch {
      // A denied capability or a destroyed window must not read as "focused", or
      // notifications would be suppressed for the wrong reason.
      return false;
    }
  }

  /**
   * Brings the window back in front, restoring it first when it is minimized.
   * Used when the user acts on a native notification, which is the only way to
   * reach the app while it is out of sight.
   */
  async focus(): Promise<void> {
    await this.run(async () => {
      const appWindow = this.appWindow!;

      if (await appWindow.isMinimized()) {
        await appWindow.unminimize();
      }

      await appWindow.show();
      await appWindow.setFocus();
    });
  }

  /**
   * Flashes the taskbar button so a message that arrived while the window was
   * in the background is noticed. `Critical` is what produces the native yellow
   * blink on Windows; it keeps flashing until the window is focused, which is
   * the point — the user is being asked to come back.
   */
  async requestAttention(): Promise<void> {
    await this.run(async () => {
      const appWindow = this.appWindow!;

      // A focused, visible window is left alone: the message is already on
      // screen, and a blink would only be noise. A minimized window is checked
      // explicitly: it must still flash even if the OS reports it as focused,
      // which is what made the blink appear only while the app was open.
      if ((await appWindow.isFocused()) && !(await appWindow.isMinimized())) {
        return;
      }

      await appWindow.requestUserAttention(UserAttentionType.Critical);
    });
  }

  private async applyAppSize(): Promise<void> {
    const appWindow = this.appWindow!;

    // The constraints have to be lifted before maximizing: a window pinned to a
    // 480px width cannot become maximized, and the call would be clamped instead.
    await appWindow.setMinSize(null);
    await appWindow.setMaxSize(null);
    await appWindow.setResizable(true);
    await appWindow.setMaximizable(true);

    // The floor is deliberately not set here. tao's `setMinSize` re-applies the
    // window's current inner size, so calling it while maximized clears the
    // maximized flag and drops the window back to a full-size, non-maximized
    // state — and pins the restored size to that full size, so restoring can
    // never shrink it again. The floor is applied by the restore paths instead
    // (`toggleMaximize` and `watchResize`), which only run while the window is
    // restored.
    await appWindow.maximize();
    this.maximized.set(true);
  }

  /**
   * Runs before the first route is applied. A window that opens maximized has no
   * meaningful position, so there is nothing to center; the per-route handlers
   * take it from here.
   */
  async applyStartup(): Promise<void> {
    if (!this.appWindow) {
      return;
    }

    await this.run(async () => {
      const maximized = await this.appWindow!.isMaximized();
      this.maximized.set(maximized);

      // Only center here. The app floor is left to `applyRoute`, which knows the
      // mode: setting the 800x600 floor while the window is still at the 480x720
      // auth size grows it, and the route handler then resizes it again — a
      // visible jump on every launch.
      if (!maximized) {
        await this.appWindow!.center();
      }

      this.watchResize();
      this.watchResizeMode();
    });
  }

  /**
   * Follows the OS drag events, which is what turns the cheap resize mode on and
   * off. Nothing here polls or debounces: the events are bracketed by the drag
   * itself, so a slow drag that produces no resize for a moment keeps the mode
   * on, and a maximize animation never triggers it.
   */
  private watchResizeMode(): void {
    if (!this.appWindow || this.watchingResize) {
      return;
    }
    this.watchingResize = true;

    void listen(RESIZE_START_EVENT, () => this.resizing.set(true))
      .then(unlisten => this.unlistenResize.push(unlisten))
      .catch(err => console.error('WindowService: could not watch resize start', err));

    void listen(RESIZE_END_EVENT, () => {
      this.resizing.set(false);
      // The floor is enforced once the drag is over rather than on every frame.
      // Growing the window mid-drag fights the pointer, which is what made a
      // resize toward the minimum stutter instead of stopping cleanly.
      void this.settleAfterResize();
    })
      .then(unlisten => this.unlistenResize.push(unlisten))
      .catch(err => console.error('WindowService: could not watch resize end', err));
  }

  /**
   * Re-applies the floor and the maximized state once a drag has finished. The
   * work is deferred to this point on purpose: it is the only moment the window
   * geometry is stable, so the correction cannot be overwritten by the next
   * frame of the same drag.
   */
  private async settleAfterResize(): Promise<void> {
    if (!this.appWindow || this.current !== 'app') {
      return;
    }

    try {
      const maximized = await this.appWindow.isMaximized();
      this.maximized.set(maximized);

      // A maximized window has no floor to enforce, and touching the min size
      // while maximized un-maximizes it.
      if (maximized) {
        return;
      }

      await this.appWindow.setMinSize(new LogicalSize(MIN_APP_SIZE.width, MIN_APP_SIZE.height));
      await this.enforceMinFloor();
    } catch (err) {
      console.error('WindowService: could not settle the window after a resize', err);
    }
  }

  /**
   * Paths that resize the window without a drag — Win+Down, a snap, restoring
   * from maximized by dragging the title bar. There is no `WM_ENTERSIZEMOVE` for
   * those, so this listener covers the maximized state and the floor.
   *
   * The handler is coalesced rather than run per event. A drag emits one resize
   * per frame, and each pass here crosses the IPC boundary three times
   * (`isMaximized`, `scaleFactor`, `innerSize`) and can call `setSize`, which is
   * enough to show up as several percent of a core on its own. Since the only
   * thing this path has to catch is the *settled* size, it waits for the events
   * to stop instead of chasing each one; during a drag `settleAfterResize` does
   * the same work once, from the OS event that ends it.
   */
  private watchResize(): void {
    void this.appWindow!.onResized(() => {
      // Before the first route is applied there is no mode to size against and
      // the startup handoff is still settling; enforcing the floor here would
      // grow the window only to have it resized again.
      if (this.current === null) {
        return;
      }

      // A drag is bracketed by its own events, so this path stays out of it
      // entirely: `settleAfterResize` runs once when the drag ends.
      if (this.resizing()) {
        return;
      }

      if (this.settleTimer !== null) {
        clearTimeout(this.settleTimer);
      }
      this.settleTimer = setTimeout(() => {
        this.settleTimer = null;
        void this.applySettledSize();
      }, RESIZE_SETTLE_MS);
    });
  }

  /** The work `watchResize` defers until the OS has stopped resizing. */
  private async applySettledSize(): Promise<void> {
    if (!this.appWindow || this.current !== 'app') {
      return;
    }

    try {
      const maximized = await this.appWindow.isMaximized();
      const restored = maximized !== this.maximized();
      this.maximized.set(maximized);

      // In auth mode min and max are pinned to one size; touching the min here
      // would unpin the window. A maximized window has no floor to enforce.
      if (maximized) {
        return;
      }

      await this.appWindow.setMinSize(new LogicalSize(MIN_APP_SIZE.width, MIN_APP_SIZE.height));
      await this.enforceMinFloor();

      // Re-centering only makes sense when the window came back from maximized;
      // doing it on every resize would fight the user while they drag.
      if (restored) {
        await this.appWindow.center();
      }
    } catch (err) {
      console.error('WindowService: could not settle the window after a resize', err);
    }
  }

  private async applyAuthSize(): Promise<void> {
    const appWindow = this.appWindow!;
    const size = new LogicalSize(AUTH_SIZE.width, AUTH_SIZE.height);

    // Windows apply a restore asynchronously, so sizing the window immediately
    // after `unmaximize` loses the race and the OS puts the maximized geometry
    // back. Waiting for the resize to land first is what makes the size stick.
    if (await appWindow.isMaximized()) {
      await appWindow.unmaximize();
      await this.waitForResize();
    }

    // Pinning min and max to the same value is what actually holds the window at
    // one size. `resizable: false` only disables dragging the edge, which leaves
    // the OS free to restore whatever geometry it had before.
    await appWindow.setMinSize(size);
    await appWindow.setMaxSize(size);
    await appWindow.setResizable(false);
    await appWindow.setMaximizable(false);
    await appWindow.setSize(size);
    await appWindow.center();

    this.maximized.set(false);
  }

  /**
   * Grows the window back to the app floor when its current size sits under
   * it. `setMinSize` only constrains future interactive resizes — it never
   * corrects the geometry the OS just applied, which is what a restore from
   * maximized does on Windows.
   */
  private async enforceMinFloor(): Promise<void> {
    const appWindow = this.appWindow!;

    // `innerSize` is physical, while the floor is logical; the scale factor
    // converts between them.
    const scale = await appWindow.scaleFactor();
    const size = await appWindow.innerSize();
    const width = size.width / scale;
    const height = size.height / scale;

    if (width < MIN_APP_SIZE.width || height < MIN_APP_SIZE.height) {
      await appWindow.setSize(
        new LogicalSize(
          Math.max(width, MIN_APP_SIZE.width),
          Math.max(height, MIN_APP_SIZE.height),
        ),
      );
    }
  }

  /** Resolves on the window's next resize event, or after a short fallback. */
  private waitForResize(): Promise<void> {
    const appWindow = this.appWindow!;

    return new Promise(resolve => {
      const timer = setTimeout(finish, 150);

      function finish(): void {
        clearTimeout(timer);
        void unlisten?.();
        resolve();
      }

      let unlisten: (() => void) | undefined;

      void appWindow.onResized(() => finish()).then(fn => {
        unlisten = fn;
      });
    });
  }

  private async run(action: () => Promise<void>): Promise<void> {
    if (!this.appWindow) {
      return;
    }

    try {
      await action();
    } catch (err) {
      console.error('WindowService: window command failed', err);
    }
  }

  private isAuthRoute(url: string): boolean {
    const path = url.split('?')[0].split('#')[0];
    return path === '/' || path === '/login' || path === '/settings/server';
  }
}
