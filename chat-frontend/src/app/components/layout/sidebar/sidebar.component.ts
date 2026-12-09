import { ChangeDetectionStrategy, Component, computed, effect, inject } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { NavigationEnd, Router, RouterLink } from '@angular/router';

import { NgIcon, provideIcons } from '@ng-icons/core';
import { lucideHouse, lucideMessageSquarePlus, lucideSearch } from '@ng-icons/lucide';
import { filter, map } from 'rxjs';

import { ZardButtonComponent } from '@/shared/components/button';
import { ZardDialogService } from '@/shared/components/dialog/dialog.service';
import { ZardInputGroupImports } from '@/shared/components/input-group';
import { ZardInputComponent } from '@/shared/components/input';
import { ZardSidebarService } from '@/shared/components/sidebar/sidebar.service';
import { ZardSidebarImports } from '@/shared/components/sidebar/sidebar.imports';

import { UserAvatarComponent } from '@/components/shared/user-avatar/user-avatar.component';

import { ConversationService } from '@/services/conversation.service';
import { MentionService } from '@/services/mention.service';
import { NotificationService } from '@/services/notification.service';
import { RoomNavigationService } from '@/services/room-navigation.service';
import { UserService } from '@/services/user.service';

/**
 * Conversation rail, stacked in the same order as the icon rail it replaces:
 * new conversation on top, then the home entry, then the people list.
 * `zCollapsible="icon"` keeps it on a 3rem rail and expands it to
 * `--sidebar-width` on toggle, which is what the header menu button drives.
 */
@Component({
  selector: 'app-layout-sidebar',
  imports: [
    ZardSidebarImports,
    ZardButtonComponent,
    ZardInputComponent,
    ZardInputGroupImports,
    UserAvatarComponent,
    NgIcon,
    RouterLink,
  ],
  // Explicit host box: without a definite height the panel's `h-full` resolves
  // against an auto-height ancestor and collapses to nothing.
  host: {
    class: 'block h-full shrink-0',
  },
  template: `
    <!-- relative/inset-y-auto/h-full put the panel in the row instead of pinning
         it to the viewport, because the app bar spans the full width above it.
         The important suffix beats the built-in unprefixed utilities.

         flex! is what keeps the rail alive below the md breakpoint: the panel
         ships hidden and only switches to flex at md, so without this the
         sidebar vanishes on any window narrower than 768px while the gap
         element keeps reserving its width, leaving a blank strip. The host
         display and height come from the rule in styles.css. -->
    <z-sidebar zCollapsible="icon" class="flex! relative! inset-y-auto! h-full! border-none!">
      <z-sidebar-content class="p-2">
        <div z-sidebar-group class="p-0">
          <ul z-sidebar-menu>
            <!-- One row while expanded: the search field takes the width and the
                 new-conversation action sits to its right as an icon-only button,
                 so the label no longer eats a line of the rail. The button keeps
                 its own row on the collapsed rail, where there is no field to sit
                 beside and the icon is the whole affordance. -->
            <li z-sidebar-menu-item class="hidden group-data-[collapsible=icon]:block">
              <button
                z-button
                zType="outline"
                zSize="icon-sm"
                class="w-full"
                aria-label="Nova conversa"
                title="Nova conversa"
                (click)="newConversation()"
              >
                <ng-icon name="lucideMessageSquarePlus" />
              </button>
            </li>

            <!-- The search only narrows the conversation list below it, which is
                 not visible on the icon rail, so it folds away with the field. The
                 wrapper is what the rail's variant hides; the input keeps its own
                 placeholder and label for assistive technology. -->
            <li
              z-sidebar-menu-item
              class="group-data-[collapsible=icon]:hidden"
              data-sidebar="search-row"
            >
              <div class="flex w-full items-center gap-1">
                <!-- The same control the "Nova conversa" dialog uses: a rounded
                     input group with the magnifier as an addon, so the two
                     searches in the app read as one component. -->
                <z-input-group class="rounded-full">
                  <div z-input-group-addon>
                    <ng-icon name="lucideSearch" class="size-4" />
                  </div>
                  <input
                    z-input
                    id="sidebar-dm-search"
                    type="search"
                    placeholder="Buscar conversas..."
                    aria-label="Buscar conversas"
                    autocomplete="off"
                    [value]="conversations.search()"
                    (input)="onSearch($event)"
                  />
                </z-input-group>

                <button
                  z-button
                  zType="outline"
                  zSize="icon-sm"
                  class="shrink-0"
                  aria-label="Nova conversa"
                  title="Nova conversa"
                  (click)="newConversation()"
                >
                  <ng-icon name="lucideMessageSquarePlus" />
                </button>
              </div>
            </li>
          </ul>
        </div>

        <z-sidebar-separator class="mx-0" />

        <div z-sidebar-group class="p-0">
          <ul z-sidebar-menu>
            <li z-sidebar-menu-item>
              <a
                z-sidebar-menu-button
                [routerLink]="homePath()"
                [zActive]="activeUrl().startsWith(home.path)"
                [zTooltip]="home.label"
              >
                <ng-icon [name]="home.icon" />
                <span>{{ home.label }}</span>
              </a>
            </li>
          </ul>
        </div>

        <z-sidebar-separator class="mx-0" />

        <div z-sidebar-group class="p-0">
          <div z-sidebar-group-label>Conversas anteriores</div>

          <div z-sidebar-group-content>
            <ul z-sidebar-menu>
              @for (dm of conversations.filteredDms(); track dm.id) {
                <li z-sidebar-menu-item>
                  <a
                    z-sidebar-menu-button
                    class="h-12 items-center"
                    [routerLink]="['/chat/room', dm.id]"
                    [zActive]="activeUrl() === '/chat/room/' + dm.id"
                    [zTooltip]="dm.other_username"
                  >
                    <!-- A 24px avatar cannot fit the 16px content box the rail's
                         collapsed size-8/p-2 row leaves behind, so it drops to 16px there. -->
                    <!-- The presence dot pins to the avatar's corner instead of the row's
                         end: at the row end it reads as a row property, and it would
                         survive the collapse as a stray dot on the icon rail. -->
                    <span class="relative shrink-0">
                      <app-user-avatar
                        zClass="group-data-[collapsible=icon]:size-4!"
                        [userId]="dm.other_user_id"
                        [name]="dm.other_name"
                        [username]="dm.other_username"
                      />
                      @if (presence(dm.other_user_id); as p) {
                        <span
                          class="absolute -top-0.5 -right-0.5 size-2 rounded-full ring-2 ring-background group-data-[collapsible=icon]:size-1.5"
                          [class]="p.class"
                          role="img"
                          [attr.aria-label]="p.label"
                        ></span>
                      }
                      <!-- The count badge is hidden on the collapsed rail, so an
                           unread dot takes over there and the signal survives
                           the collapse. A mention outranks the plain unread
                           count: it is the more specific reason to look. -->
                      @if (mentions.unreadFor(dm.id); as mentionCount) {
                        <span
                          class="absolute -bottom-0.5 -left-0.5 hidden size-2 rounded-full bg-mention ring-2 ring-background group-data-[collapsible=icon]:block group-data-[collapsible=icon]:size-1.5"
                          role="img"
                          [attr.aria-label]="mentionCount + ' menções não lidas'"
                        ></span>
                      } @else if (notifications.unreadFor(dm.id); as unread) {
                        <span
                          class="absolute -bottom-0.5 -left-0.5 hidden size-2 rounded-full bg-primary ring-2 ring-background group-data-[collapsible=icon]:block group-data-[collapsible=icon]:size-1.5"
                          role="img"
                          [attr.aria-label]="unread + ' mensagens não lidas'"
                        ></span>
                      }
                    </span>

                    <!-- Name and preview share a column so the preview sits under
                         the name rather than beside it. Both truncate: a long
                         message must not widen the rail, and the second line is
                         clipped with an ellipsis by the row's own width. -->
                    <span class="flex min-w-0 flex-1 flex-col justify-center">
                      <span class="truncate">{{ dm.other_username }}</span>
                      @if (conversations.isPeerTyping(dm)) {
                        <!-- The typing feedback takes the preview's place, so the
                             row says what is happening *now* instead of what was
                             said before. It is the three dots alone — the name above
                             already says who — using the same animation as the
                             bubble in the conversation, so the two read as one
                             indicator rather than two designs. The block is exactly
                             the 16px line the preview occupies, so the row keeps one
                             height while the peer types instead of collapsing. -->
                        <span class="flex h-4 items-center gap-0.5" aria-hidden="true">
                          <span class="typing-dot size-1 rounded-full bg-muted-foreground"></span>
                          <span class="typing-dot size-1 rounded-full bg-muted-foreground"></span>
                          <span class="typing-dot size-1 rounded-full bg-muted-foreground"></span>
                        </span>
                      } @else if (conversations.preview(dm); as preview) {
                        <span class="h-4 truncate text-xs leading-4 text-muted-foreground">{{ preview }}</span>
                      }
                    </span>
                  </a>

                  <!-- Sibling of the button, not a child: the badge's variants
                       read the button's peer state, and the button truncates its
                       own last child. The hover text colour is pinned back to the
                       badge's own so the number never blends into the circle.
                       Only one badge fits at right-1, so a mention replaces
                       the unread count rather than stacking on it. -->
                  @if (mentions.unreadFor(dm.id); as mentionCount) {
                    <span
                      z-sidebar-menu-badge
                      class="rounded-full bg-mention text-mention-foreground peer-hover/menu-button:text-mention-foreground"
                      [attr.aria-label]="mentionCount + ' menções não lidas'"
                    >
                      &#64;
                    </span>
                  } @else if (notifications.unreadFor(dm.id); as unread) {
                    <span
                      z-sidebar-menu-badge
                      class="rounded-full bg-primary text-primary-foreground peer-hover/menu-button:text-primary-foreground"
                      [attr.aria-label]="unread + ' mensagens não lidas'"
                    >
                      {{ unread }}
                    </span>
                  }
                </li>
              } @empty {
                <!-- The group label already folds away on the icon rail via its
                     variant; the empty state is a plain li, so it has to fold
                     itself or the text overflows the 3rem rail. The wording tells
                     the two empty cases apart: a query that matches nothing is not
                     the same as having no conversations. -->
                <li
                  class="px-2 py-1 text-xs text-muted-foreground group-data-[collapsible=icon]:hidden"
                >
                  @if (conversations.loading()) {
                    Carregando...
                  } @else if (conversations.search().trim()) {
                    Nenhuma conversa encontrada
                  } @else {
                    Nenhuma conversa
                  }
                </li>
              }
            </ul>
          </div>
        </div>
      </z-sidebar-content>

      <button z-sidebar-rail></button>
    </z-sidebar>
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
  viewProviders: [provideIcons({ lucideHouse, lucideMessageSquarePlus, lucideSearch })],
})
export class SidebarComponent {
  private readonly router = inject(Router);
  private readonly dialogService = inject(ZardDialogService);

  protected readonly conversations = inject(ConversationService);
  protected readonly notifications = inject(NotificationService);
  protected readonly mentions = inject(MentionService);
  private readonly userService = inject(UserService);
  private readonly roomNavigation = inject(RoomNavigationService);
  private readonly sidebarService = inject(ZardSidebarService);

  protected readonly home = { label: 'Início', path: '/chat/rooms', icon: 'lucideHouse' };

  /**
   * "Início" returns to the last public room visited, falling back to the bare
   * room list when none has been opened yet.
   */
  protected readonly homePath = computed(() => {
    const lastRoomId = this.roomNavigation.lastRoomId();
    return lastRoomId ? `${this.home.path}/${lastRoomId}` : this.home.path;
  });

  /**
   * `zActive` writes the `data-active` attribute the menu button's
   * `data-[active=true]:` variants read, so the router URL has to be tracked as
   * a signal — `routerLinkActive` only toggles classes, which those variants
   * cannot see.
   */
  protected readonly activeUrl = toSignal(
    this.router.events.pipe(
      filter((event): event is NavigationEnd => event instanceof NavigationEnd),
      map(event => event.urlAfterRedirects),
    ),
    { initialValue: this.router.url },
  );

  constructor() {
    this.conversations.refresh();

    // The search field is not rendered on the icon rail, so a query must not
    // outlive the expansion: collapsing would otherwise leave the list filtered
    // with nothing on screen to explain why, and no way to clear it.
    effect(() => {
      if (this.sidebarService.state() === 'collapsed') {
        this.conversations.search.set('');
      }
    });
  }

  protected presence(userId: string): { class: string; label: string } | null {
    return this.userService.presence(userId);
  }

  /** Narrows the conversation list as the user types; the query lives in the service. */
  protected onSearch(event: Event): void {
    this.conversations.search.set((event.target as HTMLInputElement).value);
  }

  /**
   * The picker is only reachable from this button, so it is imported on demand —
   * `zContent` needs the component type up front, which a `loadComponent` route
   * cannot give us.
   */
  protected async newConversation(): Promise<void> {
    const { NewConversationDialogComponent } = await import(
      '@/components/dialog/new-conversation/new-conversation-dialog.component'
    );

    this.dialogService.create({
      zTitle: 'Nova conversa',
      zContent: NewConversationDialogComponent,
      zHideFooter: true,
      zWidth: '26rem',
      // See the settings dialog: the vendored `sm:max-w-sm` cap would otherwise
      // win over `zWidth`.
      zCustomClasses: 'sm:max-w-md',
    });
  }
}
