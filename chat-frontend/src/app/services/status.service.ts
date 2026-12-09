import { Injectable, computed, effect, inject, signal } from '@angular/core';

import { isTauri } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';

import { WebSocketService } from './websocket.service';

/** How long without mouse or keyboard input before the user reads as away. */
const IDLE_TIMEOUT_MS = 2 * 60 * 1000;
/** Activity is sampled at this interval, not on every pointer move. */
const ACTIVITY_THROTTLE_MS = 1000;
/** How often the idle clock is checked while the window stays open. */
const IDLE_CHECK_MS = 15 * 1000;

/**
 * The user's status, persisted so a restart keeps the choice — the same reason
 * the theme and backend address are stored. The value is also announced over the
 * chat socket, so other clients can colour the user's presence dot.
 *
 * Two layers are kept apart: `current` is the choice the user made, while
 * `status` is what peers should see. The screen being locked, the window losing
 * focus, or the machine going untouched flips the visible status to "away"
 * without overwriting the choice, so coming back restores "online"
 * automatically. Do Not Disturb is a sticky override: it is never replaced by
 * the idle detector, in either direction.
 */
@Injectable({ providedIn: 'root' })
export class StatusService {
  private static readonly STORAGE_KEY = 'talk_status';

  private readonly socket = inject(WebSocketService);

  private readonly current = signal<UserStatus>(this.read());
  private readonly idle = signal(false);

  /** The status as peers see it: the choice, with idle folded in. */
  readonly status = computed<UserStatus>(() => {
    const base = this.current();
    // Do Not Disturb outranks presence: it is an explicit instruction, and an
    // idle transition must not quietly replace it.
    if (base === 'dnd') {
      return 'dnd';
    }
    return this.idle() ? 'away' : base;
  });

  /** True while the user has chosen Do Not Disturb, which mutes notifications. */
  readonly isDnd = computed(() => this.status() === 'dnd');

  private lastActivity = Date.now();
  private detectionStarted = false;
  private idleTimer: ReturnType<typeof setInterval> | null = null;

  constructor() {
    // Announce the visible status whenever it changes, and again when the
    // socket reconnects, so peers learn the current state without waiting for
    // the user to touch the menu.
    effect(() => {
      const status = this.status();
      if (this.socket.connected()) {
        this.socket.sendStatus(status);
      }
    });
  }

  /** Choosing a status is an explicit action, so it also resets the idle clock. */
  setStatus(status: UserStatus): void {
    this.current.set(status);
    this.idle.set(false);
    this.lastActivity = Date.now();
    localStorage.setItem(StatusService.STORAGE_KEY, status);
  }

  /**
   * Starts the availability detector.
   *
   * Away is reached three ways, and "online" is restored by any of them ending:
   *
   * - the document reports itself hidden, which is what a locked screen or a
   *   hidden window does on this platform;
   * - the window loses focus, because the user has moved to another application
   *   and is no longer looking at this one;
   * - two minutes pass without mouse or keyboard input, which covers a machine
   *   left alone while the window is still in front.
   *
   * Minimizing is deliberately excluded from the focus rule. Every other window
   * already makes this one blur, and treating that as away reported the user as
   * absent while they were still working in another app — but a minimized window
   * is a different statement: the user put this app away. So blur marks away
   * only while the window is still visible, which is checked through the Tauri
   * window API where it exists and skipped in a plain browser tab.
   */
  startIdleDetection(): void {
    if (this.detectionStarted || typeof window === 'undefined') {
      return;
    }
    this.detectionStarted = true;

    const markActive = () => this.markActive();
    const throttledActive = () => {
      if (Date.now() - this.lastActivity >= ACTIVITY_THROTTLE_MS) {
        this.markActive();
      }
    };

    window.addEventListener('mousemove', throttledActive, { passive: true });
    window.addEventListener('mousedown', markActive, { passive: true });
    window.addEventListener('keydown', markActive, { passive: true });
    window.addEventListener('wheel', throttledActive, { passive: true });
    window.addEventListener('touchstart', markActive, { passive: true });

    // A locked screen and a hidden window both report the document as hidden on
    // this platform, which is the closest portable signal to a lock event.
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        this.markAway();
      } else {
        this.markActive();
      }
    });

    this.watchWindowFocus();

    this.idleTimer = setInterval(() => {
      if (Date.now() - this.lastActivity >= IDLE_TIMEOUT_MS) {
        this.markAway();
      }
    }, IDLE_CHECK_MS);
  }

  /**
   * Window focus is the "is the user on the machine" signal. Coming back is
   * always activity. Leaving is only away while the window is not minimized:
   * a minimized window means the app was put away, which the visibility path
   * already covers, and treating ordinary blur as away made the dot flicker
   * every time the user glanced at another window.
   */
  private watchWindowFocus(): void {
    window.addEventListener('focus', () => this.markActive());

    window.addEventListener('blur', () => {
      if (!isTauri()) {
        // A browser tab reports blur whenever the developer switches windows,
        // and has no way to tell that from minimizing, so the idle clock is the
        // only signal there.
        return;
      }

      void this.isWindowMinimized().then(minimized => {
        if (!minimized) {
          this.markAway();
        }
      });
    });
  }

  private async isWindowMinimized(): Promise<boolean> {
    try {
      return await getCurrentWindow().isMinimized();
    } catch {
      // The API is absent outside the shell or was denied; treating the window
      // as visible keeps the focus rule working.
      return false;
    }
  }

  private markActive(): void {
    this.lastActivity = Date.now();
    if (this.idle()) {
      this.idle.set(false);
    }
  }

  private markAway(): void {
    if (!this.idle()) {
      this.idle.set(true);
    }
  }

  private read(): UserStatus {
    const stored = localStorage.getItem(StatusService.STORAGE_KEY);
    return stored === 'away' || stored === 'dnd' || stored === 'online' ? stored : 'online';
  }
}