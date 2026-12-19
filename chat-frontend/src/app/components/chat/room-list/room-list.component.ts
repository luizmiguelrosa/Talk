import { ChangeDetectionStrategy, Component, OnDestroy, computed, effect, inject, signal } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { NavigationEnd, Router, RouterOutlet } from '@angular/router';

import { NgIcon, provideIcons } from '@ng-icons/core';
import { lucideHash, lucidePanelLeftClose, lucidePanelLeftOpen } from '@ng-icons/lucide';
import { filter, finalize, map } from 'rxjs';

import { ZardButtonComponent } from '@/shared/components/button';
import { ZardEmptyComponent } from '@/shared/components/empty/empty.component';
import { ZardSkeletonComponent } from '@/shared/components/skeleton/skeleton.component';

import { MentionService } from '@/services/mention.service';
import { NotificationService } from '@/services/notification.service';
import { RoomListStateService } from '@/services/room-list-state.service';
import { RoomNavigationService } from '@/services/room-navigation.service';
import { RoomService } from '@/services/room.service';

/**
 * Rooms screen: the public room list on the left, the selected room's chat on
 * the right. The selected room is a child route, so opening one keeps the list
 * mounted instead of replacing it.
 */
@Component({
  selector: 'chat-room-list',
  standalone: true,
  imports: [NgIcon, RouterOutlet, ZardButtonComponent, ZardEmptyComponent, ZardSkeletonComponent],
  // A component host is an inline custom element by default, so it needs to be
  // told to stretch or the flex row below has nothing to fill.
  host: {
    class: 'flex min-h-0 flex-1',
  },
  template: `
    @if (!listState.hiddenNow()) {
      <!-- The room list shares the composer bar's surface. Both are inset strips
           beside the conversation, and in light mode leaving the list on the card
           surface made the two sides of the same screen look like different
           materials. -->
      <div class="flex shrink-0 flex-col border-r bg-composer-bar lg:w-60 md:w-48">
        <div class="flex h-14 shrink-0 items-center gap-2 px-4">
          <h1 class="min-w-0 flex-1 truncate text-xl font-semibold">Início</h1>

          <!-- Hiding the list is only meaningful where there is no room for it
               beside the conversation, and only once a room is open — with no room
               selected the list *is* the screen. The reverse control lives in the
               chat header, next to the title, which is where the user's eye is
               once this panel is gone. -->
          @if (canCollapseList()) {
            <button
              z-button
              zType="ghost"
              zSize="icon-sm"
              type="button"
              aria-label="Ocultar lista de salas"
              title="Ocultar lista de salas"
              (click)="hideList()"
            >
              <ng-icon name="lucidePanelLeftClose" />
            </button>
          }
        </div>

        <div class="min-h-0 flex-1 overflow-auto p-2">
          @if (loading()) {
            @for (row of skeletonRows; track row) {
              <z-skeleton class="mb-1 h-10 w-full" />
            }
          } @else if (error(); as errorMessage) {
            <z-empty zIcon="lucideHash" zTitle="Não foi possível carregar" [zDescription]="errorMessage" />
          } @else if (rooms().length === 0) {
            <z-empty zIcon="lucideHash" zTitle="Nenhuma sala" zDescription="Não há salas públicas cadastradas." />
          } @else {
            <ul class="flex flex-col gap-1">
              @for (room of rooms(); track room.id) {
                <li>
                  <button
                    type="button"
                    class="group flex w-full cursor-pointer items-center gap-2 rounded-md p-2 text-left text-sm transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:bg-accent focus-visible:text-accent-foreground focus-visible:outline-none active:bg-accent/80"
                    [class.bg-accent]="selectedRoomId() === room.id"
                    [class.text-accent-foreground]="selectedRoomId() === room.id"
                    [attr.aria-current]="selectedRoomId() === room.id ? 'true' : null"
                    (click)="open(room)"
                  >
                    <ng-icon
                      name="lucideHash"
                      class="size-4 shrink-0 text-muted-foreground transition-colors group-hover:text-accent-foreground"
                    />
                    <span class="truncate">{{ room.name }}</span>

                    <span class="ml-auto flex shrink-0 items-center gap-1">
                      @if (mentions.unreadFor(room.id); as mentionCount) {
                        <span
                          class="flex h-5 min-w-5 items-center justify-center rounded-full bg-mention px-1.5 text-xs font-semibold text-mention-foreground"
                          [attr.aria-label]="mentionCount + ' menções não lidas'"
                          title="Você foi mencionado"
                        >
                          &#64;
                        </span>
                      }

                      @if (notifications.unreadFor(room.id); as unread) {
                        <span
                          class="flex h-5 min-w-5 items-center justify-center rounded-full bg-primary px-1.5 text-xs font-medium text-primary-foreground tabular-nums"
                          [attr.aria-label]="unread + ' mensagens não lidas'"
                        >
                          {{ unread }}
                        </span>
                      }
                    </span>
                  </button>
                </li>
              }
            </ul>
          }
        </div>
      </div>
    }

    <div class="flex min-w-0 flex-1 flex-col">
      <router-outlet />
    </div>
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
  viewProviders: [provideIcons({ lucideHash, lucidePanelLeftClose })],
})
export class RoomListComponent implements OnDestroy {
  private readonly roomService = inject(RoomService);
  private readonly roomNavigation = inject(RoomNavigationService);
  private readonly router = inject(Router);

  protected readonly notifications = inject(NotificationService);
  protected readonly mentions = inject(MentionService);
  /** Shared with the chat header, which carries the reverse control. */
  protected readonly listState = inject(RoomListStateService);

  protected readonly skeletonRows = [1, 2, 3, 4];

  protected readonly rooms = signal<RoomResponse[]>([]);
  protected readonly loading = signal(true);
  protected readonly error = signal<string | null>(null);

  /**
   * Below this width the room list and the conversation cannot both be readable:
   * the app floor is 800px, the sidebar takes up to 16rem of it, and a 12rem list
   * on top of that leaves about 20rem for the conversation. So the list folds
   * away on demand instead of being squeezed.
   */
  private static readonly NARROW_QUERY = '(max-width: 1100px)';

  private readonly narrow = signal(false);

  /** The hide button exists only where the list would otherwise be squeezed. */
  protected readonly canCollapseList = computed(
    () => this.listState.collapseAvailable() && this.selectedRoomId() !== null,
  );

  private readonly narrowQuery =
    typeof window === 'undefined' ? null : window.matchMedia(RoomListComponent.NARROW_QUERY);

  private readonly onNarrowChange = (event: MediaQueryListEvent) => this.applyNarrow(event.matches);

  private readonly activeUrl = toSignal(
    this.router.events.pipe(
      filter((event): event is NavigationEnd => event instanceof NavigationEnd),
      map(event => event.urlAfterRedirects),
    ),
    { initialValue: this.router.url },
  );

  protected readonly selectedRoomId = computed(() =>
    /^\/chat\/rooms\/([^/?#]+)/.exec(this.activeUrl())?.[1] ?? null,
  );

  constructor() {
    this.applyNarrow(this.narrowQuery?.matches ?? false);
    this.narrowQuery?.addEventListener('change', this.onNarrowChange);

    this.roomService
      .getPublicRooms()
      .pipe(finalize(() => this.loading.set(false)))
      .subscribe({
        next: rooms => this.rooms.set(rooms),
        error: () => this.error.set('Tente novamente em instantes.'),
      });

    // The list only hides behind a room, so leaving the room brings it back.
    // Without this, opening a room and then pressing "Início" would show a blank
    // pane with the list folded away and nothing selecting a room.
    effect(() => {
      if (this.selectedRoomId() === null && this.listState.hiddenNow()) {
        this.listState.show();
      }
    });

    // Remember the open room so the sidebar's "Início" entry can return to it.
    // Only the public-room route sets `selectedRoomId`, so a DM never becomes
    // the remembered target.
    effect(() => {
      const roomId = this.selectedRoomId();
      if (roomId) {
        this.roomNavigation.remember(roomId);
      }
    });
  }

  ngOnDestroy(): void {
    this.narrowQuery?.removeEventListener('change', this.onNarrowChange);
  }

  protected hideList(): void {
    this.listState.hide();
  }

  /**
   * A wide window always shows the list, and the service clears the request with
   * it, so growing and shrinking the window cannot leave the list hidden for a
   * reason the user can no longer see.
   */
  private applyNarrow(narrow: boolean): void {
    this.narrow.set(narrow);
    this.listState.setCanCollapse(narrow);
  }

  protected open(room: RoomResponse): void {
    this.router.navigate(['/chat/rooms', room.id]);
  }
}
