import { Injectable, computed, effect, inject, signal } from '@angular/core';

import { invoke, isTauri } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';

import { WebSocketService } from './websocket.service';

/** How long without keyboard or mouse input before the user reads as away. */
const IDLE_TIMEOUT_SECONDS = 5 * 60;
/** How often the OS idle clock is read. */
const IDLE_POLL_MS = 15 * 1000;

/** Emitted by the Rust shell when the session locks (`true`) or unlocks (`false`). */
const SESSION_LOCK_EVENT = 'talk://session-lock';

/**
 * The user's status, persisted so a restart keeps the choice — the same reason
 * the theme and backend address are stored. The value is also announced over the
 * chat socket, so other clients can colour the user's presence dot.
 *
 * Two layers are kept apart: `current` is the choice the user made, while
 * `status` is what peers should see. Inactivity flips the visible status to
 * "away" without overwriting the choice, so coming back restores "online"
 * automatically. Do Not Disturb is a sticky override: it is never replaced by
 * the idle detector, in either direction.
 *
 * Both signals come from the OS, not from this window:
 *
 * - `GetLastInputInfo`, through `get_idle_seconds`, counts the time since the
 *   last keyboard or mouse input *anywhere on the machine*. Listening to the
 *   webview's own events was the previous approach and it only saw input while
 *   the app had focus, so a user working in another application read as away.
 * - The session notification reports a locked screen as its own event instead of
 *   being inferred from a hidden document, because a minimized window reports
 *   hidden too and putting the app away is not the same statement as leaving the
 *   desk.
 */
@Injectable({ providedIn: 'root' })
export class StatusService {
  private static readonly STORAGE_KEY = 'talk_status';

  private readonly socket = inject(WebSocketService);

  private readonly current = signal<UserStatus>(this.read());
  private readonly idle = signal(false);
  private readonly locked = signal(false);

  /** The status as peers see it: the choice, with idle and lock folded in. */
  readonly status = computed<UserStatus>(() => {
    const base = this.current();
    // Do Not Disturb outranks presence: it is an explicit instruction, and an
    // idle transition must not quietly replace it.
    if (base === 'dnd') {
      return 'dnd';
    }
    return this.idle() || this.locked() ? 'away' : base;
  });

  /** True while the user has chosen Do Not Disturb, which mutes notifications. */
  readonly isDnd = computed(() => this.status() === 'dnd');

  private detectionStarted = false;
  private idleTimer: ReturnType<typeof setInterval> | null = null;
  private unlistenLock: UnlistenFn | null = null;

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

  /** Choosing a status is an explicit action, so it also clears the idle state. */
  setStatus(status: UserStatus): void {
    this.current.set(status);
    this.idle.set(false);
    localStorage.setItem(StatusService.STORAGE_KEY, status);
  }

  /**
   * Starts the availability detector.
   *
   * Outside the desktop shell there is no OS reading to ask for, so the browser
   * development path keeps the in-window activity clock as a fallback. It is
   * deliberately not used inside the shell: there, the OS reading is strictly
   * better and having both would let the weaker one win.
   */
  startIdleDetection(): void {
    if (this.detectionStarted || typeof window === 'undefined') {
      return;
    }
    this.detectionStarted = true;

    if (!isTauri()) {
      this.startBrowserFallback();
      return;
    }

    void this.listenForLock();

    this.idleTimer = setInterval(() => void this.pollIdle(), IDLE_POLL_MS);
    void this.pollIdle();
  }

  /**
   * The OS idle clock. A failed or unavailable call leaves the last known state
   * alone rather than guessing, so a platform without the API never flickers the
   * user to away.
   */
  private async pollIdle(): Promise<void> {
    try {
      const seconds = await invoke<number | null>('get_idle_seconds');
      if (seconds === null) {
        return;
      }

      this.idle.set(seconds >= IDLE_TIMEOUT_SECONDS);
    } catch {
      // The command is registered by the shell; if it is missing, presence falls
      // back to whatever was last known.
    }
  }

  /**
   * Lock and unlock come from the session notification the shell registers. The
   * lock immediately marks away; the unlock is activity, and the next idle poll
   * confirms the user is back rather than reporting a stale reading.
   */
  private async listenForLock(): Promise<void> {
    try {
      this.unlistenLock = await listen<boolean>(SESSION_LOCK_EVENT, event => {
        this.locked.set(event.payload);
        if (!event.payload) {
          void this.pollIdle();
        }
      });
    } catch (err) {
      console.error('StatusService: could not watch the session lock state', err);
    }
  }

  /**
   * Browser fallback: the old in-window behavior. Kept because `npm start` runs
   * the client in a tab with no Tauri IPC, and presence would otherwise never
   * leave "online" there.
   */
  private startBrowserFallback(): void {
    let lastActivity = Date.now();

    const markActive = () => {
      lastActivity = Date.now();
      this.idle.set(false);
    };

    window.addEventListener('mousemove', markActive, { passive: true });
    window.addEventListener('mousedown', markActive, { passive: true });
    window.addEventListener('keydown', markActive, { passive: true });
    window.addEventListener('wheel', markActive, { passive: true });
    window.addEventListener('touchstart', markActive, { passive: true });

    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        this.idle.set(true);
      } else {
        markActive();
      }
    });

    this.idleTimer = setInterval(() => {
      if (Date.now() - lastActivity >= IDLE_TIMEOUT_SECONDS * 1000) {
        this.idle.set(true);
      }
    }, IDLE_POLL_MS);
  }

  /** Releases the OS listener and the poll; the app root never unmounts today. */
  stopIdleDetection(): void {
    if (this.idleTimer !== null) {
      clearInterval(this.idleTimer);
      this.idleTimer = null;
    }

    void this.unlistenLock?.();
    this.unlistenLock = null;
    this.detectionStarted = false;
  }

  private read(): UserStatus {
    const stored = localStorage.getItem(StatusService.STORAGE_KEY);
    return stored === 'away' || stored === 'dnd' || stored === 'online' ? stored : 'online';
  }
}
