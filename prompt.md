# Spotiwidget — Build Prompt

Build **Spotiwidget**, a desktop widget for Windows and macOS that lives at the top of the screen, reacts to the user's Spotify playback, and gives quick transport controls.

Choose the stack yourself (Electron, Tauri, native, etc.) — optimize for a lightweight always-on background app with a frameless, always-on-top overlay pinned to the top edge of the screen. State your choice and why in one line.

## Core behavior

- **Idle background app.** Runs quietly in the background/tray with no dock or taskbar clutter.
- **Top-of-screen widget.** A horizontal bar/panel anchored to the top of the display.
- **Three display modes**, user-switchable:
  - **Always on** — widget stays visible.
  - **Hover** — hidden until the cursor enters a user-defined hot zone at the top of the screen, then it slides/fades in; hides again on mouse-out.
  - **Off** — hidden entirely, app keeps running in tray.
- The hover hot-zone position/width is configurable/draggable (user sets which part of the top edge triggers it).

## Now-playing + controls

Reflects live Spotify state and updates in near-real-time:

- Album cover art
- Track title + artist
- Play / pause toggle
- Skip forward / previous
- Volume control
- Progress reflects the currently playing track

Controls send commands back to the active Spotify device.

## Spotify integration

- Connect via the **Spotify Web API** using **OAuth** (Authorization Code + refresh token; store tokens securely).
- Poll `currently-playing` / player state for live track info; drive transport with the player control endpoints.
- **Note:** playback control endpoints (play/pause/skip/volume) require **Spotify Premium**. Handle the free-tier / no-active-device case gracefully — show now-playing where possible and disable controls with a clear reason.
- Handle: no device active, token expired/refresh, and nothing playing.

## Theming

- **Dark mode and light mode.**
- **Custom color options** — user can set accent/background colors.
- **Album-adaptive colors** — derive the palette from the current album cover art and tint the widget to match.
- Theme choice persists across restarts.

## Settings

Minimal settings surface (tray menu or small window) for: display mode, hover hot-zone, theme mode, custom colors, album-adaptive toggle, and Spotify connect/disconnect.

## Deliverables

- Working app that installs/runs on Windows and macOS.
- Spotify OAuth setup instructions (redirect URI, required scopes: `user-read-playback-state`, `user-modify-playback-state`, `user-read-currently-playing`).
- Persisted config for settings and tokens.
