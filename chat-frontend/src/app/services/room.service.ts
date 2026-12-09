import { Injectable } from "@angular/core";
import { Observable } from "rxjs";
import { ApiService } from "./api.service";

@Injectable({ providedIn: 'root' })
export class RoomService {
  constructor(private api: ApiService) {}

  createRoom(name: string): Observable<RoomResponse> {
    return this.api.post<RoomResponse>(
      '/rooms',
      { name, is_dm: false }
    );
  }

  createDM(receiverId: string): Observable<RoomResponse> {
    return this.api.post<RoomResponse>(
      '/rooms/dm',
      { receiver_id: receiverId }
    );
  }

  getPublicRooms(): Observable<RoomResponse[]> {
    return this.api.get<RoomResponse[]>('/rooms');
  }

  getUserDMs(): Observable<DMRoomResponse[]> {
    return this.api.get<DMRoomResponse[]>('/rooms/dm');
  }

  	getRoomHistory(roomId: string): Observable<MessageBroadcast[]> {
  		return this.api.get<MessageBroadcast[]>(
  			`/history?room_id=${roomId}`
  		);
  	}

  	/** One message by id, used to quote a message that lives in another room. */
  	getMessage(messageId: string): Observable<MessageBroadcast> {
  		return this.api.get<MessageBroadcast>(`/messages/${messageId}`);
  	}

  /**
   * Sends several messages in one request. Each entry may reference a file
   * uploaded beforehand through the room's file endpoint.
   */
  sendBatch(
    roomId: string,
    messages: BatchMessageInput[]
  ): Observable<MessageBroadcast[]> {
    return this.api.post<MessageBroadcast[]>('/messages/batch', {
      room_id: roomId,
      messages,
    });
  }
}
