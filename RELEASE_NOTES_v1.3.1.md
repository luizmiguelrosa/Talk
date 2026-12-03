# Talk v1.3.1

## Changes since v1.3.0

### Read-only rooms
- A room a user may read but not write is now **read-only** in the client instead of letting a message be typed and rejected by the server.
- `RoomResponse` carries `can_send`, set per room from the caller's `room.send` grant; `GET /rooms` returns it alongside each room, and DM entries are always `true`.
- The composer is replaced by a notice in a read-only room. Its paste, drop, file-picker, and send handlers return early, and no typing frame is relayed.
- The message context menu drops **Responder** in a read-only room, since the quote would target a composer that is not rendered.
- The room kind comes from the route's `data.roomKind` (`/chat/rooms/:id` → public, `/chat/room/:id` → DM), so a DM never flashes a locked composer while the DM list loads.
- The server remains the authority: `ProcessAndStoreMessage`, `SendBatch`, and `files.Service.ensureRoomAccess` still check `room.send`.

### Mentions
- A group is mentioned by its **bare name** — `@Admin` — matching how a person is mentioned. The explicit `@group:<name>` form still resolves, so older messages keep their chip.
- A bare token is resolved as a group **before** the directory, so `@Admin` chips as a group even when a user carries that username.
- Group mention chips take the **group's own colour**, with a black or white label chosen from the colour's relative luminance (WCAG), because the colour is picked freely in the admin panel.
- `mentionsUser` matches a bare `@name` and the legacy `@group:<name>` form against the signed-in user's own group names.
- **Mention notifications reach only room members.** The server now filters a public-room broadcast through `CanViewRoom`, so a restricted room no longer delivers to non-members, and the client drops any frame for a room it does not recognise.

### Chat composer
- The composer is one row spanning the room's width: attach button, field, and send button are flex siblings, with the field the only flexible child. The mention list anchors to the field's own box, so it follows the caret and the keyboard.
- Enter sends, Shift+Enter breaks the line. Attachments alone can be sent, with no caption.
- The file picker works: a change event reaches a real `<input type="file" multiple hidden>` that is no longer removed on destroy.
- Staged attachments render as removable cards, and their object URLs are revoked on remove, on send, and on destroy.
- Typing state is emitted per keystroke and throttled by the room into start/refresh/stop frames.

### Presence and idle detection
- Hiding the document (locked screen or hidden window) or **five minutes** without mouse or keyboard input flips the status to **Ausente**; activity restores the chosen status.
- **Minimizing the window no longer sets Ausente.** Window blur is deliberately not treated as idle: focus moves away whenever the app is minimized or simply behind another window, which reported the user as absent while they were still working.
- **Não perturbe** remains a sticky override and is never replaced by the idle detector.

### Chat bubbles
- The signed-in user's bubble no longer uses the heavy accent. Both speakers share the received bubble's surface; the own bubble (`--bubble-own`) differs only by a stronger trace of the icon hue, so a conversation reads as one thread.

### User and group previews
- Presence sits inline with the name — `Luiz Miguel ● Online` — instead of in its own row, and the avatar carries no dot, so the state appears once.
- The modal title was removed from both previews: each renders the name or group in its own body, so a header repeated it.
- Group and role chips pick a readable label colour from their own fill instead of hard-coded white, which disappeared on pale colours.
- **Enviar mensagem** is only offered when the profile was opened from a public room; a DM is already the conversation with that person.

### Permissions administration
- The **Permissões** category edits **groups**, not roles. Groups bear the permissions; a role is a display label and grants nothing.
- The category, its route, and its sidebar entry follow `groups.manage`, and `GET /admin/permissions` requires `groups.manage` (was `roles.manage`).
- Removed the dead role-permission path (`setRolePermissions`, `AdminRolePermissionsPayload`, `AdminRole.permissions`).
- `adminHomeGuard` recognises `/admin/groups`.

### Fixes
- **Bootstrap user permissions**: the seeded `system` account was assigned the display role `role-admin`, which is never seeded and grants nothing. It now joins the `admin-all`-bearing **Admin** group (`group-admin`), which is what actually grants `admin.all`. The revive path does the same.
- **Notification privacy**: `NotificationService` keeps a `foreignRooms` set and drops frames for rooms the user does not belong to, so a private conversation is never announced to a non-participant.
- Message author names, group chips, and mention chips resolve consistently across the chat, the profile dialogs, and the admin tables.

### Backend
- `chat.Service` gained `CanViewRoom`, used by the broadcast path to target only clients that may read the room.
- New tests: `internal/chat/broadcast_test.go` (a restricted room does not deliver to a non-member) and `internal/chat/channels_test.go` (a read-only room stays listed with `CanSend: false`, an unviewable one is filtered out).
- Comments that still described the pre-groups permission model were corrected.

### Developer notes
- `src/app/types/*.ts` are **global ambient** declarations. `message.type.ts` had drifted to `export interface`, so its interfaces resolved only through a stale `.angular/cache` tsbuildinfo; it was returned to ambient declarations.
- `AGENTS.md` and `README.md` were updated for the read-only room rule, the groups permission model, group mentions, the new idle rules, and the bubble and chip tokens.

### Upgrade notes
- No database migration is required. `can_send` is computed per request and never stored.
- `group_permissions` is unchanged; an operator who granted permissions to a role before v1.3.0's `groups-restored` migration keeps them on the copied group.
- Change the bootstrap account's default password from the account menu (**Alterar senha**) if you have not already.
