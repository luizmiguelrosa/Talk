import { Injectable, computed, effect, inject, signal, untracked } from '@angular/core';
import { Observable, catchError, finalize, map, of, switchMap, tap, throwError } from 'rxjs';

import { AuthService } from './auth.service';
import { RoomService } from './room.service';
import { WebSocketService } from './websocket.service';

/**
 * Single source of truth for the signed-in user's direct messages, shared by the
 * sidebar list and the "Nova conversa" picker so the two never disagree about
 * which conversations already exist.
 */
@Injectable({ providedIn: 'root' })
export class ConversationService {
  private readonly roomService = inject(RoomService);
  private readonly socket = inject(WebSocketService);
  private readonly auth = inject(AuthService);

  readonly dms = signal<DMRoomResponse[]>([]);
  readonly loading = signal(false);

  /** The sidebar's search text, shared so the rail and the list stay in step. */
  readonly search = signal('');

  /**
   * The DM list narrowed by the sidebar's search box. An empty query returns the
   * list untouched, so clearing the field restores every conversation without a
   * refetch.
   */
  readonly filteredDms = computed(() => {
    const query = this.search().trim().toLowerCase();
    const dms = this.dms();
    if (!query) {
      return dms;
    }

    return dms.filter(dm => {
      const name = dm.other_name ?? '';
      const username = dm.other_username ?? '';
      return name.toLowerCase().includes(query) || username.toLowerCase().includes(query);
    });
  });

  /**
   * The one-line preview the sidebar renders under a peer's name: the message
   * text, a file's name, or the author prefix for a group conversation. Returns
   * null when the conversation has no message yet, which is what keeps an empty
   * DM from showing a blank second line.
   */
  preview(dm: DMRoomResponse): string | null {
    if (!dm.has_last_message) {
      return null;
    }

    const content = dm.last_message_content ?? '';

    if (dm.last_message_is_file) {
      // A file message stores JSON rather than text, so the preview shows the
      // file name instead of that payload.
      try {
        const attachment = JSON.parse(content) as FileAttachment;
        return attachment.message || attachment.file_name || 'Arquivo';
      } catch {
        return 'Arquivo';
      }
    }

    return content;
  }

  constructor() {
    // Keep each conversation's preview current without refetching the directory.
    // The server skips the sender when it broadcasts, so a frame here is always
    // the other person's message; our own sends are applied by `noteSent` below.
    effect(() => {
      const incoming = this.socket.incoming();

      // The cursor resets if the buffer shrinks (a clear), so a message cannot be
      // skipped by pointing past the end of a shorter list.
      if (incoming.length < this.seenCount) {
        this.seenCount = incoming.length;
      }

      const fresh = incoming.slice(this.seenCount);
      this.seenCount = incoming.length;

      if (fresh.length === 0) {
        return;
      }

      // Reading `dms` inside `untracked` keeps this effect keyed on the socket
      // alone: the list is patched by the same effect, and tracking it would make
      // every patch re-run the loop over frames already handled.
      untracked(() => {
        for (const message of fresh) {
          this.applyLastMessage(message.room_id, {
            id: message.id,
            content: message.content,
            isFile: message.is_file === true,
            author: message.author,
            sentAt: message.sentAt,
          });
        }
      });
    });
  }

  /**
   * Records a message the user just sent. The server does not echo a sender's own
   * message back, so without this the sidebar would keep showing the previous
   * message until the list was reloaded.
   */
  noteSent(roomId: string, content: string, isFile = false): void {
    this.applyLastMessage(roomId, {
      id: '',
      content,
      isFile,
      author: this.auth.getUserId() ?? '',
      sentAt: new Date().toISOString(),
    });
  }

  /**
   * Applies a message to its conversation entry, moving it to the top so the list
   * keeps the ordering the server's `ORDER BY last_message_sent_at` produces.
   * A room that is not in the list is ignored: it is either a public room or a
   * conversation this user is not part of.
   */
  private applyLastMessage(
    roomId: string,
    message: { id: string; content: string; isFile: boolean; author: string; sentAt?: string | null },
  ): void {
    const current = this.dms();
    const index = current.findIndex(dm => dm.id === roomId);
    if (index < 0) {
      return;
    }

    const updated: DMRoomResponse = {
      ...current[index],
      has_last_message: true,
      last_message_id: message.id,
      last_message_content: message.content,
      last_message_is_file: message.isFile,
      last_message_author: message.author,
      last_message_sent_at: message.sentAt ?? new Date().toISOString(),
    };

    const rest = current.filter((_, position) => position !== index);
    this.dms.set([updated, ...rest]);
  }

  private loaded = false;

  /** How many socket frames have already been applied, newest-last. */
  private seenCount = 0;

  /**
   * Whether the *other* person of a conversation is typing right now. Typing is
   * global state on the socket, keyed by room and author, so a conversation can
   * answer this without the room being on screen — which is what lets the sidebar
   * replace its preview line while the peer writes.
   */
  isPeerTyping(dm: DMRoomResponse): boolean {
    return this.socket
      .typing()
      .some(signal => signal.room_id === dm.id && signal.author === dm.other_user_id);
  }

  refresh(): void {
    this.loading.set(true);

    this.roomService
      .getUserDMs()
      .pipe(finalize(() => this.loading.set(false)))
      .subscribe({
        next: dms => {
          this.dms.set(dms);
          this.loaded = true;
        },
        error: () => undefined,
      });
  }

  /**
   * Opens the DM with `user`, creating it only when none exists yet. The create
   * response carries no peer fields, so they are filled from the user already in
   * hand instead of refetching the whole list.
   */
  openDirectMessage(user: UserResponse): Observable<DMRoomResponse> {
    if (!this.loaded) {
      return this.roomService.getUserDMs().pipe(
        tap(dms => {
          this.dms.set(dms);
          this.loaded = true;
        }),
        switchMap(() => this.resolve(user)),
      );
    }

    return this.resolve(user);
  }

  private resolve(user: UserResponse): Observable<DMRoomResponse> {
    const existing = this.dms().find(dm => dm.other_user_id === user.id);
    if (existing) {
      return of(existing);
    }

    return this.roomService.createDM(user.id).pipe(
      map(room => ({
        ...room,
        other_user_id: user.id,
        other_username: user.username,
        other_name: user.name,
      })),
      tap(dm => this.dms.update(dms => [dm, ...dms])),
      catchError(err => {
        // The room already existed on the server: our list was stale or the DM
        // was opened in another window. Re-read the directory and use it.
        if (err?.status !== 409) {
          return throwError(() => err);
        }

        return this.roomService.getUserDMs().pipe(
          tap(dms => {
            this.dms.set(dms);
            this.loaded = true;
          }),
          switchMap(dms => {
            const found = dms.find(dm => dm.other_user_id === user.id);
            // If it is still missing, the directory and the server disagree.
            // Completing with no value here would leave the caller hanging
            // forever, so it has to surface as an error.
            return found ? of(found) : throwError(() => new Error('dm-not-in-directory'));
          }),
        );
      }),
    );
  }
}
