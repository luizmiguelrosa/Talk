# Talk v1.4.0

## Changes since v1.3.2

### Presence by activity, measured by the operating system

- **Inactivity is now detected across the whole computer, not just this window.** `get_idle_seconds` reads `GetLastInputInfo`, which counts the time since the last keyboard or mouse input *anywhere on the machine*. The previous detector listened to the webview's own events, so a user working in another application read as absent; that was the actual bug behind the request.
- **A locked screen is its own signal.** The shell registers `WTSRegisterSessionNotification` and forwards `WM_WTSSESSION_CHANGE`, so locking marks the user **Ausente** immediately and unlocking clears it. Inferring it from a hidden document was not good enough: a minimized window reports hidden too, and putting the app away is not the same statement as leaving the desk.
- Window blur is deliberately **not** a signal any more — every other window makes this one blur, so it reported people as absent while they were still working.
- **Não perturbe** remains a sticky override and is never replaced by the idle detector, in either direction.
- A browser tab (`npm start`) keeps the old in-window activity clock as a fallback, since there is no OS reading to ask for.

### Window resizing

- **The window now goes into a cheap mode for exactly as long as the user drags an edge.** The shell forwards `WM_ENTERSIZEMOVE`/`WM_EXITSIZEMOVE`, and the UI drops its transitions, pauses its animations and removes the card shadow and backdrop blur for that window. A drag emits one resize per frame; those effects were the repaints that made dragging heavy and show torn frames.
- The mode is bracketed by the real drag, so a programmatic resize, a maximize animation or a snap never enters it and nothing has to guess when the drag ended.
- **The minimum size is enforced at the end of a drag rather than during it**, which is what stops the window fighting the pointer when it is dragged toward the floor.
- The floor is still re-applied on the paths that resize without a drag (Win+Down, a snap, restoring from maximized), and never while the window is maximized — that would drop it back to a restored state.

### Updates

- **The app checks for updates at startup and installs one before it is used**, then checks again every hour while it runs.
- **The updates screen can check on demand**, and does so even with automatic updates switched off.
- A waiting update is announced in the **header**, and the notice opens the updates screen directly — one click, not "open settings, then find the screen".
- Download progress is reported per chunk against the total, with an indeterminate bar when the size is unknown.
- When the install finishes, **Reiniciar agora** relaunches into the new build.
- **Automatic updates can be switched off** from the updates screen. Absent a choice they are on, since a client that never updates is the worse default.
- The feed is a GitHub release: `.github/workflows/release.yml` builds and signs the bundles on a `v*` tag and publishes `latest.json` beside them. Every artifact is signed with a minisign key, and the app refuses an update it cannot verify, so the workflow fails before building when the signing secret is missing.

### Autostart and the tray

- **"Abrir ao iniciar o sistema"** registers the app with the operating system, reading its real state from the platform so the switch also reflects a change made outside the app.
- **The window can open in the taskbar or in the hidden-icons area**, and the choice takes effect without a restart.
- **A tray icon carries the actions needed when there is no window to click**: Abrir, a Status submenu (Online / Ausente / Não perturbe), Desconectar, and Fechar. A left click opens the window; the menu is on the right button.
- Closing the window hides it to the tray instead of losing the app.

### Light mode

- **The public rooms container now uses the same surface as the chat input bar.** Both are inset strips beside the conversation, and leaving the list on the card surface made the two sides of the same screen look like different materials.

### Message design

- **The first message of a run is marked by squaring one corner** — the corner on the speaker's side of the top edge: top-left for a received message, top-right for your own. That is where a speech tail would attach, and squaring it says the same thing without a second shape to align or a seam to hide.
- Subsequent messages keep the full rounded rectangle, so a burst still reads as one speech rather than a row of separate balloons.
- A reply never counts as a continuation: it carries a quote block, so it opens its own bubble and takes the square corner.

### Profiles and roles

- **Colour belongs to groups only.** A display role grants nothing, so it is set in muted text instead of a tinted chip.
- **The role moved under the user's name**, and the username moved beside the name, keeping the identity on one row.
- Both profile dialogs now read the same way: name, username and presence on one line, the role as a subtitle, then only the group chips. Repeating the role as a table row described the same person twice.

### Settings

- **The settings modal now respects the window.** It is sized against the viewport in both directions, so a small window clamps it instead of pushing its options past the frame.
- The category title and the group headings were removed from the pane: the left rail already says which category is selected, and an unbroken list of settings is what the pane is for.
- Two categories were added: **Atualizações**, and a "Com o sistema" group inside **Inicialização**.

### Interface

- **The sidebar narrows on small windows** (`clamp(11rem, 22vw, 16rem)`), so the conversation keeps a readable width beside the room list.
- **The public room list can be folded away below 1100px.** The hide button sits next to the "Início" label and only appears while a room is open, because with nothing selected the list *is* the screen. Once hidden, the **show button appears in the chat header, immediately left of the room title** (`‹ # geral`), which is exactly where the list used to be.
- Growing the window past the breakpoint, or leaving the room, restores the list and clears the request, so a hidden list is never left behind a reason the user cannot see.
- **Opening a conversation puts the caret in the composer**, so the first thing typed lands in the chat instead of nowhere.
- **Typing with the caret outside the composer moves it there**, and the keystroke is not lost. The two exceptions are an open dialog and the conversation search field, which keep their own keystrokes.
- Dialog backdrops are now a 2px blur over a 10% black wash, so the screen behind a modal stays readable.
- Resizing is cheaper still: the per-event work is coalesced into one pass after the drag settles, and the layout is contained during the drag instead of recomputed against a changing box every frame.

### Fixes in this release

- Role colours were still shown in the admin panel after they left the profiles: the roles table, the role dialog, the user table's role badge, the user form's role select and both dialogs' member rows now render a role as plain or muted text, and the colour picker is gone.
- The first message of a run is now marked by a **squared corner** on the speaker's side of the top edge, instead of a protruding tail. Two earlier tail shapes had failed visibly (a `mask-image` wedge produced a square blob; a rotated square met the bubble's curve at the wrong angle), and even the bordered triangle needed a fragile 1px nudge to hide its seam. A squared corner says the same thing with nothing to align.
- **Opening a conversation focuses the composer reliably.** The focus used to be attempted once and silently skipped when the composer had not been built yet; it is now retried until the field exists, and it declines to run on a detached element.
- "Desconectar" in the tray menu now redirects to the login screen. Clearing the session while leaving the chat on screen left an app the user could not use.
- **The light-mode scrollbar is themed.** It was the flat system grey; it now derives from the accent colour, with a rounded, inset thumb that darkens on hover. A leftover rule was overriding it, which is why it stayed grey.
- The sidebar now matches the public room list width (`15rem`) on a large window, so the two side panels read as a pair.
- Placeholders no longer end in an ellipsis ("Buscar conversas", "Escreva uma mensagem").
- The account menu's status buttons lost their redundant "Status" heading.
- **With "Abrir ao iniciar o sistema" off, the placement option is disabled and says why**, instead of staying editable while it changed nothing.
- The user profile dialog was reworked: the username sits beside the name, the role beneath it at the same size, the presence under the role, the avatar sized to the detail block, and the groups render as bare tags.
- Modal backdrops no longer blur the app behind them; the 10% wash is enough, and the screen stays readable.

### Upgrade notes

- The signing keypair is generated once per machine with `npm run tauri signer generate -- -w src-tauri/.updater-key`. The private half is gitignored and belongs in the `TAURI_SIGNING_PRIVATE_KEY` repository secret; the public half is already in `tauri.conf.json`.
- An update is only installed by a build that carries the matching public key, so a build made before this release cannot be updated through the feed — install 1.4.0 over it once.
- No database or API changes in this release: a 1.3.2 server is compatible with a 1.4.0 client.
