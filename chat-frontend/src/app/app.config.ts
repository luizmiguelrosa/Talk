import { provideZard } from '@/shared/core/provider/providezard';
import {
  ApplicationConfig,
  inject,
  provideAppInitializer,
  provideBrowserGlobalErrorListeners,
} from "@angular/core";
import { provideHttpClient, withInterceptors } from "@angular/common/http";
import { provideRouter } from "@angular/router";

import { routes } from "./app.routes";
import { provideNgGlyphsConfig } from '@ng-icons/core';

import { authInterceptor } from './interceptors/auth.interceptor';
import { ApiConfigService } from './services/api-config.service';
import { AutostartService } from './services/autostart.service';
import { ImageCacheService } from './services/image-cache.service';
import { StartupService } from './services/startup.service';
import { ThemeService } from './services/theme.service';
import { UpdateService } from './services/update.service';

export const appConfig: ApplicationConfig = {
  providers: [provideBrowserGlobalErrorListeners(), provideRouter(routes),
    provideHttpClient(withInterceptors([authInterceptor])), provideZard(), provideNgGlyphsConfig({
      size: 16
    }),
    // The backend address has to be settled before the first request leaves, and
    // resolving it crosses the Tauri IPC boundary, so bootstrap waits on it.
    provideAppInitializer(() => inject(ApiConfigService).init()),
    // Likewise for the theme: applying it after the first paint would flash the
    // light palette at a user who chose dark.
    provideAppInitializer(() => inject(ThemeService).init()),
    // The startup preference is read before the first navigation so the guard can
    // restore the last conversation or fall back to the home screen.
    provideAppInitializer(() => inject(StartupService).init()),
    // Expired images are swept in the background. The initializer deliberately
    // does not return the promise, so bootstrap is never held up by the sweep.
    provideAppInitializer(() => inject(ImageCacheService).scheduleCleanup()),
    // The OS startup entry is read from the platform rather than from storage, so
    // the settings switch reflects a change made outside the app too. Subscribing
    // to the tray menu also happens here, before any message can arrive.
    provideAppInitializer(() => inject(AutostartService).init()),
    // The update check is kick-off-and-forget for the same reason the cache sweep
    // is: an unreachable feed must not hold up the window. A found update is
    // installed before the app is used, which is the startup half of the flow.
    provideAppInitializer(() => inject(UpdateService).init()),
  ],
};
