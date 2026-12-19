import { Injectable, inject, signal } from '@angular/core';
import { Router } from '@angular/router';

import { invoke, isTauri } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { disable, enable, isEnabled } from '@tauri-apps/plugin-autostart';

import { AuthService } from './auth.service';
import { StatusService } from './status.service';
import { WebSocketService } from './websocket.service';

/** Whether the app should show a taskbar button or live only in the tray. */
export type TrayMode = 'taskbar' | 'tray';

const ENABLED_KEY = 'talk_autostart_enabled';
const TRAY_MODE_KEY = 'talk_autostart_mode';

/** Events the tray menu emits; see `src-tauri/src/tray.rs`. */
const TRAY_STATUS_EVENT = 'talk://tray-status';
const TRAY_DISCONNECT_EVENT = 'talk://tray-disconnect';

/**
 * The "open at startup" preference and the tray the hidden-icons area needs.
 *
 * Two pieces of state are kept apart on purpose. Whether the app is registered
 * to start with the OS is real state owned by the platform — the plugin reads it
 * back, so the switch reflects a change made outside the app too — while the
 * taskbar-or-tray choice belongs to this app alone and is only persisted here.
 * Keeping the first honest is why the switch re-reads it rather than trusting
 * what was written last.
 *
 * Inside the shell the tray menu's entries arrive as events and are applied
 * here: the menu is built in Rust, which has no access to the session or the
 * status the user picked.
 */
@Injectable({ providedIn: 'root' })
export class AutostartService {
  private readonly status = inject(StatusService);
  private readonly socket = inject(WebSocketService);
  private readonly auth = inject(AuthService);
  private readonly router = inject(Router);

  private readonly enabledSignal = signal(false);
  private readonly modeSignal = signal<TrayMode>(this.readMode());

  /** Whether the platform has the app registered to start with the OS. */
  readonly enabled = this.enabledSignal.asReadonly();

  /** Taskbar or hidden icons, when autostart is on. */
  readonly mode = this.modeSignal.asReadonly();

  /** The tray menu is only reachable where there is a native shell to host it. */
  readonly available = isTauri();

  private unlisten: UnlistenFn[] = [];

  /**
   * Reads the real autostart state and subscribes to the tray menu.
   *
   * Runs as an app initializer so the settings switch shows the truth on first
   * paint instead of the last value this app happened to write.
   */
  init(): Promise<void> {
    if (!isTauri()) {
      return Promise.resolve();
    }

    void this.listenForTray();
    void this.applyTrayMode(this.modeSignal());

    return isEnabled()
      .then(enabled => {
        this.enabledSignal.set(enabled);
        // The platform is the authority; the stored copy only exists so a plain
        // browser tab can still show something.
        localStorage.setItem(ENABLED_KEY, String(enabled));
      })
      .catch(() => {
        // A denied or unsupported call leaves the stored value in place.
        this.enabledSignal.set(localStorage.getItem(ENABLED_KEY) === 'true');
      });
  }

  /** Turns the OS startup entry on or off. */
  async setEnabled(enabled: boolean): Promise<void> {
    this.enabledSignal.set(enabled);
    localStorage.setItem(ENABLED_KEY, String(enabled));

    if (!isTauri()) {
      return;
    }

    try {
      await (enabled ? enable() : disable());
    } catch (err) {
      // The write failed, so the switch has to go back to the real state rather
      // than claim a change that did not happen.
      console.error('AutostartService: could not change the startup entry', err);
      await this.refresh();
    }
  }

  /** Persists the taskbar-or-tray choice and applies it to the live window. */
  setMode(mode: TrayMode): void {
    this.modeSignal.set(mode);
    localStorage.setItem(TRAY_MODE_KEY, mode);
    void this.applyTrayMode(mode);
  }

  /**
   * Moves the window between the taskbar and the hidden-icons area.
   *
   * Applied to the live window rather than only at launch, so switching the
   * option takes effect without a restart. A failure is logged and not retried:
   * the setting still persists, and the next launch applies it again.
   */
  private async applyTrayMode(mode: TrayMode): Promise<void> {
    if (!isTauri()) {
      return;
    }

    try {
      await invoke('set_tray_mode', { trayOnly: mode === 'tray' });
    } catch (err) {
      console.error('AutostartService: could not change the taskbar visibility', err);
    }
  }

  /** Re-reads the platform state after a failed write. */
  private async refresh(): Promise<void> {
    try {
      const enabled = await isEnabled();
      this.enabledSignal.set(enabled);
      localStorage.setItem(ENABLED_KEY, String(enabled));
    } catch {
      // Nothing else to try; the local flag already reflects the last known value.
    }
  }

  /**
   * Applies the tray menu's own entries. The menu is native, so a choice made
   * there has to travel as an event and land in the same services the in-app
   * menu drives.
   */
  private async listenForTray(): Promise<void> {
    try {
      this.unlisten.push(
        await listen<string>(TRAY_STATUS_EVENT, event => {
          const value = event.payload;
          if (value === 'online' || value === 'away' || value === 'dnd') {
            this.status.setStatus(value);
          }
        }),
      );

      this.unlisten.push(
        await listen(TRAY_DISCONNECT_EVENT, () => this.disconnect()),
      );
    } catch (err) {
      console.error('AutostartService: could not listen to the tray menu', err);
    }
  }

  /**
   * Ends the session the way the account menu's "Sair" does: the socket goes
   * down with the session, the stored tokens are cleared, and the window lands on
   * the login screen.
   *
   * Duplicated rather than delegated to the header component: the tray can be
   * reached with no view mounted — the window may be hidden in the tray — so the
   * teardown cannot live in a component. The navigation is the part that matters
   * here: clearing the session while leaving the chat on screen would show a
   * disconnected app the user cannot use.
   */
  private disconnect(): void {
    this.socket.disconnect();
    this.auth.logout();
    void this.router.navigate(['/login']);
  }

  /**
   * Hides the window, which is what "open in the hidden icons area" means once
   * the user closes it. Falls back to doing nothing outside the shell, where the
   * window controls belong to the browser.
   */
  async hideWindow(): Promise<void> {
    if (!isTauri()) {
      return;
    }

    try {
      await invoke('hide_to_tray');
    } catch (err) {
      console.error('AutostartService: could not hide the window', err);
    }
  }

  private readMode(): TrayMode {
    return localStorage.getItem(TRAY_MODE_KEY) === 'tray' ? 'tray' : 'taskbar';
  }
}
