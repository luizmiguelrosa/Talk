import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';

import { injectDialogData } from '@/shared/components/dialog/dialog.service';

import { UserAvatarComponent } from '@/components/shared/user-avatar/user-avatar.component';

import { UserService } from '@/services/user.service';

/** What a mention click hands the dialog. */
export interface MentionDialogData {
  mention: Mention;
}

/**
 * Relative luminance of a `#rrggbb` colour, per the WCAG definition, or null when
 * the string is not a hex triplet. A group colour is chosen freely in the admin
 * panel, so the label on top of it cannot be a fixed white.
 */
function relativeLuminance(color: string): number | null {
  const match = /^#?([0-9a-f]{6})$/i.exec(color.trim());
  if (!match) {
    return null;
  }

  const value = Number.parseInt(match[1], 16);
  const channels = [(value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff].map(channel => {
    const ratio = channel / 255;
    return ratio <= 0.03928 ? ratio / 12.92 : ((ratio + 0.055) / 1.055) ** 2.4;
  });

  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

/**
 * Body of the mention dialog. A user mention resolves to a profile; `@all` lists
 * the room's users; a group mention lists everyone belonging to that group; a user
 * who has since left the directory carries no additional information, so the
 * dialog deliberately renders no content.
 */
@Component({
  selector: 'app-mention-dialog',
  imports: [UserAvatarComponent],
  template: `
    @if (user(); as profile) {
      <div class="flex items-center gap-3 pr-8">
        <span class="relative shrink-0">
          <app-user-avatar
            size="lg"
            [userId]="profile.id"
            [name]="profile.name"
            [username]="profile.username"
          />
          @if (presence(profile.id); as p) {
            <span
              class="absolute -right-0.5 -bottom-0.5 size-3 rounded-full ring-2 ring-popover"
              [class]="p.class"
              role="img"
              [attr.aria-label]="p.label"
            ></span>
          }
        </span>

        <div class="min-w-0">
          <!-- The name and username share one line and the role sits under it, the
               same shape the user profile dialog uses, so one person does not
               describe themselves two different ways depending on how they were
               opened. -->
          <div class="flex flex-wrap items-baseline gap-x-2">
            <p class="truncate text-base font-medium">{{ profile.name || profile.username }}</p>
            <p class="truncate text-sm text-muted-foreground">&#64;{{ profile.username }}</p>
          </div>

          @if (profile.role; as role) {
            <p class="truncate text-sm text-muted-foreground">{{ role.name }}</p>
          }
        </div>
      </div>

      <!-- Groups only: they are the coloured, permission-bearing entity, while the
           role already reads under the name and would only repeat the same
           identity in a second style. -->
      <div class="mt-4">
        @if (profile.groups.length === 0) {
          <p class="text-sm text-muted-foreground">Sem grupo</p>
        } @else {
          <div class="flex flex-wrap gap-1">
            @for (group of profile.groups; track group.id) {
              <span
                class="rounded-full px-2 py-0.5 text-xs"
                [style.background]="group.color"
                [style.color]="chipForeground(group.color)"
              >
                {{ group.name }}
              </span>
            }
          </div>
        }
      </div>

      <div class="mt-2 flex items-center gap-2 text-sm">
        <span class="size-2 shrink-0 rounded-full" [class]="presence(profile.id)?.class ?? 'bg-muted-foreground'"></span>
        {{ presence(profile.id)?.label ?? 'Offline' }}
      </div>
    } @else if (mention.kind === 'all') {
      <!-- @all names everyone in the room, so the dialog lists them. A public
           room is open to the whole directory, which is the audience it reaches. -->
      <ul class="flex max-h-72 flex-col gap-1 overflow-auto">
        @for (member of users(); track member.id) {
          <li class="flex items-center gap-2 rounded-md p-1.5">
            <span class="relative shrink-0">
              <app-user-avatar [userId]="member.id" [name]="member.name" [username]="member.username" />
              @if (presence(member.id); as p) {
                <span
                  class="absolute -top-0.5 -right-0.5 size-2 rounded-full ring-2 ring-popover"
                  [class]="p.class"
                  role="img"
                  [attr.aria-label]="p.label"
                ></span>
              }
            </span>
            <span class="min-w-0 flex-1 truncate text-sm">{{ member.name || member.username }}</span>
            <span class="shrink-0 truncate text-xs text-muted-foreground">{{ member.username }}</span>
          </li>
        }
      </ul>
    } @else if (mention.kind === 'group') {
      @if (group(); as resolved) {
        <div class="flex items-center gap-2 pr-8">
          <span
            class="grid size-8 shrink-0 place-items-center rounded-full text-xs font-semibold"
            [style.background]="resolved.color"
            [style.color]="chipForeground(resolved.color)"
          >
            {{ resolved.name.charAt(0).toUpperCase() }}
          </span>
          <p class="text-base font-medium">{{ resolved.name }}</p>
          <span class="ml-auto text-xs text-muted-foreground">{{ groupMembers().length }} membro(s)</span>
        </div>

        <ul class="mt-3 flex max-h-72 flex-col gap-1 overflow-auto">
          @for (member of groupMembers(); track member.id) {
            <li class="flex items-center gap-2 rounded-md p-1.5">
              <app-user-avatar [userId]="member.id" [name]="member.name" [username]="member.username" />
              <span class="min-w-0 flex-1 truncate text-sm">{{ member.name || member.username }}</span>
              <span class="shrink-0 text-xs text-muted-foreground">{{ member.username }}</span>
            </li>
          }
        </ul>
      } @else {
        <!-- A group that was removed or renamed no longer resolves; the chip stays
             in the message but the dialog says the group is unknown. -->
        <p class="text-sm text-muted-foreground">Grupo desconhecido</p>
      }
    } @else {
      <!-- A user who has left the directory carries no additional information, so
           the dialog opens with no content. -->
    }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class MentionDialogComponent {
  private readonly data = injectDialogData<MentionDialogData>();
  private readonly userService = inject(UserService);

  protected readonly mention = this.data.mention;

  /** The directory, listed for an `@all` mention. */
  protected readonly users = this.userService.users;

  /** The mentioned user, when the token resolved to one still in the directory. */
  protected readonly user = computed(() => {
    const id = this.mention.userId;
    return id ? this.userService.getUserById(id) ?? null : null;
  });

  /** The group named by an `@group:` token, when it still exists. */
  protected readonly group = computed(() => {
    const name = this.mention.group;
    return name ? this.userService.findGroup(name) ?? null : null;
  });

  /** Everyone in the directory who belongs to the mentioned group. */
  protected readonly groupMembers = computed(() => {
    const name = this.mention.group;
    return name ? this.userService.groupMembers(name) : [];
  });

  constructor() {
    // The `@all` list is the directory. The room view loads it too, and
    // `loadOnce` makes the second call a no-op once it has landed.
    this.userService.loadOnce().subscribe({ error: () => undefined });
    this.userService.loadGroupsOnce().subscribe({ error: () => undefined });
  }

  protected presence(userId: string): { class: string; label: string } | null {
    return this.userService.presence(userId);
  }

  /** The initial swatch needs a label colour that survives its own fill. */
  protected chipForeground(color: string): string {
    const luminance = relativeLuminance(color);
    return luminance === null || luminance > 0.55 ? '#111827' : '#ffffff';
  }
}