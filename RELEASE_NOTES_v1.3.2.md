# Talk v1.3.2

## Changes since v1.3.1

### UUID v7 identifiers

- Every identifier — users, roles, groups, rooms, messages, and files — is now a **UUID v7** stored in a native `uuid` column, replacing the previous TEXT timestamp ids and the `BIGSERIAL` message id.
- v7 was chosen for two properties at once: the first 48 bits are a millisecond timestamp, so ids sort in creation order and a primary-key index keeps its locality, while the remaining 74 bits are random, so an id cannot be guessed from another one. The old scheme was a nanosecond timestamp, which both scattered nothing and leaked everything.
- `internal/uuid` is the generator: `New()`, `FromTime()`, `Timestamp()`, and `Valid()`. It has no dependencies beyond the standard library and is covered by `internal/uuid/uuid_test.go` (version and variant bits, time ordering, uniqueness, rejection of non-v7 values).
- The service layer generates the id **before** the insert, so the id a message is broadcast with is the id it was stored with.
- Message ids in the API and the client are strings, not numbers: `GET /messages/{id}`, the `?message=` and `?replyTo=` query parameters, and `reply_to_id` all carry a UUID. A malformed id is rejected as `404`, not passed to the database where it would surface as a 500.

### Database migration

- `db/migrations.sql` gained a one-shot `uuid-v7-ids` block that rewrites every key column and every reference between them. It is guarded by a `migration_markers` row rather than by a type check, because a fresh database already creates the columns as `uuid` through `schema.sql`.
- The rewrite drops all foreign keys (looked up by name, so a differently named constraint on an older install is still found), builds a mapping per entity, recreates each key column, remaps every referencing column, rebuilds all 15 foreign keys, and records the marker — inside a single block, so a failure leaves the database exactly as it was and the next startup retries.
- The `file_id` stored **inside** a file message's JSON content is remapped through the same mapping with `jsonb_set`, so a migrated message still resolves its file.
- Generated ids take their timestamp from the row's own `created_at`/`sended_at` (the SQL `uuid_generate_v7(timestamptz)` helper), so a rewritten table keeps its historical order instead of becoming randomly ordered and fragmenting the index.
- The Admin group is seeded by **name** rather than the literal `group-admin`, which no longer exists; `user.EnsureSystemUser` resolves it the same way.

### Indexes

- `idx_messages_room_time` on `(room_id, sended_at, id)` — the history read, including its id tie-break.
- `idx_messages_room_latest` on `(room_id, sended_at DESC, id DESC)` — the sidebar's newest-message lookup walks backwards instead of sorting.
- `idx_messages_reply_to_id`, `idx_messages_author`, `idx_files_uploader`, `idx_users_role_id`.
- Partial `idx_users_live_username`, `idx_groups_live_name`, `idx_roles_live_name` (`WHERE is_deleted = false`) — the directory and admin tables are always read live-only.
- The old single-column `idx_messages_room_id` was dropped.

### Direct message previews

- `GET /rooms/dm` returns each conversation's newest message: `has_last_message`, `last_message_id`, `last_message_content`, `last_message_is_file`, `last_message_author`, `last_message_sent_at`.
- The message is resolved in the same query through a `LEFT JOIN LATERAL … LIMIT 1`, so the server does one indexed lookup per conversation instead of the client walking every room's history.
- The list is ordered by the newest message, falling back to the room's creation time, so an active conversation rises to the top and an empty one stays put.
- The sidebar and the DM list render the preview as a second, truncating line under the peer's name. A file message shows its caption or file name rather than the JSON payload. An empty conversation renders no second line.
- `has_last_message` is carried separately because sqlc cannot infer nullability across a `LATERAL` join: the preview columns are coalesced to zero values and would otherwise be indistinguishable from a real empty message.
- **The preview is live.** An incoming message patches its conversation's preview from the shared socket and moves that conversation to the top, without refetching the directory. The other direction needs an explicit call, because the server excludes the sender from the broadcast: `ChatRoomComponent` records the outgoing message after a successful send (and after a batch, from the stored response), so your own message also updates the sidebar immediately.

### Direct messages are found by participants

- Creating a DM that already exists now resolves it through its two participants and returns the existing room, instead of returning `409`. A DM's name was `{smaller_id}-{larger_id}` built from timestamps, so a name lookup could never match a conversation created before the id migration, and the insert would have collided with the unique room name.

### Settings, contrast, and the interface

- **Light mode contrast.** Measured against dark mode rather than by eye. Dark mode steps its surfaces by about 0.05 of lightness; light mode's used to cluster at 0.005, so panels, cards and inset chips all read as one flat white. Light mode now steps by the same amount (canvas 0.955 → muted 0.93 → accent 0.912 → received bubble 0.895 → own bubble 0.845), `--muted-foreground` moved to `oklch(0.45 …)` for 6.05:1 on the card and 7.42:1 on the background (dark mode's secondary text is 6.89:1), and `--border`/`--input`/`--sidebar-border` to `oklch(0.83 …)`, which clears the 1.33:1 that dark mode's white-at-10% border composites to. The boot splash's hardcoded hex was moved with the token.
- **The product name left the app bar.** It already labels the window, so repeating it beside the sidebar toggle pushed everything away from the left edge for no information.
- **The window title bar shows the app icon** to the left of the name, taken from the same source the bundle uses.

### Sidebar search

- The conversation list gained a search field, with the new-conversation action to its right as an **icon-only** button, so neither the label nor the field takes a row of its own. The field is the same `z-input-group` pill with a magnifier addon that the "Nova conversa" dialog uses, so the two searches in the app read as one control.
- On the collapsed rail there is no width for a field, so it folds away and the new-conversation action becomes a full-width icon button.
- Collapsing the rail clears the query, because the field is not rendered there and the list would otherwise stay filtered with nothing on screen to explain why.
- The empty state distinguishes **Nenhuma conversa encontrada** from **Nenhuma conversa**.
- **Selection is shown by the background alone.** The selected row no longer turns bold; `sidebarMenuButtonVariants` dropped its `data-[active=true]:font-medium` and `data-[active=true]:text-sidebar-accent-foreground` rules, leaving `data-[active=true]:bg-sidebar-accent`. A call-site `font-normal` would not have worked, since the variant rule is an attribute selector and wins on specificity.

### Chat bubbles

- **A public room shows each author's avatar** to the left of their received messages, so a room full of people reads as one. It is drawn once per run — the same five-minute, same-author grouping the timestamp already uses — and a continuation is indented by the same gutter so the bubbles stay aligned. The author name follows the same rule in a public room, and **a DM now shows the message content alone**: the header and the sidebar row already name the person. Both the avatar and the name open the person's profile.

### Typing feedback

- Typing is now a conversation bubble in the received bubble's surface, carrying the sender's name and three dots that rise one after another (`typing-dot` in `styles.css`, staggered by `nth-child`).
- The dots follow `prefers-reduced-motion`: the bounce is dropped and the dots keep a steady opacity, so the indicator still reads as typing.
- **The same feedback replaces the sidebar's preview line.** While the other person is typing in a DM, that row shows the three dots instead of the last message, so the rail says what is happening now rather than what was said before — and it works whether or not that conversation is on screen. It carries no visible label: the name above already says who. The dot block and the preview line share a fixed `h-4` line box, so the row keeps one height while the peer types.

### Presence by activity

- Window blur, a hidden document, and **two minutes** without mouse or keyboard input now set **Ausente**; any of them ending returns the user to their chosen status.
- Blur is excluded while the window is minimized, so putting the app away is not the same as glancing at another window.
- **Não perturbe** remains a sticky override and is never replaced by the idle detector, in either direction.

### Native notifications

- **A notification is shown only when the conversation is not the one being looked at.** A focused window showing a different room still announces — the user is in the app but not in that conversation — and everything outside the app's focus is announced unconditionally. A focused window showing that same room does not, which is the case that made Linux post a toast over a message already on screen.
- The unread count is unchanged by that rule: a message for the room on screen is still read as it arrives and carries no badge.
- **Windows build fix.** The plugin's `isPermissionGranted()` resolves to `false` on Windows, so gating on it silently dropped every toast in a release build. The call is now attempted unconditionally and a rejection is logged. The Rust side also registers the app's AppUserModelID under `HKCU\Software\Classes\AppUserModelId`, which is what lets a toast resolve its sender when the exe is run outside the install directory.

### Admin panel

- **The role select was broken in two ways.** The prompt was a real, selectable option, so choosing it stored a sentinel as the user's role id; and an existing user's role never displayed, because the select held the real id while the sentinel matched nothing, so the trigger rendered the prompt over it. The prompt is now the select's placeholder, and the field is labelled and validated like its siblings.

### Fixes

- `WindowService.isFocused()` exposes the focus check the notification rule needs, falling back to `document.hasFocus()` outside the shell.
- `PUT /users/me/password`, the room file endpoints, and the profile photo endpoint generate UUID ids through the same package.

### Upgrade notes

- **The schema change is applied automatically** on the next server start: `database.EnsureSchema` runs the embedded `schema.sql` and `migrations.sql`. The rewrite is transactional and runs once — the `uuid-v7-ids` marker records it.
- **Back up the database before the first start** if it holds anything you care about. The migration rewrites primary keys; it remaps every reference, but it cannot be undone in place.
- A client and a server of different versions are not compatible: message ids changed type, so both must be updated together.
- Change the bootstrap account's default password from the account menu (**Alterar senha**) if you have not already.
