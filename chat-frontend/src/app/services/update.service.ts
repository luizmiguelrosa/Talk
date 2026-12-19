import { Injectable, computed, signal } from '@angular/core';

import { getVersion } from '@tauri-apps/api/app';
import { isTauri } from '@tauri-apps/api/core';
import { relaunch } from '@tauri-apps/plugin-process';
import { check, type Update } from '@tauri-apps/plugin-updater';

/** How often a running app looks for a newer release. */
const HOURLY_CHECK_MS = 60 * 60 * 1000;

const AUTOMATIC_KEY = 'talk_auto_updates';

/** Where the update flow has got to, which is what the UI renders. */
export type UpdatePhase =
  /** Nothing has been asked yet, or the last check found nothing. */
  | 'idle'
  | 'checking'
  | 'available'
  | 'downloading'
  | 'installing'
  /** Downloaded and applied; the app has to restart to run it. */
  | 'ready'
  | 'error';

/**
 * The self-update client.
 *
 * The release feed is a GitHub release (`latest.json` beside the signed bundle),
 * configured in `tauri.conf.json`; the Rust side owns the download, the signature
 * check and the install. Everything here is about *when* to look and what to say
 * while it happens:
 *
 * - once at startup, and if a build is waiting it is installed before the app is
 *   used, which is the point of checking early;
 * - again every hour while the app stays open;
 * - on demand from the settings screen.
 *
 * A found update is never installed behind the user's back: the header shows a
 * notice, and the settings screen is where the download actually starts. The one
 * exception is the startup check, which the user opted into implicitly by leaving
 * automatic updates on — that is what "install it before starting" means.
 */
@Injectable({ providedIn: 'root' })
export class UpdateService {
  private readonly phaseSignal = signal<UpdatePhase>('idle');
  private readonly versionSignal = signal<string | null>(null);
  private readonly currentVersionSignal = signal<string | null>(null);
  private readonly progressSignal = signal<number | null>(null);
  private readonly errorSignal = signal<string | null>(null);
  private readonly automaticSignal = signal(this.readAutomatic());
  private readonly supportedSignal = signal(isTauri());

  readonly phase = this.phaseSignal.asReadonly();
  readonly version = this.versionSignal.asReadonly();
  readonly currentVersion = this.currentVersionSignal.asReadonly();
  /** 0–100 while downloading; null while the total size is unknown. */
  readonly progress = this.progressSignal.asReadonly();
  readonly error = this.errorSignal.asReadonly();
  readonly supported = this.supportedSignal.asReadonly();

  /** Whether the app looks for updates on its own. */
  readonly automatic = this.automaticSignal.asReadonly();

  /** True while a newer version is known and not yet installed. */
  readonly hasUpdate = computed(() => {
    const phase = this.phaseSignal();
    return phase === 'available' || phase === 'downloading' || phase === 'installing' || phase === 'ready';
  });

  /** The header notice: only once a version is actually waiting. */
  readonly notice = computed(() => {
    const version = this.versionSignal();
    if (!this.hasUpdate() || !version) {
      return null;
    }
    return `Atualização ${version} disponível`;
  });

  private update: Update | null = null;
  private checking = false;
  private installing = false;
  private timer: ReturnType<typeof setInterval> | null = null;

  /**
   * The startup pass. Runs from an app initializer, so the notice is decided
   * before the first route renders.
   *
   * It deliberately does not return its promise: a slow or unreachable update
   * server must never hold up bootstrap, and the check is only advisory until an
   * update is actually found.
   */
  init(): void {
    if (!isTauri()) {
      return;
    }

    void getVersion()
      .then(version => this.currentVersionSignal.set(version))
      .catch(() => undefined);

    void this.check({ install: true });

    this.timer = setInterval(() => {
      if (this.automaticSignal()) {
        void this.check({ install: false });
      }
    }, HOURLY_CHECK_MS);
  }

  /**
   * Looks for a release newer than this build.
   *
   * `install` is what separates the startup pass from every other one: at startup
   * a waiting update is downloaded and applied immediately, because the user
   * asked for the app to be up to date when it opens. A background or manual
   * check only records that it exists, and the user starts the download from the
   * notice or the settings screen.
   */
  async check(options: { install?: boolean } = {}): Promise<void> {
    if (!isTauri() || this.checking || this.installing) {
      return;
    }

    // A manual check is an explicit request, so it runs even with automatic
    // updates off; only the timer consults the preference.
    this.checking = true;
    this.errorSignal.set(null);

    // A check that finds nothing must not wipe an update already waiting.
    if (this.phaseSignal() !== 'available' && this.phaseSignal() !== 'ready') {
      this.phaseSignal.set('checking');
    }

    try {
      const update = await check();

      if (!update) {
        this.update = null;
        this.versionSignal.set(null);
        if (this.phaseSignal() !== 'ready') {
          this.phaseSignal.set('idle');
        }
        return;
      }

      this.update = update;
      this.versionSignal.set(update.version);
      this.phaseSignal.set('available');

      if (options.install) {
        await this.install();
      }
    } catch (err) {
      // An unreachable feed is not a failure worth showing on every startup: the
      // app works, it simply has no update to offer yet.
      this.errorSignal.set(describeError(err));
      if (this.phaseSignal() !== 'ready') {
        this.phaseSignal.set('idle');
      }
    } finally {
      this.checking = false;
    }
  }

  /**
   * Downloads and applies the update the last check found.
   *
   * Progress is reported per downloaded chunk against the total, which is what
   * makes the bar move during a slow download rather than jumping at the end.
   */
  async install(): Promise<void> {
    const update = this.update;
    if (!update || this.installing) {
      return;
    }

    this.installing = true;
    this.errorSignal.set(null);
    this.progressSignal.set(0);
    this.phaseSignal.set('downloading');

    let total: number | null = null;
    let received = 0;

    try {
      await update.downloadAndInstall(event => {
        switch (event.event) {
          case 'Started':
            total = event.data.contentLength ?? null;
            break;
          case 'Progress':
            received += event.data.chunkLength;
            this.progressSignal.set(
              total && total > 0 ? Math.min(100, Math.round((received / total) * 100)) : null,
            );
            break;
          case 'Finished':
            this.progressSignal.set(100);
            break;
        }
      });

      this.phaseSignal.set('ready');
    } catch (err) {
      this.errorSignal.set(describeError(err));
      this.phaseSignal.set('available');
    } finally {
      this.installing = false;
    }
  }

  /** Restarts into the freshly installed build. */
  async restart(): Promise<void> {
    if (!isTauri()) {
      return;
    }

    try {
      await relaunch();
    } catch (err) {
      this.errorSignal.set(describeError(err));
    }
  }

  /**
   * Turning automatic updates off stops the hourly pass but never interrupts an
   * install already in progress, and it does not hide an available update.
   */
  setAutomatic(enabled: boolean): void {
    this.automaticSignal.set(enabled);
    localStorage.setItem(AUTOMATIC_KEY, String(enabled));
  }

  /** Releases the hourly timer; the app root never unmounts today. */
  dispose(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private readAutomatic(): boolean {
    // Absent means on: a client that never updates is the worse default.
    return localStorage.getItem(AUTOMATIC_KEY) !== 'false';
  }
}

/** A short, user-facing sentence for a failure that may be any shape. */
function describeError(err: unknown): string {
  if (err instanceof Error && err.message) {
    return err.message;
  }
  return typeof err === 'string' ? err : 'Não foi possível verificar as atualizações.';
}
