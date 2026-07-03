# Spotiwidget

A frameless, always-on-top Spotify widget pinned to the top edge of your screen (macOS + Windows). Lives in the tray, shows now-playing with album art, and gives play/pause/skip/volume controls.

Built with **Electron** — the only toolchain needed is Node, and it provides frameless/always-on-top windows, tray, and global cursor tracking natively.

## Run

```sh
npm install
npm start
```

Build installers (`.dmg` on macOS, NSIS `.exe` on Windows — run on the target OS):

```sh
npm run dist
```

## Spotify setup (one-time)

1. Go to <https://developer.spotify.com/dashboard> and **Create app**.
2. Set **Redirect URI** to exactly:

   ```
   http://127.0.0.1:8888/callback
   ```

   (Spotify requires the `127.0.0.1` loopback form — `localhost` is not accepted.)
3. Check the **Web API** box and save.
4. Copy the app's **Client ID**.
5. Launch Spotiwidget → tray icon → **Settings…** → paste the Client ID → **Connect Spotify**. Your browser opens Spotify's consent page; approve it.

The app uses Authorization Code + PKCE, so no client secret is needed. Requested scopes: `user-read-playback-state`, `user-modify-playback-state`, `user-read-currently-playing`, plus `user-read-private` (needed to detect Premium vs free plan). Tokens are stored encrypted with the OS keychain (Electron `safeStorage`) in the app's user-data folder; settings live in `config.json` next to them.

## Usage

- **Tray menu** — switch display mode (Always on / Show on hover / Hidden), open Settings, connect/disconnect Spotify, quit.
- **Hover mode** — the widget slides in when the cursor touches a zone on the top screen edge. Drag/resize that zone in Settings.
- **Drag** the widget bar left/right along the top edge; the position is remembered.
- **Theming** — system/dark/light, custom accent + background colors, and an "match album art" mode that tints the widget from the current cover.

## Notes

- **Spotify Premium is required for the controls** (play/pause/skip/volume — a Web API limitation). On a free account the widget still shows now-playing and disables the controls with a hint.
- "No active device" means nothing is playing anywhere — start playback in any Spotify app once, then control it from the widget.
- Mock mode for a quick look without credentials: `SPOTIWIDGET_MOCK=1 npm start` (Windows: `set SPOTIWIDGET_MOCK=1 && npm start`).
