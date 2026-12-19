import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { Router } from '@angular/router';

import { NgIcon, provideIcons } from '@ng-icons/core';
import { lucideMessageSquarePlus } from '@ng-icons/lucide';

import { ZardButtonComponent } from '@/shared/components/button';
import { ZardDialogRef } from '@/shared/components/dialog/dialog-ref';
import { injectDialogData } from '@/shared/components/dialog/dialog.service';

import { UserAvatarComponent } from '@/components/shared/user-avatar/user-avatar.component';

import { AuthService } from '@/services/auth.service';
import { ConversationService } from '@/services/conversation.service';
import { UserService } from '@/services/user.service';

/** The user a conversation view asked the profile dialog to show. */
export interface UserInfoDialogData {
  userId: string;
  /**
   * Whether the profile was opened from a public room. A direct message already
   * is the conversation with this person, so "Enviar mensagem" is only offered
   * where it would open something new.
   */
  canSendMessage?: boolean;
}

/**
 * Relative luminance of a `#rrggbb` colour, per the WCAG definition, or null when
 * the string is not a hex triplet. A group or role colour is chosen freely in the
 * admin panel, so its chip cannot use a fixed white label.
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
 * Profile of a user mentioned by a message or shown in a chat header. The
 * "Enviar mensagem" action reuses the same DM resolver as the private reply, so a
 * click opens the existing conversation instead of creating a second one.
 */
@Component({
  selector: 'app-user-info-dialog',
  standalone: true,
  imports: [NgIcon, ZardButtonComponent, UserAvatarComponent],
  template: `
    @if (user(); as profile) {
      <!-- The avatar is sized to the details block rather than to a stock avatar
           size: size-14 matches the three compact lines beside it (name, role,
           status), so the picture and the text share one visual height. zClass is
           the component's own extension point — a [class] binding would replace
           its host class instead of merging with it. -->
      <div class="flex items-center gap-3">
        <app-user-avatar
          size="lg"
          zClass="size-14"
          [userId]="profile.id"
          [name]="profile.name"
          [username]="profile.username"
        />

        <div class="flex min-w-0 flex-1 flex-col justify-center gap-0.5 pr-8">
          <!-- The username sits beside the name, on the same baseline, so the
               identity reads as one line. The role then takes the username's size
               beneath it, and the presence follows — each a smaller, quieter step
               down, which is what makes the name the only thing the eye lands on. -->
          <div class="flex flex-wrap items-baseline gap-x-2">
            <p class="truncate text-base font-medium">{{ profile.name || profile.username }}</p>
            <p class="truncate text-sm text-muted-foreground">&#64;{{ profile.username }}</p>
          </div>

          @if (profile.role; as role) {
            <p class="truncate text-sm text-muted-foreground">{{ role.name }}</p>
          }

          <span
            class="flex items-center gap-1.5 text-sm text-muted-foreground"
            [attr.title]="presence(profile.id)?.label ?? 'Offline'"
          >
            <span
              class="size-2 shrink-0 rounded-full"
              [class]="presence(profile.id)?.class ?? 'bg-muted-foreground'"
            ></span>
            {{ presence(profile.id)?.label ?? 'Offline' }}
          </span>
        </div>
      </div>

      <!-- Groups are rendered as bare tags: they are the coloured, permission-
           bearing entity, and a "Grupos" label above a row of chips only added a
           word the chips themselves already say. -->
      @if (profile.groups.length > 0) {
        <div class="mt-3 flex flex-wrap gap-1">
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

      @if (canSendMessage && profile.id !== currentUserId) {
        <button
          z-button
          type="button"
          class="mt-4 w-full gap-2"
          [zLoading]="creating()"
          [zDisabled]="creating()"
          (click)="sendMessage(profile)"
        >
          <ng-icon name="lucideMessageSquarePlus" />
          Enviar mensagem
        </button>
      }
    } @else {
      <!-- A removed (soft-deleted) user or one missing from the directory still
           has a stable id in history; the dialog says so instead of guessing. -->
      <p class="text-sm text-muted-foreground">Usuário desconhecido</p>
    }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
  viewProviders: [provideIcons({ lucideMessageSquarePlus })],
})
export class UserInfoDialogComponent {
  private readonly data = injectDialogData<UserInfoDialogData>();
  private readonly userService = inject(UserService);
  private readonly conversations = inject(ConversationService);
  private readonly authService = inject(AuthService);
  private readonly router = inject(Router);
  private readonly dialogRef = inject(ZardDialogRef<unknown, unknown>);

  protected readonly currentUserId = this.authService.getUserId();
  protected readonly creating = signal(false);
  /** Only a profile opened from a public room offers to start a conversation. */
  protected readonly canSendMessage = this.data.canSendMessage ?? false;

  protected readonly user = computed(() => this.userService.getUserById(this.data.userId) ?? null);

  constructor() {
    // A chat header can be opened before the directory has landed; the dialog
    // needs the user's name and role, so it requests it once.
    this.userService.loadOnce().subscribe({ error: () => undefined });
  }

  protected presence(userId: string): { class: string; label: string } | null {
    return this.userService.presence(userId);
  }

  /** A group or role colour is chosen freely, so its chip picks its own label colour. */
  protected chipForeground(color: string): string {
    const luminance = relativeLuminance(color);
    return luminance === null || luminance > 0.55 ? '#111827' : '#ffffff';
  }

  protected sendMessage(user: UserResponse): void {
    this.creating.set(true);

    this.conversations.openDirectMessage(user).subscribe({
      next: room => {
        this.dialogRef.close();
        void this.router.navigate(['/chat/room', room.id]);
      },
      error: () => this.creating.set(false),
    });
  }
}