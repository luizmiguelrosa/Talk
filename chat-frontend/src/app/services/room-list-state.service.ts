import { Injectable, computed, signal } from '@angular/core';

/**
 * Whether the public room list is folded away beside the conversation.
 *
 * The state lives in a service rather than in `RoomListComponent` because two
 * components drive it: the list itself carries the hide button, and the chat
 * header carries the show button *next to the room name*, which is where the
 * user looks once the list is gone. A component-to-component input would have to
 * cross two router outlets, and a query parameter would survive a reload it has
 * no business surviving.
 *
 * The window width is the other half of the condition and stays with the list,
 * which is what observes it: below 1100px the list and the conversation cannot
 * both be readable, so the option exists; above it the list is always shown and
 * this request is ignored.
 */
@Injectable({ providedIn: 'root' })
export class RoomListStateService {
  /** The user's request to keep the list folded away. */
  private readonly hidden = signal(false);

  /** Set by `RoomListComponent` while the window is narrow enough to offer it. */
  private readonly canCollapse = signal(false);

  /** Read by both sides: the list renders when this is false. */
  readonly hiddenNow = computed(() => this.canCollapse() && this.hidden());

  /**
   * The hide button is offered only where the list would otherwise be squeezed,
   * and only once a room is open — with nothing selected the list is the whole
   * screen and hiding it would leave an empty pane.
   */
  readonly collapseAvailable = computed(() => this.canCollapse() && !this.hidden());

  setCanCollapse(value: boolean): void {
    this.canCollapse.set(value);
    if (!value) {
      // Growing the window past the breakpoint restores the list, so it is never
      // left hidden for a reason the user can no longer see.
      this.hidden.set(false);
    }
  }

  hide(): void {
    this.hidden.set(true);
  }

  show(): void {
    this.hidden.set(false);
  }
}
