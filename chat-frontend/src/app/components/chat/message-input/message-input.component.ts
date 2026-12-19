import { DOCUMENT } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  Injector,
  OnDestroy,
  OnInit,
  afterNextRender,
  computed,
  inject,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';

import { NgIcon, provideIcons } from '@ng-icons/core';
import { lucidePaperclip, lucideSend, lucideUsers, lucideX } from '@ng-icons/lucide';

import { ZardButtonComponent } from '@/shared/components/button';
import { ZardTextareaComponent } from '@/shared/components/textarea/textarea.component';
import { activeMentionQuery, type MentionQuery } from '@/shared/utils/mentions';

import { UserAvatarComponent } from '@/components/shared/user-avatar/user-avatar.component';

import { AuthService } from '@/services/auth.service';
import { UserService } from '@/services/user.service';

/** A file staged for sending, with the bits its card needs to render. */
interface StagedFile {
  /** Stable identity for the `@for` track, so removing one does not shuffle the rest. */
  id: number;
  file: File;
  /** Object URL for an image, so the card can show a preview; null otherwise. */
  previewUrl: string | null;
  /** Uppercased extension for the format label, e.g. PDF, JS, TXT, CSV. */
  label: string;
}

/** What the composer hands to the room when the user sends. */
export interface OutgoingMessage {
  content: string;
  files: File[];
  /** The message this one quotes, if the user chose Reply. A UUID v7 from the server. */
  replyToId?: string | null;
}

/** A row in the mention autocomplete. */
interface MentionOption {
  /** The token inserted after `@`. */
  token: string;
  label: string;
  detail: string;
  kind: MentionKind;
  /** The mentioned user, or null for the `@all` and group rows. */
  userId: string | null;
}

/** How many autocomplete rows are offered at once. */
const MAX_MENTION_OPTIONS = 8;
/** Above this length the composer shows the remaining-character counter. */
const COUNTER_VISIBLE_AFTER = 400;
/** A mention token cannot carry whitespace, so only these names are offered. */
const MENTION_SAFE_NAME = /^[A-Za-z0-9._-]+$/;

/**
 * Whether a keystroke is ordinary typing, as opposed to a shortcut, a modifier
 * on its own, or a key that moves around or activates something.
 *
 * `key` rather than `code`: a dead key, an input-method composition and a
 * non-Latin layout all produce a `key` of the single character they will type,
 * which is exactly the case that must move the caret into the composer. Every
 * named key (`Shift`, `ArrowLeft`, `F5`, `Escape`) has a `key` longer than one
 * character, so length is what separates them.
 */
function isTypableKey(event: KeyboardEvent): boolean {
  // A modified key belongs to a shortcut the browser or the OS owns; stealing
  // Ctrl+A or Alt+Tab would break both.
  if (event.ctrlKey || event.metaKey || event.altKey) {
    return false;
  }

  return event.key.length === 1;
}

/**
 * Elements that keep their own keystrokes, so a letter typed into one must never
 * be pulled into the composer.
 *
 * Two very different things are protected here, for two different reasons:
 *
 * - An open dialog. It is a form the user chose to fill, and having a keystroke
 *   teleport to a composer behind it would make the form impossible to use.
 *   Matching the whole overlay container also covers the confirm dialogs.
 * - The conversation search. It is the one text field that lives on the same
 *   screen as the composer, so pulling its keystrokes away would leave it
 *   permanently unusable — the user would have to click it again for every
 *   letter. Everything else on the screen yields to the composer, which is the
 *   point: a keystroke that would otherwise be thrown away by a button, a link
 *   or the page body lands in the chat instead.
 */
const KEEPS_ITS_OWN_KEYSTROKES = ['.cdk-overlay-container', '#sidebar-dm-search'].join(', ');

function keepsItsOwnKeystrokes(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest(KEEPS_ITS_OWN_KEYSTROKES) !== null;
}

function formatLabel(file: File): string {
  const extension = file.name.split('.').pop()?.toUpperCase() ?? '';
  const subtype = file.type.split('/')[1]?.toUpperCase() ?? '';
  return extension || subtype || 'FILE';
}

/**
 * The message composer. Typing `@` opens an autocomplete above the field: a bare
 * `@` lists `@all`, the groups, and the directory, and each further character
 * narrows the list. Arrow keys move the highlight, Enter or Tab accepts, Escape
 * dismisses. Enter in the field sends and Shift+Enter breaks the line.
 */
@Component({
  selector: 'chat-message-input',
  standalone: true,
  imports: [NgIcon, ZardButtonComponent, ZardTextareaComponent, UserAvatarComponent],
  host: {
    // The bar shares its surface with the public room list (`--composer-bar`), so
    // the two read as the same inset strip rather than two unrelated panels. The
    // old translucent `bg-background/60` made the bar change colour with
    // whatever sat behind it, which is what made the light theme look uneven.
    class: 'block shrink-0 border-t bg-composer-bar p-3 sm:p-4',
    '(paste)': 'onPaste($event)',
    '(dragover)': 'onDragOver($event)',
    '(dragleave)': 'onDragLeave($event)',
    '(drop)': 'onDrop($event)',
    '[class.ring-2]': 'dragging()',
    '[class.ring-inset]': 'dragging()',
    '[class.ring-primary]': 'dragging()',
  },
  template: `
    <div class="flex w-full flex-col gap-2">
      @if (disabled() && disabledReason(); as reason) {
        <!-- A read-only room keeps its history visible but refuses input, so the
             reason stands in place of the composer controls. -->
        <div class="flex items-center justify-center gap-2 rounded-md bg-muted px-3 py-2.5 text-sm text-muted-foreground">
          {{ reason }}
        </div>
      } @else {
      @if (replyTo(); as reply) {
        <!-- The quoted message sits above the field; cancelling drops it without
             touching what is already typed. -->
        <div class="flex items-center gap-2 rounded-md bg-muted p-2">
          <div class="flex min-w-0 flex-1 items-center gap-2">
            <span class="shrink-0 text-xs font-medium text-muted-foreground">Respondendo a</span>
            <span class="shrink-0 truncate text-sm">{{ quoteAuthor(reply) }}</span>
            <span class="min-w-0 truncate text-xs text-muted-foreground">{{ quoteText(reply) }}</span>
          </div>
          <button
            z-button
            zType="ghost"
            zSize="icon-sm"
            type="button"
            class="shrink-0"
            aria-label="Cancelar resposta"
            title="Cancelar resposta"
            (click)="cancelReply.emit()"
          >
            <ng-icon name="lucideX" class="size-4" />
          </button>
        </div>
      }

      @if (files().length > 0) {
        <!-- Staged attachments sit above the field, each removable on its own. -->
        <ul class="flex flex-wrap gap-2">
          @for (item of files(); track item.id) {
            <li class="flex w-24 flex-col overflow-hidden rounded-lg border bg-card">
              <div class="relative">
                <button
                  type="button"
                  class="absolute top-1 right-1 z-10 grid size-5 place-items-center rounded-full bg-background/80 text-muted-foreground shadow-sm transition-colors hover:bg-destructive hover:text-destructive-foreground"
                  [attr.aria-label]="'Remover ' + item.file.name"
                  [attr.title]="'Remover ' + item.file.name"
                  (click)="removeFile(item.id)"
                >
                  <ng-icon name="lucideX" class="size-3" />
                </button>

                <div class="grid h-16 w-full place-items-center overflow-hidden bg-muted">
                  @if (item.previewUrl; as url) {
                    <img [src]="url" [alt]="item.file.name" class="size-full object-cover" />
                  } @else {
                    <span class="text-xs font-semibold tracking-wide text-muted-foreground">{{ item.label }}</span>
                  }
                </div>
              </div>

              <span class="truncate px-1.5 py-1 text-[10px] text-muted-foreground">{{ item.file.name }}</span>
            </li>
          }
        </ul>
      }

      <div class="flex items-end gap-2">
        <input #picker type="file" multiple hidden (change)="onFilesPicked($event)" />

        <button
          z-button
          zType="ghost"
          zSize="icon-lg"
          zShape="circle"
          type="button"
          class="mb-0.5 shrink-0"
          aria-label="Anexar arquivo"
          title="Anexar arquivo"
          (click)="openPicker()"
        >
          <ng-icon name="lucidePaperclip" />
        </button>

        <div class="relative min-w-0 flex-1">
          <!-- Anchored to the field's own box so the list opens directly above it.
               Mousedown is prevented on a row, so choosing one does not blur the
               field and close the list before the selection is applied. -->
          @if (mentionQuery() && mentionOptions().length > 0) {
            <ul
              class="absolute bottom-full left-0 z-20 mb-2 max-h-64 w-72 overflow-auto rounded-lg border bg-popover p-1 text-popover-foreground shadow-md"
              role="listbox"
              aria-label="Menções"
            >
              @for (option of mentionOptions(); track option.token; let i = $index) {
                <li role="presentation">
                  <button
                    type="button"
                    role="option"
                    [attr.aria-selected]="i === selectedIndex()"
                    class="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm transition-colors hover:bg-accent hover:text-accent-foreground"
                    [class.bg-accent]="i === selectedIndex()"
                    [class.text-accent-foreground]="i === selectedIndex()"
                    (mousedown)="selectMention(option, $event)"
                  >
                    @if (option.userId; as userId) {
                      <app-user-avatar [userId]="userId" [name]="option.label" />
                    } @else {
                      <span
                        class="grid size-6 shrink-0 place-items-center rounded-full bg-muted text-xs font-semibold text-muted-foreground"
                      >
                        <ng-icon name="lucideUsers" class="size-3.5" />
                      </span>
                    }
                    <span class="min-w-0 flex-1 truncate">{{ option.label }}</span>
                    <span class="shrink-0 truncate text-xs text-muted-foreground">{{ option.detail }}</span>
                  </button>
                </li>
              }
            </ul>
          }

          <textarea
            z-textarea
            #field
            rows="1"
            class="max-h-32 min-h-11 w-full resize-none rounded-2xl py-2.5"
            [value]="value()"
            (input)="onInput($event)"
            (keydown)="onKeydown($event)"
            (keyup)="onCaretMove()"
            (click)="onCaretMove()"
            (blur)="closeMentions()"
            placeholder="Escreva uma mensagem"
            aria-label="Mensagem"
            [disabled]="disabled()"
          ></textarea>
        </div>

        <button
          z-button
          zType="default"
          zSize="icon-lg"
          zShape="circle"
          type="button"
          class="mb-0.5 shrink-0"
          aria-label="Enviar"
          title="Enviar"
          [zDisabled]="!canSend()"
          (click)="submit()"
        >
          <ng-icon name="lucideSend" />
        </button>
      </div>

      @if (value().length > counterVisibleAfter) {
        <p class="w-full text-right text-xs tabular-nums" [class.text-destructive]="overLimit()">
          {{ value().length }}/{{ maxLength }}
        </p>
      }
      }
    </div>
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
  viewProviders: [provideIcons({ lucidePaperclip, lucideSend, lucideUsers, lucideX })],
})
export class MessageInputComponent implements OnInit, OnDestroy {
  private readonly userService = inject(UserService);
  private readonly authService = inject(AuthService);
  private readonly injector = inject(Injector);
  private readonly document = inject(DOCUMENT);

  readonly disabled = input(false);
  /**
   * Why the composer is locked, shown above the field. It is only set when the
   * room refuses messages — a read-only public room — so the user is told the
   * conversation is only visible to them instead of finding a dead field.
   */
  readonly disabledReason = input<string | null>(null);
  /** A direct message has no audience for `@all`, so it is not offered there. */
  readonly isDm = input(false);
  readonly replyTo = input<ReplyReference | null>(null);
  readonly send = output<OutgoingMessage>();
  /** Emitted on every keystroke; the room throttles it into typing frames. */
  readonly typing = output<boolean>();
  readonly cancelReply = output<void>();

  protected readonly counterVisibleAfter = COUNTER_VISIBLE_AFTER;
  protected readonly maxLength = 500;

  protected readonly value = signal('');
  protected readonly files = signal<StagedFile[]>([]);
  protected readonly dragging = signal(false);
  protected readonly mentionQuery = signal<MentionQuery | null>(null);
  protected readonly selectedIndex = signal(0);

  private readonly picker = viewChild<ElementRef<HTMLInputElement>>('picker');
  private readonly field = viewChild<ElementRef<HTMLTextAreaElement>>('field');
  private nextFileId = 0;

  /**
   * Focuses the field when the user starts typing anywhere else on the page.
   *
   * A chat window is a place people start typing in without clicking first, and
   * a keystroke that went nowhere is lost input. The listener is on `document`
   * in the capture phase and only reacts when the keystroke would otherwise be
   * thrown away: the composer must be unlocked, no dialog may be open, the
   * conversation search must not be the target, and the key must produce a
   * character rather than being a shortcut, a modifier or a navigation key.
   */
  private readonly onGlobalKeydown = (event: KeyboardEvent): void => {
    if (this.disabled() || this.ownsFocus(event.target) || !isTypableKey(event)) {
      return;
    }

    const field = this.field()?.nativeElement;
    if (!field) {
      return;
    }

    // The character is typed into the field rather than swallowed: focusing in
    // the capture phase, before the default action, is what lets the same
    // keystroke land in the field instead of vanishing.
    field.focus();
  };

  protected readonly overLimit = computed(() => this.value().length > this.maxLength);

  /** A file alone is a valid send: its caption may be empty. */
  protected readonly canSend = computed(
    () =>
      (this.value().trim().length > 0 || this.files().length > 0) && !this.overLimit() && !this.disabled(),
  );

  /**
   * The rows offered for the current query. `@all` comes first and is a candidate
   * while the term is a prefix of it, so a bare `@` lists it alongside the rest;
   * a group is offered as `@group:<name>`; everyone else is matched on username
   * or display name. A direct message has no audience for `@all`, so it is left
   * out there.
   */
  protected readonly mentionOptions = computed<MentionOption[]>(() => {
    const query = this.mentionQuery();
    if (!query) {
      return [];
    }

    const term = query.query.toLowerCase();
    const currentUserId = this.authService.getUserId();
    const options: MentionOption[] = [];

    if (!this.isDm() && 'all'.includes(term)) {
      options.push({ token: 'all', label: 'Todos', detail: 'Mencionar todos', kind: 'all', userId: null });
    }

    for (const group of this.userService.groups()) {
      // A mention token cannot carry whitespace, so a group name with a space is
      // not offered: typing it would chip only the first word.
      if (!MENTION_SAFE_NAME.test(group.name)) {
        continue;
      }

      // The token is the bare name, matching how the segmenter resolves a group
      // and how `@role:` used to read. The stored message therefore carries
      // `@Admin`, not `@group:Admin`.
      const lowerName = group.name.toLowerCase();
      if (term === '' || lowerName.includes(term)) {
        options.push({
          token: group.name,
          label: group.name,
          detail: 'Mencionar grupo',
          kind: 'group',
          userId: null,
        });
      }
    }

    for (const user of this.userService.users()) {
      // Mentioning yourself is what `@all` already covers, so it is left out.
      if (user.id === currentUserId) {
        continue;
      }

      if (user.username.toLowerCase().includes(term) || user.name.toLowerCase().includes(term)) {
        options.push({
          token: user.username,
          label: user.name || user.username,
          detail: `@${user.username}`,
          kind: 'user',
          userId: user.id,
        });
      }
    }

    return options.slice(0, MAX_MENTION_OPTIONS);
  });

  constructor() {
    // The directory and the group roster back the autocomplete. The room view
    // loads both too, and `loadOnce` makes the second call a no-op.
    this.userService.loadOnce().subscribe({ error: () => undefined });
    this.userService.loadGroupsOnce().subscribe({ error: () => undefined });
  }

  ngOnInit(): void {
    // Capture phase, so the focus lands before the browser's default action and
    // the same keystroke is typed into the composer instead of being dropped by
    // the element that had focus.
    this.document.addEventListener('keydown', this.onGlobalKeydown, true);
  }

  /**
   * Whether the keystroke belongs somewhere other than the composer — an open
   * dialog, the conversation search, or this component's own controls.
   */
  private ownsFocus(target: EventTarget | null): boolean {
    if (keepsItsOwnKeystrokes(target)) {
      return true;
    }

    const host = this.field()?.nativeElement.closest('chat-message-input');
    return host instanceof Node && target instanceof Node && host.contains(target);
  }

  ngOnDestroy(): void {
    this.document.removeEventListener('keydown', this.onGlobalKeydown, true);
    this.releasePreviews();
  }

  /**
   * Puts the caret in the composer. Called by the room when a conversation is
   * opened, so the first keystroke after navigating lands in the chat rather
   * than being lost with whatever had focus before.
   *
   * It is a method rather than the room reaching into the DOM: the textarea is
   * this component's own viewChild, and a document-wide lookup would break as
   * soon as two composers existed.
   */
  focusField(): void {
    const textarea = this.field()?.nativeElement;
    if (!textarea) {
      return;
    }

    // A detached element cannot take focus, and focusing one would leave the
    // document with no active element at all — the caret would silently go
    // nowhere. This is the case a fresh route leaves behind for a frame.
    if (!textarea.isConnected) {
      return;
    }

    textarea.focus();
    // The caret goes to the end of whatever was already typed, which is what a
    // click into the field would do.
    const end = textarea.value.length;
    textarea.setSelectionRange(end, end);
  }

  protected onInput(event: Event): void {
    const textarea = event.target as HTMLTextAreaElement;
    this.value.set(textarea.value);
    this.refreshMentionQuery(textarea);
    this.typing.emit(textarea.value.length > 0);
  }

  /** Re-reads the mention under the caret after the caret itself moved. */
  protected onCaretMove(): void {
    const textarea = this.field()?.nativeElement;
    if (!textarea) {
      return;
    }
    this.refreshMentionQuery(textarea);
  }

  protected onKeydown(event: KeyboardEvent): void {
    const options = this.mentionOptions();
    const open = this.mentionQuery() !== null && options.length > 0;

    if (open) {
      switch (event.key) {
        case 'ArrowDown':
          event.preventDefault();
          this.moveSelection(1);
          return;
        case 'ArrowUp':
          event.preventDefault();
          this.moveSelection(-1);
          return;
        case 'Enter':
        case 'Tab':
          event.preventDefault();
          this.selectMention(options[this.selectedIndex()] ?? options[0], event);
          return;
        case 'Escape':
          event.preventDefault();
          this.closeMentions();
          return;
      }
    }

    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      this.submit();
    }
  }

  /**
   * Replaces the token under the caret with the chosen mention. The caret is
   * restored after the value binding rewrites the field, which would otherwise
   * leave it at the end of the text.
   */
  protected selectMention(option: MentionOption, event: Event): void {
    // Keeps focus in the field: a plain click would blur it and close the list
    // before the selection is applied.
    event.preventDefault();

    const query = this.mentionQuery();
    if (!query) {
      return;
    }

    const value = this.value();
    const before = value.slice(0, query.start);
    const after = value.slice(query.end);
    const inserted = `@${option.token} `;
    const next = `${before}${inserted}${after}`;

    this.value.set(next);
    this.closeMentions();
    this.typing.emit(true);

    const caret = before.length + inserted.length;
    afterNextRender(
      () => {
        const textarea = this.field()?.nativeElement;
        if (textarea) {
          textarea.focus();
          textarea.setSelectionRange(caret, caret);
        }
      },
      { injector: this.injector },
    );
  }

  protected closeMentions(): void {
    if (this.mentionQuery() !== null) {
      this.mentionQuery.set(null);
    }
    if (this.selectedIndex() !== 0) {
      this.selectedIndex.set(0);
    }
  }

  protected quoteText(message: ReplyReference): string {
    if (message.is_file) {
      return 'Arquivo';
    }
    return message.content.slice(0, 60);
  }

  /** The quoted message's author: the directory resolves everyone but the sender. */
  protected quoteAuthor(message: ReplyReference): string {
    if (!message.author) {
      return 'Você';
    }
    if (message.author === this.authService.getUserId()) {
      return 'Você';
    }
    return this.userService.displayName(message.author);
  }

  protected submit(): void {
    // Belt and braces: the template already hides the controls and disables the
    // field, but a staged payload must never leave a read-only room.
    if (this.disabled()) {
      return;
    }

    const content = this.value().trim();
    if ((!content && this.files().length === 0) || this.overLimit()) {
      return;
    }

    this.send.emit({
      content,
      files: this.files().map(item => item.file),
      replyToId: this.replyTo()?.id ?? null,
    });

    this.value.set('');
    this.closeMentions();
    this.clearFiles();
    this.typing.emit(false);
  }

  /** Ctrl+V: a file on the clipboard is staged instead of pasted as text. */
  protected onPaste(event: ClipboardEvent): void {
    if (this.disabled()) {
      return;
    }

    const files = Array.from(event.clipboardData?.files ?? []);
    if (files.length === 0) {
      return;
    }

    event.preventDefault();
    this.addFiles(files);
  }

  protected onDragOver(event: DragEvent): void {
    if (this.disabled()) {
      return;
    }

    // Only claim the drop when files are being dragged, so dragging selected
    // text into the textarea still behaves normally.
    if (!event.dataTransfer || !Array.from(event.dataTransfer.types).includes('Files')) {
      return;
    }

    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
    this.dragging.set(true);
  }

  protected onDragLeave(event: DragEvent): void {
    // dragleave also fires while moving between child elements; only clear the
    // highlight once the pointer has actually left the composer.
    const next = event.relatedTarget as Node | null;
    if (next && (event.currentTarget as Node).contains(next)) {
      return;
    }

    this.dragging.set(false);
  }

  protected onDrop(event: DragEvent): void {
    event.preventDefault();
    this.dragging.set(false);

    const files = Array.from(event.dataTransfer?.files ?? []);
    if (files.length > 0) {
      this.addFiles(files);
    }
  }

  protected openPicker(): void {
    if (this.disabled()) {
      return;
    }

    this.picker()?.nativeElement.click();
  }

  protected onFilesPicked(event: Event): void {
    const input = event.target as HTMLInputElement;
    this.addFiles(Array.from(input.files ?? []));
    // Reset so picking the same file again still fires a change event.
    input.value = '';
  }

  protected removeFile(id: number): void {
    const removed = this.files().find(item => item.id === id);
    if (removed?.previewUrl) {
      URL.revokeObjectURL(removed.previewUrl);
    }

    this.files.update(current => current.filter(item => item.id !== id));
  }

  private refreshMentionQuery(textarea: HTMLTextAreaElement): void {
    const caret = textarea.selectionStart ?? textarea.value.length;
    this.mentionQuery.set(activeMentionQuery(textarea.value, caret));
    // A new query means a new list, so the highlight starts at the top.
    this.selectedIndex.set(0);
  }

  private moveSelection(delta: number): void {
    const count = this.mentionOptions().length;
    if (count === 0) {
      return;
    }

    this.selectedIndex.update(index => (index + delta + count) % count);
  }

  private addFiles(files: File[]): void {
    const staged = files.map(file => ({
      id: this.nextFileId++,
      file,
      previewUrl: file.type.startsWith('image/') ? URL.createObjectURL(file) : null,
      label: formatLabel(file),
    }));

    this.files.update(current => [...current, ...staged]);
  }

  private clearFiles(): void {
    this.releasePreviews();
    this.files.set([]);
  }

  private releasePreviews(): void {
    for (const item of this.files()) {
      if (item.previewUrl) {
        URL.revokeObjectURL(item.previewUrl);
      }
    }
  }
}
