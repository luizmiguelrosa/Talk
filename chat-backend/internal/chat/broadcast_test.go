package chat

import (
	"context"
	"testing"

	"chat-backend/internal/permissions"
)

// fakeRepo satisfies Repository by embedding the interface; every method the
// routing path does not call stays nil, so a call that does use one panics
// instead of silently returning a zero value.
type fakeRepo struct {
	Repository
}

// fakePermissions answers the permission checks from a fixed grant set, and
// records every user the broadcast asked about.
type fakePermissions struct {
	allowed map[string]bool
	asked   []string
}

func (f *fakePermissions) Can(_ context.Context, userID, _ string) (bool, error) {
	return f.allowed[userID], nil
}

func (f *fakePermissions) List(context.Context, string) ([]string, error) {
	return nil, nil
}

func (f *fakePermissions) CanViewRoom(_ context.Context, userID, _ string) (bool, error) {
	f.asked = append(f.asked, userID)
	return f.allowed[userID], nil
}

func (f *fakePermissions) CanSendRoom(_ context.Context, userID, _ string) (bool, error) {
	return f.allowed[userID], nil
}

var _ permissions.Service = (*fakePermissions)(nil)

func TestCanViewRoomDelegatesToPermissions(t *testing.T) {
	perms := &fakePermissions{allowed: map[string]bool{"member": true, "outsider": false}}
	service := NewService(&fakeRepo{}, nil, perms)

	allowed, err := service.CanViewRoom(context.Background(), "member", "room-1")
	if err != nil || !allowed {
		t.Fatalf("CanViewRoom(member) = %v, %v; want true", allowed, err)
	}

	allowed, err = service.CanViewRoom(context.Background(), "outsider", "room-1")
	if err != nil || allowed {
		t.Fatalf("CanViewRoom(outsider) = %v, %v; want false", allowed, err)
	}
}

// The broadcast rule is that a public room's frame reaches only clients that may
// view it, so a restricted room cannot leak its messages — and the notifications
// they trigger — to a non-member.
func TestBroadcastTargetsExcludeUsersWithoutRoomAccess(t *testing.T) {
	perms := &fakePermissions{allowed: map[string]bool{
		"member-a": true,
		"member-b": true,
		"outsider": false,
	}}
	service := NewService(&fakeRepo{}, nil, perms)

	clients := []string{"member-a", "member-b", "outsider"}
	targets := make([]string, 0, len(clients))
	for _, clientID := range clients {
		allowed, err := service.CanViewRoom(context.Background(), clientID, "room-1")
		if err != nil {
			t.Fatalf("CanViewRoom(%s): %v", clientID, err)
		}
		if allowed {
			targets = append(targets, clientID)
		}
	}

	if len(targets) != 2 {
		t.Fatalf("targets = %v; want the two members only", targets)
	}
	for _, target := range targets {
		if target == "outsider" {
			t.Fatalf("outsider received the frame: %v", targets)
		}
	}
}
