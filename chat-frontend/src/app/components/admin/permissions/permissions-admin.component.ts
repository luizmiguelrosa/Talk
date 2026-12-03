import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { forkJoin } from 'rxjs';

import { provideIcons } from '@ng-icons/core';
import { lucideKeyRound } from '@ng-icons/lucide';

import { ZardButtonComponent } from '@/shared/components/button';
import { ZardCheckboxComponent } from '@/shared/components/checkbox';
import { ZardEmptyComponent } from '@/shared/components/empty/empty.component';

import { AdminService } from '@/services/admin.service';

/**
 * Permissions category: the general catalog applied to each group. Groups are the
 * permission-bearing entity, so this is the only screen that grants a key; a role
 * is a display label and grants nothing. A group holding `admin.all` passes every
 * check, which is why the wildcard is listed first and saved like any other key.
 */
@Component({
  selector: 'admin-permissions',
  standalone: true,
  imports: [FormsModule, ZardButtonComponent, ZardCheckboxComponent, ZardEmptyComponent],
  template: `
    <div class="mx-auto flex w-full max-w-4xl flex-col gap-4">
      <div>
        <h2 class="text-lg font-semibold">Permissões</h2>
        <p class="text-sm text-muted-foreground">
          Defina, por grupo, o que pode ser feito no painel e nas salas públicas.
        </p>
      </div>

      @if (loading()) {
        <p class="text-sm text-muted-foreground">Carregando permissões...</p>
      } @else if (error(); as message) {
        <z-empty zIcon="lucideKeyRound" zTitle="Não foi possível carregar" [zDescription]="message" />
      } @else if (groups().length === 0) {
        <z-empty zIcon="lucideKeyRound" zTitle="Nenhum grupo" zDescription="Crie um grupo para conceder permissões." />
      } @else {
        @for (group of groups(); track group.id) {
          <section class="rounded-lg border p-4">
            <div class="flex items-center gap-3">
              <span class="size-3 shrink-0 rounded-full" [style.background]="group.color"></span>
              <h3 class="text-base font-medium">{{ group.name }}</h3>
              @if (savedGroup() === group.id) {
                <span class="rounded-full bg-primary/10 px-2 py-0.5 text-xs text-primary">Salvo</span>
              }
              <button z-button zSize="sm" class="ml-auto" type="button" (click)="save(group)">Salvar</button>
            </div>

            <ul class="mt-3 grid gap-1 sm:grid-cols-2">
              @for (permission of catalog(); track permission.key) {
                <li class="rounded px-1 py-1 hover:bg-accent">
                  <z-checkbox
                    [ngModel]="selected(group).has(permission.key)"
                    (ngModelChange)="toggle(group, permission.key, $event)"
                    [ngModelOptions]="{ standalone: true }"
                  >
                    <span class="flex items-center gap-2">
                      <span class="truncate">{{ permission.label }}</span>
                      <span class="truncate font-mono text-[10px] text-muted-foreground">{{ permission.key }}</span>
                    </span>
                  </z-checkbox>
                </li>
              }
            </ul>
          </section>
        }
      }
    </div>
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
  viewProviders: [provideIcons({ lucideKeyRound })],
})
export class PermissionsAdminComponent {
  private readonly adminService = inject(AdminService);

  protected readonly groups = signal<AdminGroup[]>([]);
  protected readonly catalog = signal<PermissionDefinition[]>([]);
  protected readonly loading = signal(true);
  protected readonly error = signal<string | null>(null);
  protected readonly savedGroup = signal<string | null>(null);

  /** Pending checkboxes per group id; saved only from the section's button. */
  private readonly selections = signal<Record<string, ReadonlySet<string>>>({});

  constructor() {
    this.load();
  }

  protected selected(group: AdminGroup): ReadonlySet<string> {
    return this.selections()[group.id] ?? new Set(group.permissions);
  }

  protected toggle(group: AdminGroup, key: string, checked: boolean): void {
    this.selections.update(current => {
      const next = new Set(current[group.id] ?? group.permissions);
      if (checked) {
        next.add(key);
      } else {
        next.delete(key);
      }
      return { ...current, [group.id]: next };
    });
    this.savedGroup.set(null);
  }

  protected save(group: AdminGroup): void {
    const permissions = [...this.selected(group)];

    this.adminService.setGroupPermissions(group.id, { permissions }).subscribe({
      next: () => {
        this.savedGroup.set(group.id);
        this.groups.update(groups =>
          groups.map(item => (item.id === group.id ? { ...item, permissions } : item)),
        );
      },
      error: () => this.error.set('Não foi possível salvar as permissões.'),
    });
  }

  private load(): void {
    forkJoin({
      groups: this.adminService.listGroups(),
      catalog: this.adminService.getPermissionCatalog(),
    }).subscribe({
      next: ({ groups, catalog }) => {
        this.groups.set(groups);
        this.catalog.set(catalog);
        this.loading.set(false);
        this.error.set(null);
      },
      error: () => {
        this.loading.set(false);
        this.error.set('Verifique suas permissões e tente novamente.');
      },
    });
  }
}