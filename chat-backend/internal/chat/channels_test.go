package chat

import (
	"context"
	"testing"

	"chat-backend/internal/models"
)

// fakeListRepo serves a fixed room list, which is all the available-channels
// path reads.
type fakeListRepo struct {
	Repository
	rooms []models.RoomResponse
}

func (f *fakeListRepo) ListRooms(context.Context) ([]models.RoomResponse, error) {
	return f.rooms, nil
}

// fakeRoomPermissions separates the two per-room answers, because a room can be
// readable and not writable — that is exactly the read-only case the client
// needs to know about.
type fakeRoomPermissions struct {
	canView map[string]bool
	canSend map[string]bool
}

func (f *fakeRoomPermissions) Can(context.Context, string, string) (bool, error) {
	return false, nil
}

func (f *fakeRoomPermissions) List(context.Context, string) ([]string, error) {
	return nil, nil
}

func (f *fakeRoomPermissions) CanViewRoom(_ context.Context, _, roomID string) (bool, error) {
	return f.canView[roomID], nil
}

func (f *fakeRoomPermissions) CanSendRoom(_ context.Context, _, roomID string) (bool, error) {
	return f.canSend[roomID], nil
}

// A read-only room stays in the list — the user may read it — but reports
// CanSend false so the client can lock its composer instead of letting a message
// be typed and rejected.
func TestAvailableChannelsReportReadOnlyRooms(t *testing.T) {
	repo := &fakeListRepo{rooms: []models.RoomResponse{
		{ID: "open", Name: "open", IsDM: false},
		{ID: "readonly", Name: "readonly", IsDM: false},
		{ID: "hidden", Name: "hidden", IsDM: false},
	}}
	perms := &fakeRoomPermissions{
		canView: map[string]bool{"open": true, "readonly": true, "hidden": false},
		canSend: map[string]bool{"open": true, "readonly": false, "hidden": true},
	}
	service := NewService(repo, nil, perms)

	rooms, err := service.GetAvailableChannels(context.Background(), "user")
	if err != nil {
		t.Fatalf("GetAvailableChannels: %v", err)
	}

	if len(rooms) != 2 {
		t.Fatalf("rooms = %v; want the two viewable rooms", rooms)
	}

	byID := make(map[string]models.RoomResponse, len(rooms))
	for _, room := range rooms {
		byID[room.ID] = room
	}

	if !byID["open"].CanSend {
		t.Fatalf("open room CanSend = false; want true")
	}
	if byID["readonly"].CanSend {
		t.Fatalf("read-only room CanSend = true; want false")
	}
	if _, ok := byID["hidden"]; ok {
		t.Fatalf("a room the user may not view was listed: %v", rooms)
	}
}
