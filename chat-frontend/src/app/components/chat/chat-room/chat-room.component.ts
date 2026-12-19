import { CdkVirtualScrollViewport, ScrollingModule } from '@angular/cdk/scrolling';
import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  Injector,
  afterNextRender,
  computed,
  effect,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
import { DOCUMENT, DatePipe } from '@angular/common';
import { ActivatedRoute, Router } from '@angular/router';
import { filter, finalize, forkJoin, map, switchMap, tap } from 'rxjs';

import { isTauri } from '@tauri-apps/api/core';
import { save } from '@tauri-apps/plugin-dialog';
import { writeFile } from '@tauri-apps/plugin-fs';

import { NgIcon, provideIcons } from '@ng-icons/core';
import { lucideBell, lucideBellOff, lucideDownload, lucideFile, lucideHash, lucideLoaderCircle, lucidePanelLeftOpen, lucideReply } from '@ng-icons/lucide';

import { ZardButtonComponent } from '@/shared/components/button';
import { ZardDialogService } from '@/shared/components/dialog/dialog.service';
import { ZardEmptyComponent } from '@/shared/components/empty/empty.component';
import { ZardSkeletonComponent } from '@/shared/components/skeleton/skeleton.component';
import { segmentMessage } from '@/shared/utils/mentions';

import { UserAvatarComponent } from '@/components/shared/user-avatar/user-avatar.component';

import type { MentionDialogData } from '@/components/dialog/mention/mention-dialog.component';
import type { UserInfoDialogData } from '@/components/dialog/user-info/user-info-dialog.component';

import { AuthService } from '@/services/auth.service';
import { ConversationService } from '@/services/conversation.service';
import { ExternalLinkService } from '@/services/external-link.service';
import { FileService } from '@/services/file.service';
import { ImageCacheService } from '@/services/image-cache.service';
import { MentionService } from '@/services/mention.service';
import { NotificationService } from '@/services/notification.service';
import { RoomListStateService } from '@/services/room-list-state.service';
import { RoomService } from '@/services/room.service';
import { UserService } from '@/services/user.service';
import { WebSocketService } from '@/services/websocket.service';
import { MessageInputComponent, OutgoingMessage } from '../message-input/message-input.component';
import { ImagePreviewComponent } from '../image-preview/image-preview.component';
import { MessageContextMenuComponent } from '../message-context-menu/message-context-menu.component';

/** Messages closer together than this are treated as one burst. */
const GROUP_GAP_MS = 5 * 60 * 1000;

/** How often a "still typing" refresh is re-sent while the user keeps typing. */
const TYPING_REFRESH_MS = 2000;
/** How long after the last keystroke the "stopped typing" frame is sent. */
const TYPING_IDLE_MS = 2500;

/**
 * How close to the newest message counts as "following along". A small
 * tolerance means a scrollbar resting a few pixels short of the end still
 * follows new messages, which is where it sits once the list is long.
 */
const STICK_THRESHOLD_PX = 48;

/**
 * How long the composer-focus effect waits between attempts while the room view
 * is still being built, and how many attempts it makes before giving up.
 *
 * The field has to exist before it can be focused, and on a route change the
 * component that owns it is created a render later than the room itself. Five
 * short turns cover that handoff; a room that renders no composer at all (an
 * error state, a locked room) stops after them instead of spinning.
 */
const FOCUS_RETRY_MS = 60;
const FOCUS_RETRY_LIMIT = 5;

/**
 * Stable identity for a message. The server stamps `sentAt` per message, so the
 * tuple of room, author, timestamp, and content is unique in practice — which is
 * what lets a reloaded history and a live broadcast be recognised as the same
 * message even though they are different objects.
 *
 * The timestamp is compared as an instant, not as text. A live broadcast
 * serializes `sentAt` in UTC while a history read comes back in the server's
 * local zone, so the same moment yields two different strings; a string key
 * would treat the reloaded history copy as a new message and append it a second
 * time, which is what scrambled the order and duplicated the message. Parsing to
 * epoch milliseconds makes the identity independent of how it was formatted.
 */
function messageKey(message: MessageBroadcast): string {
  const instant = new Date(message.sentAt).getTime();
  const stamp = Number.isNaN(instant) ? message.sentAt : String(instant);
  return `${message.room_id}\u0000${message.author}\u0000${stamp}\u0000${message.content}`;
}

/**
 * A file message carries its metadata as JSON in `content`; a plain message's
 * content is the text itself. Parsing here keeps the distinction out of the
 * template, and a malformed payload simply renders as a text message.
 */
function parseAttachment(message: MessageBroadcast): FileAttachment | null {
  if (!message.is_file) {
    return null;
  }

  try {
    const parsed = JSON.parse(message.content) as FileAttachment;
    return parsed && typeof parsed.path === 'string' ? parsed : null;
  } catch {
    return null;
  }
}

/** The formats the browser can render as a picture; everything else downloads. */
const IMAGE_FORMATS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp']);

/**
 * Relative luminance of a `#rrggbb` colour, per the WCAG definition, or null when
 * the string is not a hex triplet. Used to pick a readable label colour for a
 * chip whose fill is chosen freely in the admin panel.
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
 * Whether an attachment should be shown as a picture. Messages stored before
 * arbitrary files were supported carry no `format`, and every one of them is an
 * image, so an absent format falls back to the preview branch.
 */
function isImageAttachment(attachment: FileAttachment): boolean {
  const format = attachment.format?.toLowerCase();
  if (!format) {
    return true;
  }
  return IMAGE_FORMATS.has(format);
}

/**
 * Read-only conversation view. Resolves the room from the route, loads its
 * history, and titles itself from the DM peer or the public room name.
 */
@Component({
  selector: 'chat-room',
  standalone: true,
  imports: [DatePipe, NgIcon, ScrollingModule, ZardButtonComponent, ZardEmptyComponent, ZardSkeletonComponent, UserAvatarComponent, MessageInputComponent, ImagePreviewComponent, MessageContextMenuComponent],
  host: {
    class: 'flex min-h-0 flex-1 flex-col',
  },
  template: `
    <div class="flex h-14 shrink-0 items-center gap-2 border-b px-4">
      <!-- The way back once the public room list is folded away. It sits to the
           left of the room title — "‹ # geral" — because that is exactly where
           the list used to be, so the control appears in the position the user
           just collapsed and reads as "reopen that". It is rendered only for a
           public room, where there is a list to reopen. -->
      @if (listState.hiddenNow() && !isDmRoute()) {
        <button
          z-button
          zType="ghost"
          zSize="icon-sm"
          type="button"
          class="-ml-2 shrink-0"
          aria-label="Mostrar lista de salas"
          title="Mostrar lista de salas"
          (click)="showRoomList()"
        >
          <ng-icon name="lucidePanelLeftOpen" />
        </button>
      }

      @if (dm(); as conversation) {
        <span class="relative shrink-0">
          <app-user-avatar
            [userId]="conversation.other_user_id"
            [name]="conversation.other_name"
            [username]="conversation.other_username"
          />
          @if (presence(conversation.other_user_id); as p) {
            <span
              class="absolute -top-0.5 -right-0.5 size-2 rounded-full ring-2 ring-background"
              [class]="p.class"
              role="img"
              [attr.aria-label]="p.label"
            ></span>
          }
        </span>
        <h1 class="truncate text-base font-medium">
          <button
            type="button"
            class="cursor-pointer truncate hover:underline"
            [attr.title]="'Ver perfil de ' + (conversation.other_name || conversation.other_username)"
            (click)="openUserInfo(conversation.other_user_id)"
          >{{ conversation.other_name || conversation.other_username }}</button>
        </h1>
      } @else {
        <ng-icon name="lucideHash" class="size-4 shrink-0 text-muted-foreground" />
        <h1 class="truncate text-base font-medium">{{ roomName() ?? 'Conversa' }}</h1>
      }

      <!-- Per-room mute. The bell reflects the state and toggles it, so a noisy
           room can be silenced without leaving Do Not Disturb for everything. -->
      @if (roomId(); as id) {
        <button
          z-button
          zType="ghost"
          zSize="icon-sm"
          class="ml-auto shrink-0"
          [attr.aria-label]="notifications.isBlocked(id) ? 'Ativar notificações desta conversa' : 'Silenciar notificações desta conversa'"
          [attr.title]="notifications.isBlocked(id) ? 'Ativar notificações' : 'Silenciar notificações'"
          (click)="toggleNotifications(id)"
        >
          <ng-icon [name]="notifications.isBlocked(id) ? 'lucideBellOff' : 'lucideBell'" />
        </button>
      }
    </div>

    @if (loading()) {
      <!-- Bubble-shaped placeholders so the loading state already reads as a
           conversation, in a colour that stands off the muted content card. The
           width sits on a wrapper: z-skeleton applies its class input to an
           inner div, so as a flex item it has no width of its own and a
           percentage width on the inner div would resolve against zero. -->
      <div class="flex min-h-0 flex-1 flex-col gap-3 overflow-hidden p-4">
        @for (row of skeletonRows; track row) {
          <div class="flex w-full" [class.justify-end]="row % 3 === 0">
            <div [class]="row % 3 === 0 ? 'w-1/2' : 'w-2/3'">
              <z-skeleton class="h-10 w-full rounded-lg bg-bubble-received" />
            </div>
          </div>
        }
      </div>
    } @else if (error(); as errorMessage) {
      <div class="flex min-h-0 flex-1 items-center justify-center p-4">
        <z-empty zIcon="lucideHash" zTitle="Não foi possível carregar" [zDescription]="errorMessage" />
      </div>
    } @else if (messageRows().length === 0) {
      <div class="flex min-h-0 flex-1 items-center justify-center p-4">
        <z-empty zIcon="lucideHash" zTitle="Nenhuma mensagem" zDescription="A conversa ainda está vazia." />
      </div>
    } @else {
      <!-- The virtual viewport is the scroll container and renders only the rows
           near the visible window. Reaching the last message is therefore an
           index, not a scrollHeight calculation: scrollToIndex positions the
           viewport against the total size the scroller already tracks, which is
           what the previous pixel arithmetic could not do reliably. -->
      <cdk-virtual-scroll-viewport
        #viewport
        class="min-h-0 flex-1 overflow-y-auto"
        [itemSize]="ITEM_SIZE_ESTIMATE"
        [minBufferPx]="400"
        [maxBufferPx]="800"
      >
        <div
          *cdkVirtualFor="let row of messageRows(); trackBy: trackRow"
          class="flex w-full gap-2 px-4 py-1"
          [class.justify-end]="isOwn(row.message)"
          [class.bg-accent/40]="highlightId() === row.message.id"
          (contextmenu)="openContextMenu($event, row.message)"
        >
          <!-- A public room reads as a room full of people, so each run of
               messages from one author opens with that person's avatar to the left
               of the bubble. It is shown once per run — a continuation is indented
               by the same gutter so the bubbles still line up — because repeating
               the same face on every line makes a burst harder to read. DMs keep
               the single-column layout: the header already names the person. -->
          @if (!isOwn(row.message) && !isDmRoute()) {
            <div class="w-8 shrink-0 pt-0.5">
              @if (!row.continuation) {
                <button
                  type="button"
                  class="block cursor-pointer rounded-full transition-opacity hover:opacity-80"
                  [attr.title]="'Ver perfil de ' + authorName(row.message.author)"
                  [attr.aria-label]="'Ver perfil de ' + authorName(row.message.author)"
                  (click)="openUserInfo(row.message.author)"
                >
                  <app-user-avatar
                    [userId]="row.message.author"
                    [name]="authorName(row.message.author)"
                    [username]="authorUsername(row.message.author)"
                  />
                </button>
              }
            </div>
          }

          <div class="max-w-[75%]">
            <div
              class="rounded-lg px-3 py-2 text-sm"
              [class.bg-bubble-own]="isOwn(row.message)"
              [class.bg-bubble-received]="!isOwn(row.message)"
              [class.border]="!isOwn(row.message)"
              [class.border-border]="!isOwn(row.message)"
              [class.bubble-run-start-own]="isOwn(row.message) && !row.continuation"
              [class.bubble-run-start-received]="!isOwn(row.message) && !row.continuation"
            >
              @if (row.message.reply_to; as quoted) {
                <!-- The quoted message sits above the reply, WhatsApp-style. Clicking
                     it returns to the original, including across rooms. A quote is
                     what makes a continuation readable, so it renders on every reply
                     rather than only at the start of a run. -->
                <button
                  type="button"
                  class="mb-1.5 block w-full max-w-full cursor-pointer rounded border-l-2 border-current/40 bg-black/10 px-2 py-1 text-left text-xs opacity-90 transition-opacity hover:opacity-100"
                  [attr.title]="'Ir para a mensagem de ' + authorName(quoted.author)"
                  (click)="openReplyReference(quoted)"
                >
                  <span class="block truncate font-medium">{{ authorName(quoted.author) }}</span>
                  <span class="block truncate opacity-80">{{ replyPreviewText(quoted) }}</span>
                </button>
              }

              @if (showAuthorName(row)) {
                <!-- Only a public room names the author inside the bubble, and only
                     where a run begins, because the avatar column already carries
                     the face. A DM shows the content alone: the header and the
                     sidebar row already name the person. -->
                <button
                  type="button"
                  class="mb-0.5 block cursor-pointer text-xs text-muted-foreground hover:underline"
                  [attr.title]="'Ver perfil de ' + authorName(row.message.author)"
                  (click)="openUserInfo(row.message.author)"
                >{{ authorName(row.message.author) }}</button>
              }

              @if (row.attachment; as attachment) {
                @if (isImageAttachment(attachment)) {
                  <!-- The image is fetched through the cache, which holds it on
                       disk for the retention the user chose; the skeleton covers
                       the moment before the object URL lands. -->
                  <div class="mb-1">
                    @if (resolvedImages()[attachment.path]; as url) {
                      <button
                        type="button"
                        class="block cursor-pointer"
                        [attr.aria-label]="'Ampliar ' + attachment.file_name"
                        [attr.title]="'Ampliar ' + attachment.file_name"
                        (click)="openPreview(attachment, url)"
                      >
                        <img
                          [src]="url"
                          [alt]="attachment.file_name"
                          class="max-h-64 w-full max-w-xs rounded-md object-cover"
                        />
                      </button>
                    } @else {
                      <z-skeleton class="h-40 w-52 rounded-md" />
                    }
                  </div>
                } @else {
                  <!-- Anything that is not a picture is downloaded on demand
                       through the cached blob URL, so the request still carries
                       the session token. The card is neutral on both bubble
                       colours. -->
                  <div class="mb-1">
                    <button
                      type="button"
                      class="flex max-w-xs cursor-pointer items-center gap-2 rounded-md border border-border bg-background/60 px-2.5 py-2 text-sm text-foreground transition-opacity hover:opacity-80 disabled:cursor-progress disabled:opacity-60"
                      [disabled]="downloading()[attachment.path]"
                      [attr.aria-label]="'Baixar ' + attachment.file_name"
                      [attr.title]="'Baixar ' + attachment.file_name"
                      (click)="downloadAttachment(attachment)"
                    >
                      <ng-icon name="lucideFile" class="size-4 shrink-0 opacity-70" />
                      <span class="min-w-0 flex-1 truncate">{{ attachment.file_name }}</span>
                      <ng-icon
                        [name]="downloading()[attachment.path] ? 'lucideLoaderCircle' : 'lucideDownload'"
                        class="size-4 shrink-0 opacity-70"
                        [class.animate-spin]="downloading()[attachment.path]"
                      />
                    </button>
                  </div>
                }

                @if (attachment.message) {
                  <p class="wrap-break-word whitespace-pre-wrap">{{ attachment.message }}</p>
                }
              } @else {
                <p class="wrap-break-word whitespace-pre-wrap">
                  @for (segment of row.segments; track $index) {
                    @if (segment.type === 'mention') {
                      <button
                        type="button"
                        class="cursor-pointer rounded bg-mention px-1 font-medium text-mention-foreground transition-opacity hover:opacity-90"
                        [style.background]="mentionColor(segment.mention)"
                        [style.color]="mentionColor(segment.mention) ? mentionForeground(segment.mention) : null"
                        [attr.title]="mentionTitle(segment.mention)"
                        (click)="openMention(segment.mention, $event)"
                      >{{ mentionLabel(segment) }}</button>
                    } @else if (segment.type === 'link') {
                      <a
                        [href]="segment.href"
                        class="underline underline-offset-2 hover:no-underline"
                        (click)="openLink(segment.href, $event)"
                      >{{ segment.value }}</a>
                    } @else {
                      <span>{{ segment.value }}</span>
                    }
                  }
                </p>
              }
            </div>

            @if (row.showTime) {
              <p
                class="mt-1 px-3 text-[10px] opacity-60"
                [class.text-right]="isOwn(row.message)"
              >
                {{ row.message.sentAt | date: 'HH:mm' }}
              </p>
            }
          </div>
        </div>
      </cdk-virtual-scroll-viewport>
    }

    @if (pendingSend()) {
      <!-- The send failed because the socket is down or the batch request was
           rejected; the payload is parked here until a retry succeeds, so nothing
           the user typed or attached is lost. -->
      <div class="mx-auto flex w-full max-w-3xl items-center gap-2 px-3 pt-2">
        <p class="flex-1 text-xs text-destructive">Não foi possível enviar — sem conexão com o servidor.</p>
        <button z-button zType="outline" zSize="sm" (click)="retry()">Tentar novamente</button>
      </div>
    }

    @if (typingLabel(); as label) {
      <!-- A bubble rather than a line of text: the indicator sits where the next
           message will land and uses the received bubble's surface, so it reads as
           a message being written instead of a status bar. The dots carry the
           motion; the name says who, and the full sentence is what a screen
           reader announces. -->
      <div class="flex px-4 pt-2">
        <div
          class="flex items-center gap-2 rounded-lg border border-border bg-bubble-received px-3 py-2"
          role="status"
          [attr.aria-label]="label"
        >
          <span class="text-xs font-medium text-muted-foreground">{{ typingNames() }}</span>
          <span class="flex items-center gap-1" aria-hidden="true">
            <span class="typing-dot size-1.5 rounded-full bg-muted-foreground"></span>
            <span class="typing-dot size-1.5 rounded-full bg-muted-foreground"></span>
            <span class="typing-dot size-1.5 rounded-full bg-muted-foreground"></span>
          </span>
        </div>
      </div>
    }

    <!-- The room's DOM query is confined to the class below: the field is a
         viewChild of this component, so focusing it from the room's constructor
         needs an accessor rather than a document-wide lookup. -->
    <chat-message-input
      #composer
      [isDm]="!!dm()"
      [replyTo]="replyTarget()"
      [disabled]="!canSend()"
      [disabledReason]="canSend() ? null : 'Você não pode enviar mensagens nesta sala.'"
      (send)="send($event)"
      (typing)="onTyping($event)"
      (cancelReply)="clearReply()"
    />

    @if (contextMenu(); as menu) {
      <chat-message-context-menu
        [x]="menu.x"
        [y]="menu.y"
        [canReply]="canSend()"
        [canReplyPrivate]="menu.canReplyPrivate"
        (reply)="startReply(menu.message)"
        (replyPrivate)="replyInPrivate(menu.message)"
        (dismiss)="closeContextMenu()"
      />
    }

    @if (previewImage(); as preview) {
      <chat-image-preview [url]="preview.url" [alt]="preview.name" (close)="closePreview()" />
    }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
  viewProviders: [provideIcons({ lucideHash, lucideBell, lucideBellOff, lucideFile, lucideDownload, lucideLoaderCircle, lucideReply, lucidePanelLeftOpen })],
})
export class ChatRoomComponent {
  private readonly injector = inject(Injector);
  private readonly document = inject(DOCUMENT);

  /**
   * Only an estimate for the fixed-size strategy: rows are wrapped text, so
   * their real heights vary. It affects how many rows are rendered per screen,
   * not where the last one sits.
   */
  protected readonly ITEM_SIZE_ESTIMATE = 56;

  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly roomService = inject(RoomService);
  private readonly userService = inject(UserService);
  private readonly conversations = inject(ConversationService);
  private readonly authService = inject(AuthService);
  private readonly externalLinks = inject(ExternalLinkService);
  private readonly fileService = inject(FileService);
  private readonly imageCache = inject(ImageCacheService);
  private readonly dialogService = inject(ZardDialogService);
  private readonly destroyRef = inject(DestroyRef);
  protected readonly notifications = inject(NotificationService);
  protected readonly mentions = inject(MentionService);
  protected readonly socket = inject(WebSocketService);
  /** Shared with the room list: this header carries the "reopen" control. */
  protected readonly listState = inject(RoomListStateService);

  protected readonly skeletonRows = [1, 2, 3, 4];

  /** Exposed for the template — a module-level function is not in its scope. */
  protected readonly isImageAttachment = isImageAttachment;

  protected readonly currentUserId = this.authService.getUserId();

  protected readonly roomId = toSignal(
    this.route.paramMap.pipe(map(params => params.get('id'))),
    { initialValue: null },
  );

  /**
   * Whether the current route is a DM. The kind is declared in the route's
   * `data`, so it is known immediately, unlike `dm()` which waits for the DM
   * list. `/chat/rooms/:id` is always a public room and `/chat/room/:id` always
   * a DM, so the two never disagree.
   */
  protected readonly isDmRoute = toSignal(
    this.route.data.pipe(map(data => data['roomKind'] === 'dm')),
    { initialValue: false },
  );

  protected readonly messages = signal<MessageBroadcast[]>([]);
  protected readonly rooms = signal<RoomResponse[]>([]);
  protected readonly loading = signal(true);
  protected readonly error = signal<string | null>(null);
  /**
   * A send that failed while the socket was down or the batch request was
   * rejected, awaiting a retry. The files are kept as `File` objects, so a retry
   * re-uploads them rather than losing the attachment.
   */
  protected readonly pendingSend = signal<OutgoingMessage | null>(null);

  /** Object URLs for the images on screen, keyed by their server path. */
  protected readonly resolvedImages = signal<Record<string, string>>({});
  private readonly requestedImages = new Set<string>();
  /** Cache revision the resolved image URLs belong to. */
  private imagesRevision = -1;

  /** Attachment paths whose save is in flight, so a second click is ignored. */
  protected readonly downloading = signal<Record<string, boolean>>({});

  /** The image open in the full-screen preview, if any. */
  protected readonly previewImage = signal<{ url: string; name: string } | null>(null);

  /** The message the composer is quoting, if the user chose Reply. */
  protected readonly replyTarget = signal<ReplyReference | null>(null);

  /** The open right-click menu, anchored at the pointer. */
  protected readonly contextMenu = signal<{
    x: number;
    y: number;
    message: MessageBroadcast;
    canReplyPrivate: boolean;
  } | null>(null);

  /** The message briefly highlighted after a quote scrolls to it. */
  protected readonly highlightId = signal<string | null>(null);
  private highlightTimer: ReturnType<typeof setTimeout> | null = null;

  /** A message to scroll to once history has loaded (a cross-room quote). */
  private readonly pendingScrollId = signal<string | null>(null);

  private typingRoomId: string | null = null;
  private typingSentAt = 0;
  private typingStopTimer: ReturnType<typeof setTimeout> | null = null;

  private readonly viewport = viewChild<CdkVirtualScrollViewport>('viewport');
  private readonly composer = viewChild<MessageInputComponent>('composer');

    /**
     * A pending request to move to the newest message, consumed by the effect
     * below. It cannot be a direct call: the history callback fires while
     * `loading()` is still true, so the viewport is not in the DOM yet and a
     * scroll requested at that moment silently does nothing.
     */
    private readonly intent = signal<'always' | 'if-following' | null>(null);

  protected readonly dm = computed(
    () => this.conversations.dms().find(room => room.id === this.roomId()) ?? null,
  );

  protected readonly roomName = computed(
    () => this.rooms().find(room => room.id === this.roomId())?.name ?? null,
  );

  /**
   * Whether this room accepts messages from the signed-in user. A DM is always
   * writable — reaching it at all means being one of its participants — while a
   * public room may be read-only, in which case the composer is locked and the
   * view says so instead of letting a message be typed and rejected.
   *
   * The room kind comes from the route's `data`, not from the DM list: the list
   * arrives asynchronously, and deriving it would lock the composer of every DM
   * for the moment before it lands.
   */
  protected readonly canSend = computed(() => {
    if (this.isDmRoute()) {
      return true;
    }

    return this.rooms().find(room => room.id === this.roomId())?.can_send ?? false;
  });

  /** Names of the other participants currently typing in this room. */
  protected readonly typingUsers = computed(() => {
    const roomId = this.roomId();
    if (!roomId) {
      return [];
    }

    return this.socket
      .typing()
      .filter(event => event.room_id === roomId && event.author !== this.currentUserId)
      .map(event => this.userService.displayName(event.author));
  });

  protected readonly typingLabel = computed(() => {
    const names = this.typingUsers();
    if (names.length === 0) {
      return null;
    }
    if (names.length === 1) {
      return `${names[0]} está digitando...`;
    }
    if (names.length === 2) {
      return `${names[0]} e ${names[1]} estão digitando...`;
    }
    return `${names[0]} e mais ${names.length - 1} estão digitando...`;
  });

  /**
   * The short label the bubble renders beside its dots. The animated dots already
   * say "typing", so repeating the verb would read twice; the bubble only has to
   * say who. The full sentence stays on `typingLabel` for assistive technology.
   */
  protected readonly typingNames = computed(() => {
    const names = this.typingUsers();
    if (names.length <= 2) {
      return names.join(' e ');
    }
    return `${names[0]} e mais ${names.length - 1}`;
  });

  /**
   * A burst of messages sent close together reads as one moment, so the
   * timestamp is carried by the last of a run rather than repeated on each. The
   * same grouping drives the avatar: a public room shows it once per run, so five
   * consecutive lines from one person carry one face instead of five.
   */
  protected readonly messageRows = computed(() => {
    const messages = this.messages();

    return messages.map((message, index) => {
      const next = messages[index + 1];
      const previous = messages[index - 1];
      const gapToNext = next ? new Date(next.sentAt).getTime() - new Date(message.sentAt).getTime() : Infinity;

      const attachment = parseAttachment(message);

      // A run continues when the previous message is from the same author and
      // arrived within the grouping window. A reply never continues a run: it
      // carries a quote block, so it opens its own bubble and takes the tail —
      // a quote wedged into a continuation would read as part of the message
      // above it.
      const continuation =
        previous !== undefined &&
        message.reply_to === undefined &&
        previous.author === message.author &&
        Math.abs(new Date(message.sentAt).getTime() - new Date(previous.sentAt).getTime()) < GROUP_GAP_MS;

      return {
        message,
        showTime: gapToNext >= GROUP_GAP_MS,
        continuation,
        attachment,
        // A file message's content is JSON, not text, so only a plain message is
        // segmented for links and mentions.
        segments: attachment
          ? []
          : segmentMessage(
              message.content,
              username => this.userService.findByUsername(username),
              {
                allowAll: !this.dm(),
                // `@Admin` names a group as readily as a person, so the roster is
                // consulted before the token falls through to the directory.
                resolveGroup: name => this.userService.findGroup(name)?.name,
              },
            ),
      };
    });
  });

  constructor() {
    this.destroyRef.onDestroy(() => {
      this.stopTyping();
      if (this.highlightTimer !== null) {
        clearTimeout(this.highlightTimer);
      }
    });

    // Opening a conversation puts the caret in the composer, so the first thing
    // the user types goes into the chat instead of nowhere.
    //
    // The work is retried until the field actually exists rather than done once.
    // `viewChild` is a signal that resolves *after* the view it belongs to is
    // created; on a room change the outlet tears the room view down and builds it
    // again, so a single `afterNextRender` fires while `composer()` is still
    // undefined and the focus is silently skipped for good. Retrying is what
    // makes the caret land once the field is really there.
    effect(onCleanup => {
      const roomId = this.roomId();
      // The room's writability is part of the dependency list on purpose: for a
      // public room it is unknown until the room list lands, so waiting for it
      // here is what makes the focus happen once the answer arrives instead of
      // being skipped because the composer looked read-only at first paint.
      const writable = this.canSend();

      if (!roomId || !writable) {
        return;
      }

      const done = { value: false };
      let attempts = 0;
      let timer: ReturnType<typeof setTimeout> | null = null;

      const attempt = (): void => {
        if (done.value) {
          return;
        }

        // After the next render, or the field does not exist yet on the first pass
        // and on a room change the outlet has not swapped the view back in.
        afterNextRender(
          () => {
            if (done.value) {
              return;
            }

            const composer = this.composer();
            if (composer) {
              // Only if the user has not already put the caret somewhere else: a
              // navigation that lands while they are typing in another field must
              // not yank the focus out from under them.
              if (!this.hasFocusElsewhere()) {
                composer.focusField();
              }
              done.value = true;
              return;
            }

            // The room view is still being built. Try again on the next turn,
            // bounded so a room that never renders a composer cannot spin.
            attempts += 1;
            if (attempts < FOCUS_RETRY_LIMIT) {
              timer = setTimeout(attempt, FOCUS_RETRY_MS);
            }
          },
          { injector: this.injector },
        );
      };

      attempt();

      onCleanup(() => {
        done.value = true;
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
      });
    });

    this.scrollWhenReady();
    this.scrollToPendingMessage();

    // A file message carries a path, not the bytes. Each image is resolved
    // through the local cache once, and the template renders it when the object
    // URL lands; the cache keeps it on disk for the retention the user chose.
    // Other attachments are fetched on click, so opening a room never downloads
    // a large file nobody asked for.
    effect(() => {
      const revision = this.imageCache.revision();
      if (revision !== this.imagesRevision) {
        // Clearing the cache (or replacing a photo) revokes every URL handed
        // out so far; drop them and let the loop below resolve them again.
        this.imagesRevision = revision;
        this.requestedImages.clear();
        this.resolvedImages.set({});
      }

      for (const row of this.messageRows()) {
        const attachment = row.attachment;
        if (!attachment || !isImageAttachment(attachment) || this.requestedImages.has(attachment.path)) {
          continue;
        }

        this.requestedImages.add(attachment.path);
        void this.imageCache.resolve(attachment.path).then(url => {
          // A clear while this was in flight makes the URL stale; the next
          // effect run has already queued a fresh resolve.
          if (url && this.imageCache.revision() === revision) {
            this.resolvedImages.update(current => ({ ...current, [attachment.path]: url }));
          }
        });
      }
    });

    // The room on screen is read as it arrives, so its own messages are neither
    // counted as unread nor announced. Cleanup covers both a room change and the
    // component being destroyed.
    effect(onCleanup => {
      const roomId = this.roomId();
      this.notifications.setActiveRoom(roomId);
      // Opening the room reads its mentions too, so the badge clears with the
      // unread count rather than lingering until a reload.
      this.mentions.setActiveRoom(roomId);
      onCleanup(() => {
        this.notifications.setActiveRoom(null);
        this.mentions.setActiveRoom(null);
      });
    });

    this.route.paramMap
      .pipe(
        map(params => params.get('id')),
        filter((id): id is string => !!id),
        tap(() => this.stopTyping()),
        tap(() => this.applyNavigationParams()),
        // The router reuses this component across room navigations, so the public
        // room list fetched at construction can predate a room created since.
        // Refetch it on every room change so a newly created room resolves its
        // name instead of falling back to "Conversa".
        tap(() => this.loadPublicRooms()),
        // A new room cancels the previous request and clears what was on screen.
        switchMap(roomId => {
          this.messages.set([]);
          this.error.set(null);
          // The pending payload belongs to the room it failed in; retrying it
          // from another room would send it to the wrong conversation.
          this.pendingSend.set(null);
          this.replyTarget.set(null);
          this.contextMenu.set(null);
          this.loading.set(true);

          return this.roomService.getRoomHistory(roomId).pipe(finalize(() => this.loading.set(false)));
        }),
        takeUntilDestroyed(),
      )
      .subscribe({
        next: messages => {
          this.messages.set(messages);
          this.intent.set('always');
        },
        error: () => this.error.set('Tente novamente em instantes.'),
      });

    // Live messages for the room currently on screen. The socket itself is
    // owned by AppComponent — opening it per room left a connection behind on
    // every navigation.
    effect(
      () => {
        const roomId = this.roomId();
        const buffered = this.socket.incoming();
        if (!roomId) {
          return;
        }

        // Identity is by value, not by reference: a history reload replaces every
        // object, so a live message already present in the reloaded history would
        // otherwise be appended a second time and scramble the order.
        const seen = new Set(this.messages().map(messageKey));
        const additions: MessageBroadcast[] = [];

        for (const message of buffered) {
          if (message.room_id !== roomId) {
            continue;
          }

          const key = messageKey(message);
          if (seen.has(key)) {
            continue;
          }

          seen.add(key);
          additions.push(message);
        }

        if (additions.length > 0) {
          this.messages.update(current => [...current, ...additions]);
          this.intent.set('if-following');
        }
      },
    );

    // Process incoming DM messages for rooms that don't exist locally yet.
    // This ensures that when a user receives a DM from someone they haven't
    // chatted with before, the conversation is created and displayed immediately.
    effect(
      () => {
        const buffered = this.socket.incoming();
        if (buffered.length === 0) {
          return;
        }

        const currentRoomId = this.roomId();
        for (const message of buffered) {
          // Skip messages for the current room (handled above)
          if (message.room_id === currentRoomId) {
            continue;
          }

          // Check if this is a DM message (not a public room)
          const isPublicRoom = this.rooms().some(room => room.id === message.room_id);
          if (isPublicRoom) {
            continue;
          }

          // Check if the DM conversation already exists locally
          const existingDm = this.conversations.dms().find(dm => dm.id === message.room_id);
          if (existingDm) {
            continue;
          }

          // This is a new DM message for a room that doesn't exist locally.
          // Get the author's user info and create the DM conversation.
          const authorUser = this.userService.getUserById(message.author);
          if (authorUser) {
            this.conversations.openDirectMessage(authorUser).subscribe({
              error: () => {
                // If we can't create the DM, log an error but don't crash.
                console.error('Failed to create DM conversation for incoming message');
              },
            });
          }
        }
      },
    );

    // History carries author IDs; the directory turns them into names.
    this.userService.loadOnce().subscribe({ error: () => undefined });
    // The group roster titles `@Group` chips and backs the mention dialog.
    this.userService.loadGroupsOnce().subscribe({ error: () => undefined });
  }

  /**
   * Re-reads the public room list that backs the header title. Called on every
   * room change rather than once at construction: the router reuses this
   * component across room navigations, so a room created after this instance was
   * built would otherwise be missing and the header would fall back to
   * "Conversa".
   */
  private loadPublicRooms(): void {
    this.roomService
      .getPublicRooms()
      .subscribe({ next: rooms => this.rooms.set(rooms), error: () => undefined });
  }

  protected authorName(userId: string): string {
    return this.userService.displayName(userId);
  }

  /** The username behind an author, for the avatar's initials fallback. */
  protected authorUsername(userId: string): string | null {
    return this.userService.getUserById(userId)?.username ?? null;
  }

  /**
   * Whether a message renders its author's name inside the bubble. Only a public
   * room ever does, and only where a run begins, since the avatar column already
   * carries the face. A DM shows the content alone: the header and the sidebar row
   * already name the person, so repeating it on every message is noise.
   */
  protected showAuthorName(row: { message: MessageBroadcast; continuation: boolean }): boolean {
    if (this.isOwn(row.message) || this.isDmRoute()) {
      return false;
    }

    return !row.continuation;
  }

  protected isOwn(message: MessageBroadcast): boolean {
    return message.author === this.currentUserId;
  }

  /** Opens the message's right-click menu at the pointer. */
  protected openContextMenu(event: MouseEvent, message: MessageBroadcast): void {
    event.preventDefault();

    // "Reply in private" is a public-room action: a DM is already private, and
    // replying to your own message would just open the conversation you are in.
    const canReplyPrivate =
      !this.dm() && message.author !== this.currentUserId && !!this.userService.getUserById(message.author);

    this.contextMenu.set({
      x: Math.min(event.clientX, window.innerWidth - 224),
      y: Math.min(event.clientY, window.innerHeight - 128),
      message,
      canReplyPrivate,
    });
  }

  protected closeContextMenu(): void {
    this.contextMenu.set(null);
  }

  /** Quotes a message in the current room; the composer renders the preview. */
  protected startReply(message: MessageBroadcast): void {
    // A read-only room has no composer to quote into.
    if (!this.canSend()) {
      this.closeContextMenu();
      return;
    }

    this.replyTarget.set({
      id: message.id,
      room_id: message.room_id,
      author: message.author,
      content: message.content,
      is_file: message.is_file,
    });
    this.closeContextMenu();
  }

  protected clearReply(): void {
    this.replyTarget.set(null);
  }

  /**
   * Opens (or creates) the DM with the author and carries the quoted message
   * into it. The DM resolves the quote from its id, so the reference survives a
   * reload instead of existing only in navigation state.
   */
  protected replyInPrivate(message: MessageBroadcast): void {
    this.closeContextMenu();

    const author = this.userService.getUserById(message.author);
    if (!author) {
      return;
    }

    this.conversations.openDirectMessage(author).subscribe({
      next: room => {
        void this.router.navigate(['/chat/room', room.id], {
          queryParams: { replyTo: message.id },
        });
      },
      error: () => undefined,
    });
  }

  /**
   * Jumps to the message a reply quotes. A quote that points at another room
   * navigates there first and passes the id, so the target view scrolls once its
   * history has loaded.
   */
  protected openReplyReference(reference: ReplyReference): void {
    if (reference.room_id === this.roomId()) {
      this.scrollToMessage(reference.id);
      return;
    }

    const isPublic = this.rooms().some(room => room.id === reference.room_id);
    void this.router.navigate(isPublic ? ['/chat/rooms', reference.room_id] : ['/chat/room', reference.room_id], {
      queryParams: { message: reference.id },
    });
  }

  /** The quote's preview text: the caption, or the file name for an attachment. */
  protected replyPreviewText(reference: ReplyReference): string {
    if (!reference.is_file) {
      return reference.content;
    }

    try {
      const attachment = JSON.parse(reference.content) as FileAttachment;
      return attachment.message || attachment.file_name || 'Arquivo';
    } catch {
      return 'Arquivo';
    }
  }

  /**
   * Applies the query parameters a cross-room action carries: `message` asks
   * the view to scroll to a message once history lands, `replyTo` asks it to
   * quote a message from another room in this composer.
   */
  private applyNavigationParams(): void {
    const params = this.route.snapshot.queryParamMap;

    // A request from the previous room must not leak into this one.
    this.pendingScrollId.set(null);

    // Both parameters carry a server message id, which is a UUID: a value that
    // is not one names no message, so it is ignored rather than navigated to.
    const scrollTo = params.get('message');
    if (scrollTo) {
      this.pendingScrollId.set(scrollTo);
    }

    const replyTo = params.get('replyTo');
    if (replyTo) {
      this.loadReplyTarget(replyTo);
    }
  }

  /** Resolves a quoted message that belongs to another room. */
  private loadReplyTarget(messageId: string): void {
    if (this.replyTarget()?.id === messageId) {
      return;
    }

    this.roomService.getMessage(messageId).subscribe({
      next: message => {
        this.replyTarget.set({
          id: message.id,
          room_id: message.room_id,
          author: message.author,
          content: message.content,
          is_file: message.is_file,
        });

        // The reference is now in the composer; a reload does not need the
        // parameter again, and leaving it would re-apply after a cancel.
        void this.router.navigate([], {
          relativeTo: this.route,
          queryParams: { replyTo: null },
          queryParamsHandling: 'merge',
          replaceUrl: true,
        });
      },
      error: () => undefined,
    });
  }

  /** Moves the viewport to a message already in history and flashes it. */
  private scrollToMessage(messageId: string): void {
    const index = this.messages().findIndex(message => message.id === messageId);
    if (index < 0) {
      // Not loaded (a history that arrives later, or a cross-room jump).
      this.pendingScrollId.set(messageId);
      return;
    }

    const viewport = this.viewport();
    if (!viewport) {
      this.pendingScrollId.set(messageId);
      return;
    }

    viewport.checkViewportSize();
    viewport.scrollToIndex(index, 'auto');
    this.flashHighlight(messageId);
  }

  /** Scrolls to a requested message once both the viewport and history exist. */
  private scrollToPendingMessage(): void {
    effect(() => {
      const messageId = this.pendingScrollId();
      const viewport = this.viewport();
      const count = this.messageRows().length;

      if (messageId === null || !viewport || count === 0) {
        return;
      }

      const index = this.messages().findIndex(message => message.id === messageId);
      if (index < 0) {
        return;
      }

      this.pendingScrollId.set(null);

      // The scroller has to measure itself before the jump, exactly like the
      // bottom-of-history path.
      afterNextRender(
        () => {
          viewport.checkViewportSize();
          viewport.scrollToIndex(index, 'auto');
          this.flashHighlight(messageId);
        },
        { injector: this.injector },
      );
    });
  }

  private flashHighlight(messageId: string): void {
    this.highlightId.set(messageId);

    if (this.highlightTimer !== null) {
      clearTimeout(this.highlightTimer);
    }
    this.highlightTimer = setTimeout(() => {
      this.highlightTimer = null;
      if (this.highlightId() === messageId) {
        this.highlightId.set(null);
      }
    }, 1600);
  }

  /** Confirms before handing the URL to the OS, so a stray click cannot launch it. */
  protected openLink(url: string, event: Event): void {
    event.preventDefault();
    this.externalLinks.confirmAndOpen(url);
  }

  /**
   * Opens the full-screen preview for an image the cache has already resolved.
   * The object URL is handed over as-is, so the preview shares the bytes already
   * on screen instead of fetching the picture a second time.
   */
  protected openPreview(attachment: FileAttachment, url: string): void {
    this.previewImage.set({ url, name: attachment.file_name });
  }

  protected closePreview(): void {
    this.previewImage.set(null);
  }

  /**
   * Saves a non-image attachment. The bytes are fetched through the cache
   * because the endpoint requires the session token; in the desktop shell the
   * save goes through the native dialog, while a browser tab falls back to an
   * anchor download.
   */
  protected downloadAttachment(attachment: FileAttachment): void {
    const path = attachment.path;
    if (this.downloading()[path]) {
      return;
    }

    this.downloading.update(current => ({ ...current, [path]: true }));

    void this.saveAttachment(attachment)
      .catch(error => console.error('Falha ao salvar anexo', error))
      .finally(() => {
        this.downloading.update(current => {
          const next = { ...current };
          delete next[path];
          return next;
        });
      });
  }

  private async saveAttachment(attachment: FileAttachment): Promise<void> {
    const blob = await this.imageCache.read(attachment.path);
    if (!blob) {
      return;
    }

    if (isTauri()) {
      const target = await save({ title: 'Salvar arquivo', defaultPath: attachment.file_name });
      if (!target) {
        return;
      }

      await writeFile(target, new Uint8Array(await blob.arrayBuffer()));
      return;
    }

    // A browser tab has no native save dialog, so the anchor's download
    // attribute is the equivalent. The URL is revoked once the browser has
    // taken the blob.
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = attachment.file_name;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  /**
   * Opens the mention dialog. A user mention shows that person's profile; a group
   * mention lists everyone in that group; `@all` lists the room's audience and an
   * unresolvable user has no additional information, so the dialog opens empty.
   *
   * The dialog is imported on demand because `zContent` needs the component type
   * up front, which a `loadComponent` route cannot hand it.
   */
  protected async openMention(mention: Mention, event: Event): Promise<void> {
    event.preventDefault();

    const { MentionDialogComponent } = await import(
      '@/components/dialog/mention/mention-dialog.component'
    );

    this.dialogService.create<unknown, MentionDialogData>({
      zContent: MentionDialogComponent,
      zData: { mention },
      zHideFooter: true,
      zWidth: '24rem',
    });
  }

  /**
   * How a chip reads. An explicit `@group:<name>` token is displayed by its name
   * alone, so the prefix stays in the stored message without leaking into the
   * conversation; a user and a group mention read as typed.
   */
  protected mentionLabel(segment: { value: string; mention: Mention }): string {
    const mention = segment.mention;
    if (mention.kind === 'group' && mention.group && mention.token.toLowerCase().startsWith('group:')) {
      return `@${mention.group}`;
    }
    return segment.value;
  }

  /**
   * The chip's fill. A group mention carries its group's colour, so the same
   * group reads the same across the chat, the profile and the admin tables; any
   * other mention keeps the theme's `--mention` token.
   */
  protected mentionColor(mention: Mention): string | null {
    if (mention.kind !== 'group' || !mention.group) {
      return null;
    }
    return this.userService.findGroup(mention.group)?.color ?? null;
  }

  /**
   * Black or white, whichever holds up on the chip's own fill. Group colours are
   * picked freely in the admin panel, so a fixed white label disappears on a pale
   * one; the relative luminance decides per colour.
   */
  protected mentionForeground(mention: Mention): string {
    const color = this.mentionColor(mention);
    if (!color) {
      return '#ffffff';
    }

    const luminance = relativeLuminance(color);
    return luminance === null || luminance > 0.55 ? '#111827' : '#ffffff';
  }

  /** The dialog title: the person's name, the group, or a generic label. */
  protected mentionTitle(mention: Mention): string {
    if (mention.kind === 'user') {
      const user = mention.userId ? this.userService.getUserById(mention.userId) : undefined;
      return user?.name || user?.username || 'Usuário desconhecido';
    }

    if (mention.kind === 'group') {
      const name = mention.group ?? '';
      return this.userService.findGroup(name)?.name ?? 'Grupo desconhecido';
    }

    return 'Todos';
  }

  /**
   * Opens the profile of the user whose name was clicked. The dialog is imported
   * on demand for the same reason the mention dialog is: `zContent` needs the
   * component type up front. Only the public-room call sites pass
   * `canSendMessage`, since a DM is already the conversation with that person.
   */
  protected async openUserInfo(userId: string, canSendMessage = !this.dm()): Promise<void> {
    const { UserInfoDialogComponent } = await import(
      '@/components/dialog/user-info/user-info-dialog.component'
    );

    this.dialogService.create<unknown, UserInfoDialogData>({
      zContent: UserInfoDialogComponent,
      zData: { userId, canSendMessage },
      zHideFooter: true,
      zWidth: '24rem',
    });
  }

  protected presence(userId: string): { class: string; label: string } | null {
    return this.userService.presence(userId);
  }

  protected toggleNotifications(roomId: string): void {
    this.notifications.toggleBlock(roomId);
  }

  /** Reopens the public room list from the header control. */
  protected showRoomList(): void {
    this.listState.show();
  }

  /**
   * Whether the caret sits in a text field that is not the composer. The focus
   * effect declines to move it in that case, so a navigation that lands while the
   * user is typing in the conversation search does not steal the keystroke.
   */
  private hasFocusElsewhere(): boolean {
    const active = this.document.activeElement;
    if (!(active instanceof HTMLElement) || active === this.document.body) {
      return false;
    }

    if (active.closest('chat-message-input')) {
      return false;
    }

    return (
      active.isContentEditable ||
      active instanceof HTMLTextAreaElement ||
      active instanceof HTMLSelectElement ||
      (active instanceof HTMLInputElement && active.type !== 'button')
    );
  }

  /** Row identity for the virtual for-loop; index is stable for an append-only list. */
  protected trackRow(index: number): number {
    return index;
  }

  protected send(payload: OutgoingMessage): void {
    this.stopTyping();

    const roomId = this.roomId();
    if (!roomId) {
      return;
    }

    // The composer is locked in a read-only room, but a queued payload — a
    // parked retry from before the permission changed, say — must not slip past
    // it. The server refuses the message anyway; this keeps the UI honest.
    if (!this.canSend()) {
      this.pendingSend.set(null);
      return;
    }

    // Files cannot ride the socket, which carries text frames only, so a send
    // with attachments goes over the batch endpoint instead.
    if (payload.files.length > 0) {
      this.sendBatch(roomId, payload);
      return;
    }

    // A closed socket is the only failure path here — the composer already
    // rejects empty or oversized content. Park the payload instead of dropping
    // it; a second failure while still offline replaces it, so nothing typed is
    // lost.
    if (!this.socket.sendMessage(roomId, payload.content, payload.replyToId)) {
      this.pendingSend.set(payload);
      return;
    }

    this.pendingSend.set(null);

    // Sending re-attaches the viewport even if it had been scrolled up: the
    // point of sending is to see what you sent.
    this.intent.set('always');

    // The sidebar preview is patched locally because the server excludes the
    // sender from the broadcast, so this message never comes back as a frame.
    this.conversations.noteSent(roomId, payload.content);

    const replyTo = this.replyTarget();
    const message: MessageBroadcast = {
      // The server assigns the real id; the optimistic copy only needs an id that
      // cannot collide with a stored row. An empty string is that: every stored
      // id is a UUID, and the copy is replaced when history is reloaded.
      id: '',
      room_id: roomId,
      author: this.currentUserId ?? '',
      content: payload.content,
      is_file: false,
      reply_to: replyTo && replyTo.id === payload.replyToId ? replyTo : undefined,
      sentAt: new Date().toISOString(),
    };
    this.replyTarget.set(null);

    this.messages.update(current => [...current, message]);
  }

  /**
   * Uploads the staged files and sends them as one batch. A file cannot ride the
   * socket, which carries text frames only, so each is uploaded first and the
   * batch references it by id. The server excludes the sender from the socket
   * broadcast, so the response is what puts the batch on screen.
   */
  private sendBatch(roomId: string, payload: OutgoingMessage): void {
    forkJoin(payload.files.map(file => this.fileService.uploadRoomFile(roomId, file))).subscribe({
      next: uploads => {
        const messages: BatchMessageInput[] = uploads.map((upload, index) => ({
          // The composer's text rides on the first file only; the rest travel as
          // attachment-only messages.
          content: index === 0 ? payload.content : '',
          is_file: true,
          file_id: upload.id,
          // A reply quotes one message, so it rides on the first entry too.
          reply_to_id: index === 0 ? payload.replyToId : null,
        }));

        this.roomService.sendBatch(roomId, messages).subscribe({
          next: sent => {
            this.pendingSend.set(null);
            this.intent.set('always');
            this.replyTarget.set(null);
            this.messages.update(current => [...current, ...sent]);

            // The batch response puts the messages on screen, but the socket
            // never echoes them back, so the sidebar preview is patched here —
            // from the last stored message, which is the one the list shows.
            const last = sent[sent.length - 1];
            if (last) {
              this.conversations.noteSent(roomId, last.content, true);
            }
          },
          error: () => this.pendingSend.set(payload),
        });
      },
      error: () => this.pendingSend.set(payload),
    });
  }

  protected retry(): void {
    const pending = this.pendingSend();
    if (pending) {
      this.send(pending);
    }
  }

  /**
   * Relays the local typing state. A "started" frame is sent on the first
   * keystroke and refreshed while the user keeps typing, so the receiver's
   * timeout cannot expire mid-sentence; a "stopped" frame follows a short idle
   * pause. The room is captured when the frame is sent, so a room change cannot
   * clear the wrong conversation.
   */
  protected onTyping(typing: boolean): void {
    const roomId = this.roomId();
    if (!roomId) {
      return;
    }

    // A read-only room has no composer to type into, and the server refuses the
    // message anyway, so no typing frame is relayed for it.
    if (!this.canSend()) {
      return;
    }

    if (!typing) {
      this.stopTyping();
      return;
    }

    const now = Date.now();
    if (this.typingRoomId !== roomId || now - this.typingSentAt >= TYPING_REFRESH_MS) {
      this.socket.sendTyping(roomId, true);
      this.typingRoomId = roomId;
      this.typingSentAt = now;
    }

    if (this.typingStopTimer !== null) {
      clearTimeout(this.typingStopTimer);
    }
    this.typingStopTimer = setTimeout(() => this.stopTyping(), TYPING_IDLE_MS);
  }

  private stopTyping(): void {
    if (this.typingStopTimer !== null) {
      clearTimeout(this.typingStopTimer);
      this.typingStopTimer = null;
    }

    if (this.typingRoomId === null) {
      return;
    }

    this.socket.sendTyping(this.typingRoomId, false);
    this.typingRoomId = null;
  }

  /**
   * Moves the viewport to the newest message once it exists.
   *
   * Two things have to be true, and both were failing separately:
   *
   * 1. The viewport must exist. The request comes from a data callback that runs
   *    while `loading()` is still true, so the scroller is not in the DOM yet and
   *    a direct call there finds `undefined`. Tracking `viewport()` means this
   *    runs again the moment it resolves.
   *
   * 2. The scroller must know its own size. A fresh virtual viewport has no
   *    measured height, and with none it has no scroll range to scroll, so the
   *    call silently lands at the top. `checkViewportSize` forces the
   *    measurement before the jump.
   */
  private scrollWhenReady(): void {
    effect(() => {
      const viewport = this.viewport();
      const intent = this.intent();
      const count = this.messageRows().length;

      if (!viewport || !intent || count === 0) {
        return;
      }

      // A reader scrolled up in history should not be yanked down by an incoming
      // message; opening the room or sending should always jump.
      if (intent === 'if-following' && viewport.measureScrollOffset('bottom') > STICK_THRESHOLD_PX) {
        this.intent.set(null);
        return;
      }

      this.intent.set(null);

      // afterNextRender needs an explicit injector: this runs inside an effect,
      // whose callback executes outside any injection context.
      afterNextRender(
        () => this.jumpToEnd(viewport, count - 1),
        { injector: this.injector },
      );
    });
  }

  private jumpToEnd(viewport: CdkVirtualScrollViewport, index: number): void {
    viewport.checkViewportSize();
    viewport.scrollToIndex(index, 'auto');

    // Scroll by index first so the scroller knows which range to render, then
    // settle on the true bottom. The fixed-size strategy estimates total height
    // from a uniform item size, so the index only gets close; the element's own
    // scrollHeight is the scroller's real total and needs no such estimate.
    requestAnimationFrame(() => {
      const element = viewport.elementRef.nativeElement;
      element.scrollTop = element.scrollHeight;
    });
  }
}
