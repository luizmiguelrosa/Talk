import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { Injector } from '@angular/core';

import { NgIcon, provideIcons } from '@ng-icons/core';
import {
  lucideHardDrive,
  lucidePalette,
  lucideRefreshCw,
  lucideRocket,
  lucideSearch,
  lucideSearchX,
  lucideSettings,
  lucideTrash2,
  lucideUpload,
  lucideUserRound,
} from '@ng-icons/lucide';

import { ZardButtonComponent } from '@/shared/components/button';
import { injectDialogData } from '@/shared/components/dialog/dialog.service';
import { ZardEmptyComponent } from '@/shared/components/empty/empty.component';
import { ZardInputComponent } from '@/shared/components/input/input.component';
import { ZardInputGroupImports } from '@/shared/components/input-group';
import { ZardSwitchComponent } from '@/shared/components/switch';

import { CACHE_SOFT_LIMIT_BYTES, ImageCacheService } from '@/services/image-cache.service';
import { AutostartService } from '@/services/autostart.service';
import { UpdateService } from '@/services/update.service';

import {
  buildSettingsRegistry,
  type SettingCategory,
  type SettingControl,
  type SettingGroup,
} from '../settings-registry';

/**
 * What a caller can ask the settings dialog to open on. Absent, it lands on the
 * first category, which is what the account menu expects.
 */
export interface SettingsDialogData {
  categoryId?: string;
}

/**
 * Settings modal: categories on the left, the selected category's groups on the
 * right.
 *
 * Categories are a tree of groups, and the search walks that tree rather than a
 * flat list — a term can match a group label or a setting nested inside it, and
 * the category that owns it still has to surface. Searching therefore filters
 * the tree and jumps to the first category that still matches, rather than
 * leaving the right pane showing an unrelated category's settings.
 */
@Component({
  selector: 'app-settings-dialog',
  imports: [
    NgIcon,
    ZardButtonComponent,
    ZardEmptyComponent,
    ZardInputComponent,
    ZardInputGroupImports,
    ZardSwitchComponent,
  ],
  template: `
    <!-- The panel is sized against the viewport, not just the content, so a short
         or narrow window clamps it instead of pushing the footer off-screen. The
         dialog's own full-width, max-width-100%-minus-2rem classes already cap the
         width; this is what caps the height and lets the two panes scroll
         independently. -->
    <div class="flex h-[min(34rem,calc(100dvh-6rem))] w-full flex-col">
      <div class="flex items-center gap-2 border-b px-4 py-3">
        <ng-icon name="lucideSettings" class="size-4 text-muted-foreground" />
        <h2 class="text-base font-semibold">Configurações</h2>
      </div>

      <div class="flex min-h-0 flex-1">
        <!-- Categories -->
        <nav class="flex w-56 shrink-0 flex-col border-r" aria-label="Categorias de configuração">
          <div class="p-2">
            <z-input-group class="rounded-md">
              <div z-input-group-addon>
                <ng-icon name="lucideSearch" class="size-4" />
              </div>
              <input
                z-input
                type="search"
                placeholder="Buscar"
                aria-label="Buscar configurações"
                [value]="query()"
                (input)="onSearch($event)"
              />
            </z-input-group>
          </div>

          <div class="min-h-0 flex-1 overflow-auto p-2 pt-0">
            @if (visibleCategories().length === 0) {
              <p class="px-2 py-1 text-xs text-muted-foreground">Nenhuma categoria.</p>
            } @else {
              <ul class="flex flex-col gap-1">
                @for (category of visibleCategories(); track category.id) {
                  <li>
                    <button
                      type="button"
                      class="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm transition-colors hover:bg-accent hover:text-accent-foreground"
                      [class.bg-accent]="selectedId() === category.id"
                      [class.text-accent-foreground]="selectedId() === category.id"
                      [attr.aria-current]="selectedId() === category.id ? 'true' : null"
                      (click)="select(category)"
                    >
                      <ng-icon [name]="category.icon" class="size-4 shrink-0 text-muted-foreground" />
                      <span class="truncate">{{ category.label }}</span>
                    </button>
                  </li>
                }
              </ul>
            }
          </div>
        </nav>

        <!-- Settings of the selected category -->
        <div class="min-w-0 flex-1 overflow-auto p-4">
          @if (selected(); as category) {
            <!-- The category name is not repeated here: the left rail already shows
                 which one is selected, and the heading only pushed the first setting
                 down by a line. Group headings are dropped for the same reason — an
                 unbroken list of settings is what the pane is for, and the dialog's
                 search is what finds one. Group boundaries stay visible as the
                 dividers between settings. -->
            @for (group of visibleGroups(category); track group.id) {
              <div class="flex flex-col divide-y">
                @for (setting of visibleSettings(group); track setting.label) {
                    @if (setting.render === 'switch') {
                      <div class="flex items-center justify-between gap-4 py-3">
                        <div class="min-w-0 flex-1">
                          <p class="text-sm font-medium">{{ setting.label }}</p>
                          <p class="mt-0.5 text-xs text-muted-foreground">{{ setting.description }}</p>
                        </div>

                        <z-switch
                          [zChecked]="setting.read()"
                          [zId]="setting.label"
                          (zCheckedChange)="setting.write($event)"
                        />
                      </div>
                    } @else if (setting.render === 'choice') {
                      <div class="flex flex-col gap-3 py-3">
                        <div class="min-w-0">
                          <p class="text-sm font-medium" [class.text-muted-foreground]="!isEnabled(setting)">
                            {{ setting.label }}
                          </p>
                          <p class="mt-0.5 text-xs text-muted-foreground">{{ setting.description }}</p>
                          <!-- The reason stands in place of the description when the
                               control is unavailable, so the user is told what to
                               turn on instead of finding dead options. -->
                          @if (!isEnabled(setting) && disabledReason(setting); as reason) {
                            <p class="mt-1 text-xs text-muted-foreground italic">{{ reason }}</p>
                          }
                        </div>

                        <div
                          class="flex flex-col gap-2"
                          role="radiogroup"
                          [attr.aria-label]="setting.label"
                          [attr.aria-disabled]="!isEnabled(setting)"
                        >
                          @for (option of setting.options; track option.value) {
                            <button
                              type="button"
                              role="radio"
                              [attr.aria-checked]="setting.read() === option.value"
                              [disabled]="!isEnabled(setting)"
                              class="flex items-start gap-3 rounded-md border p-3 text-left transition-colors hover:bg-accent hover:text-accent-foreground disabled:pointer-events-none disabled:opacity-50"
                              [class.border-primary]="setting.read() === option.value"
                              [class.bg-accent]="setting.read() === option.value"
                              (click)="setting.write(option.value)"
                            >
                              <span
                                class="mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full border"
                                [class.border-primary]="setting.read() === option.value"
                              >
                                @if (setting.read() === option.value) {
                                  <span class="size-2 rounded-full bg-primary"></span>
                                }
                              </span>

                              <span class="min-w-0">
                                <span class="block text-sm font-medium">{{ option.label }}</span>
                                @if (option.description) {
                                  <span class="mt-0.5 block text-xs text-muted-foreground">{{ option.description }}</span>
                                }
                              </span>
                            </button>
                          }
                        </div>
                      </div>
                    } @else if (setting.render === 'cache') {
                      <div class="flex flex-col gap-3 py-3">
                        <div class="min-w-0">
                          <p class="text-sm font-medium">{{ setting.label }}</p>
                          <p class="mt-0.5 text-xs text-muted-foreground">{{ setting.description }}</p>
                        </div>

                        <div class="flex flex-col gap-1.5">
                          <div
                            class="h-2 w-full overflow-hidden rounded-full bg-muted"
                            role="progressbar"
                            aria-valuemin="0"
                            aria-valuemax="100"
                            [attr.aria-valuenow]="cachePercent()"
                          >
                            <div
                              class="h-full rounded-full bg-primary transition-[width] duration-300"
                              [style.width.%]="cachePercent()"
                            ></div>
                          </div>

                          <div class="flex items-center justify-between gap-2">
                            <span class="text-xs text-muted-foreground">{{ cacheUsageLabel() }}</span>
                            <button
                              z-button
                              zType="outline"
                              zSize="sm"
                              [zDisabled]="cacheBusy()"
                              (click)="clearCache()"
                            >
                              <ng-icon name="lucideTrash2" />
                              Limpar cache
                            </button>
                          </div>
                        </div>
                      </div>
                    } @else if (setting.render === 'updates') {
                      <!-- The version, the check action and the download progress
                           share one block: they describe a single fact — whether
                           this build is current — so splitting them across rows
                           would make the user read three places to answer one
                           question. -->
                      <div class="flex flex-col gap-3 py-3">
                        <div class="flex flex-wrap items-center justify-between gap-2">
                          <div class="min-w-0">
                            <p class="text-sm font-medium">{{ setting.label }}</p>
                            <p class="mt-0.5 text-xs text-muted-foreground">
                              @if (updates.currentVersion(); as current) {
                                Talk {{ current }}
                              } @else {
                                {{ setting.description }}
                              }
                            </p>
                          </div>

                          <button
                            z-button
                            zType="outline"
                            zSize="sm"
                            type="button"
                            [zDisabled]="updateBusy()"
                            (click)="checkForUpdates()"
                          >
                            <ng-icon
                              name="lucideRefreshCw"
                              [class.animate-spin]="updates.phase() === 'checking'"
                            />
                            {{ updates.phase() === 'checking' ? 'Verificando...' : 'Verificar atualizações' }}
                          </button>
                        </div>

                        @if (updates.phase() === 'available' || updates.phase() === 'downloading') {
                          <div class="flex flex-col gap-2 rounded-md border p-3">
                            <p class="text-sm">
                              Versão <span class="font-medium">{{ updates.version() }}</span> disponível.
                            </p>

                            @if (updates.phase() === 'downloading') {
                              <!-- An indeterminate bar is honest about not knowing
                                   the total size; a full-width bar that never moves
                                   would read as stalled. -->
                              <div
                                class="h-2 w-full overflow-hidden rounded-full bg-muted"
                                role="progressbar"
                                aria-valuemin="0"
                                aria-valuemax="100"
                                [attr.aria-valuenow]="updates.progress()"
                              >
                                @if (updates.progress(); as percent) {
                                  <div
                                    class="h-full rounded-full bg-primary transition-[width] duration-300"
                                    [style.width.%]="percent"
                                  ></div>
                                } @else {
                                  <div class="h-full w-1/3 animate-pulse rounded-full bg-primary"></div>
                                }
                              </div>
                            }

                            <div class="flex items-center justify-between gap-2">
                              <span class="text-xs text-muted-foreground">
                                @if (updates.phase() === 'downloading') {
                                  Baixando e instalando...
                                } @else {
                                  Você pode baixar e instalar agora.
                                }
                              </span>

                              <button
                                z-button
                                zSize="sm"
                                type="button"
                                [zDisabled]="updates.phase() === 'downloading'"
                                (click)="installUpdate()"
                              >
                                Instalar atualização
                              </button>
                            </div>
                          </div>
                        } @else if (updates.phase() === 'ready') {
                          <div class="flex flex-wrap items-center justify-between gap-2 rounded-md border p-3">
                            <p class="text-sm">Atualização instalada. Reinicie para usá-la.</p>
                            <button z-button zSize="sm" type="button" (click)="restartForUpdate()">
                              Reiniciar agora
                            </button>
                          </div>
                        } @else if (!updates.supported()) {
                          <p class="text-xs text-muted-foreground">
                            As atualizações estão disponíveis apenas no aplicativo instalado.
                          </p>
                        } @else if (updateChecked() && !updates.hasUpdate() && !updates.error()) {
                          <p class="text-xs text-muted-foreground">Você está na versão mais recente.</p>
                        }

                        @if (updates.error(); as errorMessage) {
                          <p class="text-xs text-destructive">{{ errorMessage }}</p>
                        }
                      </div>
                    } @else {
                      <div class="flex flex-col gap-3 py-3">
                        <div class="min-w-0">
                          <p class="text-sm font-medium">{{ setting.label }}</p>
                          <p class="mt-0.5 text-xs text-muted-foreground">{{ setting.description }}</p>
                        </div>

                        <div class="flex items-center gap-2">
                          <button
                            z-button
                            zType="outline"
                            zSize="sm"
                            [zDisabled]="uploading()"
                            (click)="picker.click()"
                          >
                            <ng-icon name="lucideUpload" />
                            Escolher imagem
                          </button>
                          <input
                            #picker
                            type="file"
                            class="hidden"
                            [accept]="setting.accept"
                            (change)="onFilePicked(setting, $event)"
                          />

                          @if (uploadMessage(); as message) {
                            <span
                              class="text-xs"
                              [class.text-destructive]="uploadFailed()"
                              [class.text-muted-foreground]="!uploadFailed()"
                            >
                              {{ message }}
                            </span>
                          }
                        </div>
                      </div>
                    }
                  }
              </div>
            }

            @if (countVisibleSettings(category) === 0) {
              <z-empty
                zIcon="lucideSearchX"
                zTitle="Nada encontrado"
                [zDescription]="'Nenhuma configuração corresponde a “' + query() + '”.'"
              />
            }
          } @else {
            <z-empty
              zIcon="lucideSettings"
              zTitle="Selecione uma categoria"
              zDescription="Escolha uma categoria à esquerda para ver suas configurações."
            />
          }
        </div>
      </div>
    </div>
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
  viewProviders: [
    provideIcons({
      lucideSettings,
      lucideSearch,
      lucideSearchX,
      lucidePalette,
      lucideRocket,
      lucideUserRound,
      lucideHardDrive,
      lucideUpload,
      lucideTrash2,
      lucideRefreshCw,
    }),
  ],
})
export class SettingsDialogComponent {
  private readonly categories = buildSettingsRegistry(inject(Injector));
  private readonly imageCache = inject(ImageCacheService);
  private readonly data = injectDialogData<SettingsDialogData | undefined>();

  protected readonly updates = inject(UpdateService);
  /** Read in the template so the placement control re-renders with the switch. */
  protected readonly autostart = inject(AutostartService);

  protected readonly query = signal('');
  protected readonly selectedId = signal<string | null>(null);

  protected readonly cacheBusy = signal(false);
  protected readonly uploading = signal(false);
  protected readonly uploadMessage = signal<string | null>(null);
  protected readonly uploadFailed = signal(false);

  /**
   * Whether the check button has been used this session. The "you are up to date"
   * line only appears after an explicit check, because an app that says so on
   * open would be claiming something it has not verified.
   */
  protected readonly updateChecked = signal(false);

  /** True while a check, download or install is in flight. */
  protected readonly updateBusy = computed(() => {
    const phase = this.updates.phase();
    return phase === 'checking' || phase === 'downloading' || phase === 'installing';
  });

  protected readonly selected = computed(
    () => this.categories.find(category => category.id === this.selectedId()) ?? null,
  );

  /** How full the usage bar is, against the soft ceiling. */
  protected readonly cachePercent = computed(() =>
    Math.min(100, Math.round((this.imageCache.usageBytes() / CACHE_SOFT_LIMIT_BYTES) * 100)),
  );

  protected readonly cacheUsageLabel = computed(
    () =>
      `${this.imageCache.formatBytes(this.imageCache.usageBytes())} de ${this.imageCache.formatBytes(
        CACHE_SOFT_LIMIT_BYTES,
      )}`,
  );

  /** Search narrows the tree; with no term the full set is shown. */
  protected readonly visibleCategories = computed(() => {
    const term = this.term();
    if (!term) {
      return this.categories;
    }

    return this.categories.filter(category => this.categoryMatches(category, term));
  });

  constructor() {
    this.selectedId.set(this.categories[0]?.id ?? null);

    // The usage figure is only meaningful once it has been measured; the dialog
    // is opened on demand, so this is where the sweep belongs.
    void this.imageCache.refreshUsage();

    // A caller can land the dialog on a specific category — the header's update
    // notice opens straight into "Atualizações" — because asking the user to
    // find the screen the notice is about is a needless second step.
    const initial = this.data?.categoryId;
    if (initial && this.categories.some(category => category.id === initial)) {
      this.selectedId.set(initial);
    }
  }

  protected select(category: SettingCategory): void {
    this.selectedId.set(category.id);
  }

  protected onSearch(event: Event): void {
    this.query.set((event.target as HTMLInputElement).value);

    // Land on the first category that still matches, so a search never leaves the
    // right pane showing an unrelated category's settings.
    const visible = this.visibleCategories();
    if (!visible.some(category => category.id === this.selectedId())) {
      this.selectedId.set(visible[0]?.id ?? null);
    }
  }

  protected async clearCache(): Promise<void> {
    this.cacheBusy.set(true);
    try {
      await this.imageCache.clear();
    } finally {
      this.cacheBusy.set(false);
    }
  }

  /** A manual check runs even with automatic updates switched off. */
  protected async checkForUpdates(): Promise<void> {
    await this.updates.check();
    this.updateChecked.set(true);
  }

  /**
   * Whether a control accepts input. A setting with no `enabled` predicate is
   * always live.
   *
   * `autostart.enabled()` is read here as well as inside the predicate, so this
   * component's change detection is subscribed to it: the placement control
   * depends on a switch rendered in the same list, and evaluating a plain method
   * would not otherwise make flipping that switch re-render its sibling.
   */
  protected isEnabled(setting: SettingControl): boolean {
    this.autostart.enabled();
    return setting.enabled?.().enabled ?? true;
  }

  /** Why a control is disabled, or null when it is live or gives no reason. */
  protected disabledReason(setting: SettingControl): string | null {
    return setting.enabled?.().reason ?? null;
  }

  protected async installUpdate(): Promise<void> {
    await this.updates.install();
  }

  protected async restartForUpdate(): Promise<void> {
    await this.updates.restart();
  }

  protected onFilePicked(setting: SettingControl, event: Event): void {
    if (setting.render !== 'file') {
      return;
    }

    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    // Reset so picking the same file twice still fires a change event.
    input.value = '';

    if (!file) {
      return;
    }

    this.uploading.set(true);
    this.uploadMessage.set(null);

    setting.upload(file).subscribe({
      next: () => {
        this.uploading.set(false);
        this.uploadFailed.set(false);
        this.uploadMessage.set('Foto atualizada.');
      },
      error: () => {
        this.uploading.set(false);
        this.uploadFailed.set(true);
        this.uploadMessage.set('Não foi possível enviar a imagem.');
      },
    });
  }

  protected visibleGroups(category: SettingCategory): readonly SettingGroup[] {
    const term = this.term();
    if (!term) {
      return category.groups;
    }

    return category.groups.filter(group => this.groupMatches(group, term));
  }

  protected visibleSettings(group: SettingGroup): readonly SettingControl[] {
    const term = this.term();
    if (!term) {
      return group.settings;
    }

    return group.settings.filter(setting => this.matches(settingText(setting), term));
  }

  protected countVisibleSettings(category: SettingCategory): number {
    return this.visibleGroups(category).reduce(
      (total, group) => total + this.visibleSettings(group).length,
      0,
    );
  }

  private categoryMatches(category: SettingCategory, term: string): boolean {
    // A category survives the filter if its own name matches, or if anything
    // inside it does — otherwise searching for "escuro" would hide the only
    // category that owns it.
    return (
      this.matches(category.label, term) ||
      category.groups.some(
        group =>
          this.matches(`${group.label} ${group.description ?? ''}`, term) ||
          group.settings.some(setting => this.matches(settingText(setting), term)),
      )
    );
  }

  private groupMatches(group: SettingGroup, term: string): boolean {
    return (
      this.matches(`${group.label} ${group.description ?? ''}`, term) ||
      group.settings.some(setting => this.matches(settingText(setting), term))
    );
  }

  private matches(haystack: string, term: string): boolean {
    return haystack.toLowerCase().includes(term);
  }

  private term(): string {
    return this.query().trim().toLowerCase();
  }
}

/** Label, description and the extra keywords, as one searchable string. */
function settingText(setting: SettingControl): string {
  return `${setting.label} ${setting.description} ${(setting.keywords ?? []).join(' ')}`;
}
