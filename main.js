const { app, BrowserWindow, Tray, Menu, nativeImage, ipcMain, screen, shell, safeStorage } = require('electron')
const path = require('path')
const fs = require('fs')
const http = require('http')
const crypto = require('crypto')

const REDIRECT_PORT = 8888
const REDIRECT_URI = `http://127.0.0.1:${REDIRECT_PORT}/callback`
const SCOPES = 'user-read-playback-state user-modify-playback-state user-read-currently-playing user-read-private'
const MOCK = process.env.SPOTIWIDGET_MOCK === '1'
const WIDGET_W = 560
const WIDGET_H = 96
const MIN_SCALE = 0.7, MAX_SCALE = 1.8
const SIZE_PRESETS = { Small: 0.8, Medium: 1, Large: 1.2, 'Extra large': 1.4 }
const clampScale = s => Math.max(MIN_SCALE, Math.min(MAX_SCALE, s || 1))

const DEFAULTS = {
  displayMode: 'always', // 'always' | 'hover' | 'off'
  theme: 'system', // 'system' | 'dark' | 'light'
  accent: '#1db954',
  bg: '', // '' = theme default
  adaptive: true,
  clientId: '',
  widgetX: null,
  scale: 1,
}

let cfg
let widget = null
let settingsWin = null
let tray = null
let tokens = null // { access, refresh, expiresAt }
let profile = null // { name, premium }
let playback = null // raw /me/player body
let lastError = ''
let errorHoldUntil = 0 // keep control errors readable past the next poll
let quitting = false
let widgetVisible = false
let pollTimer, hoverTimer, hideTimer, saveXTimer
let resizing = false, resizeTimer, resizeFailsafe
let backoffUntil = 0
let lastArt = { url: '', data: '' }

// ---------- config ----------
const cfgPath = () => path.join(app.getPath('userData'), 'config.json')

function loadConfig() {
  try { cfg = { ...DEFAULTS, ...JSON.parse(fs.readFileSync(cfgPath(), 'utf8')) } }
  catch { cfg = { ...DEFAULTS } }
}

function setCfg(patch) {
  Object.assign(cfg, patch)
  fs.writeFileSync(cfgPath(), JSON.stringify(cfg, null, 2))
  for (const w of [widget, settingsWin]) if (w && !w.isDestroyed()) w.webContents.send('config', cfg)
  if ('scale' in patch) applyScale()
  applyDisplayMode()
  rebuildTray()
}

// ---------- tokens (OS-encrypted via safeStorage) ----------
const tokPath = () => path.join(app.getPath('userData'), 'tokens.bin')

function saveTokens(t) {
  tokens = t
  if (MOCK) return
  if (!t) { fs.rmSync(tokPath(), { force: true }); return }
  const raw = JSON.stringify(t)
  // ponytail: plaintext fallback only where the OS has no keychain (some Linux setups)
  fs.writeFileSync(tokPath(), safeStorage.isEncryptionAvailable() ? safeStorage.encryptString(raw) : raw)
}

function loadTokens() {
  try {
    const buf = fs.readFileSync(tokPath())
    tokens = JSON.parse(safeStorage.isEncryptionAvailable() ? safeStorage.decryptString(buf) : buf.toString('utf8'))
  } catch { tokens = null }
}

// ---------- OAuth (Authorization Code + PKCE, loopback redirect) ----------
const b64url = buf => buf.toString('base64').replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
let oauthServer = null

function connectSpotify() {
  if (!cfg.clientId) {
    lastError = 'Set your Spotify Client ID in Settings first'
    pushState()
    openSettings()
    return
  }
  const verifier = b64url(crypto.randomBytes(64))
  const challenge = b64url(crypto.createHash('sha256').update(verifier).digest())
  const oauthState = b64url(crypto.randomBytes(16))

  oauthServer?.close()
  oauthServer = http.createServer(async (req, res) => {
    const u = new URL(req.url, REDIRECT_URI)
    if (u.pathname !== '/callback') { res.writeHead(404); res.end(); return }
    const code = u.searchParams.get('code')
    const ok = code && u.searchParams.get('state') === oauthState
    res.writeHead(200, { 'Content-Type': 'text/html' })
    res.end(`<body style="font-family:system-ui;background:#191414;color:#eee;display:grid;place-items:center;height:95vh"><h2>${
      ok ? 'Spotiwidget connected — you can close this tab.' : 'Connection failed: ' + (u.searchParams.get('error') || 'state mismatch')}</h2>`)
    oauthServer.close()
    oauthServer = null
    if (!ok) { lastError = 'Spotify authorization was denied'; pushState(); return }
    try {
      saveTokens(await tokenRequest({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT_URI, code_verifier: verifier }))
      lastError = ''
      await fetchProfile()
      rebuildTray()
      poll(true)
    } catch (e) {
      lastError = 'Spotify auth failed: ' + e.message
      pushState()
    }
  })
  oauthServer.on('error', e => { lastError = `Can't listen on port ${REDIRECT_PORT}: ${e.code}`; pushState() })
  oauthServer.listen(REDIRECT_PORT, '127.0.0.1', () => {
    shell.openExternal('https://accounts.spotify.com/authorize?' + new URLSearchParams({
      response_type: 'code', client_id: cfg.clientId, scope: SCOPES,
      redirect_uri: REDIRECT_URI, state: oauthState,
      code_challenge_method: 'S256', code_challenge: challenge,
    }))
  })
}

function disconnect() {
  saveTokens(null)
  profile = null
  playback = null
  lastError = ''
  rebuildTray()
  pushState()
}

async function tokenRequest(params) {
  const r = await fetch('https://accounts.spotify.com/api/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: cfg.clientId, ...params }),
  })
  const j = await r.json().catch(() => ({}))
  if (!r.ok) {
    const err = new Error(j.error_description || j.error || 'HTTP ' + r.status)
    err.code = j.error
    throw err
  }
  return { access: j.access_token, refresh: j.refresh_token || tokens?.refresh, expiresAt: Date.now() + j.expires_in * 1000 }
}

let refreshing = null // single in-flight refresh: Spotify rotates refresh tokens, a concurrent second use burns them
let refreshRetryAt = 0

function ensureToken() {
  if (!tokens) return null
  if (Date.now() < tokens.expiresAt - 60_000) return tokens.access
  if (Date.now() < refreshRetryAt) return null
  refreshing ??= (async () => {
    try {
      const t = await tokenRequest({ grant_type: 'refresh_token', refresh_token: tokens.refresh })
      if (!tokens) return null // user disconnected mid-refresh; don't resurrect the session
      saveTokens(t)
      return t.access
    } catch (e) {
      if (e.code === 'invalid_grant') { // refresh token revoked/expired: a real logout
        saveTokens(null)
        profile = null
        playback = null
        lastError = 'Spotify session expired — reconnect in Settings'
        rebuildTray()
        pushState()
      } else {
        refreshRetryAt = Date.now() + 15_000 // offline/5xx: keep tokens, retry later
      }
      return null
    } finally { refreshing = null }
  })()
  return refreshing
}

async function api(method, pathname, retried) {
  const access = await ensureToken()
  if (!access) return null
  let r
  try {
    r = await fetch('https://api.spotify.com/v1' + pathname, { method, headers: { Authorization: 'Bearer ' + access } })
  } catch { return null } // offline: keep last state, retry next poll
  if (r.status === 401 && !retried && tokens) {
    tokens.expiresAt = 0 // force refresh
    return api(method, pathname, true)
  }
  return r
}

async function fetchProfile() {
  const r = await api('GET', '/me')
  if (r?.ok) {
    const j = await r.json()
    profile = { name: j.display_name || j.id, premium: j.product ? j.product === 'premium' : true }
    rebuildTray()
  }
}

// ---------- playback polling ----------
function poll(immediate) {
  clearTimeout(pollTimer)
  const settingsOpen = settingsWin && !settingsWin.isDestroyed()
  const base = immediate ? 0 : widgetVisible || settingsOpen ? 1000 : 15000
  const delay = Math.max(base, backoffUntil - Date.now()) // 429 Retry-After outranks even immediate polls
  pollTimer = setTimeout(async () => {
    if (MOCK) {
      if (playback.is_playing) playback.progress_ms = (playback.progress_ms + 1000) % playback.item.duration_ms
      await pushState()
      poll()
      return
    }
    try {
      const r = await api('GET', '/me/player')
      const clearErr = Date.now() > errorHoldUntil // don't wipe a control error before the user can read it
      if (r) {
        if (r.status === 200) { playback = await r.json(); if (clearErr) lastError = '' }
        else if (r.status === 204) { playback = null; if (clearErr) lastError = '' }
        else if (r.status === 429) backoffUntil = Date.now() + (parseInt(r.headers.get('retry-after') || '5', 10) + 1) * 1000
        if (r.status === 200 || r.status === 204) {
          if (!profile) await fetchProfile() // retry a startup /me failure so premium status recovers
        }
      }
      await pushState()
    } catch { /* next poll retries */ }
    poll()
  }, delay)
}

async function pushState() {
  const url = playback?.item?.album?.images?.[1]?.url || playback?.item?.album?.images?.[0]?.url || ''
  if (url && url !== lastArt.url) {
    try {
      const r = await fetch(url)
      const mime = r.headers.get('content-type') || 'image/jpeg'
      lastArt = { url, data: `data:${mime};base64,${Buffer.from(await r.arrayBuffer()).toString('base64')}` }
    } catch { lastArt = { url, data: '' } }
  }
  const s = {
    connected: !!tokens,
    premium: profile?.premium ?? true, // unknown = assume premium; a PREMIUM_REQUIRED 403 downgrades
    profileName: profile?.name || '',
    error: lastError,
    playing: !!playback?.is_playing,
    track: playback?.item?.name || '',
    artist: (playback?.item?.artists || []).map(a => a.name).join(', '),
    art: url ? lastArt.data : '',
    progressMs: playback?.progress_ms ?? 0,
    durationMs: playback?.item?.duration_ms ?? 0,
    volume: playback?.device?.volume_percent ?? null,
    device: playback?.device?.name || '',
    fetchedAt: Date.now(),
  }
  for (const w of [widget, settingsWin]) if (w && !w.isDestroyed()) w.webContents.send('state', s)
}

async function control(action, value) {
  if (MOCK) return mockControl(action, value)
  const routes = {
    play: ['PUT', '/me/player/play'],
    pause: ['PUT', '/me/player/pause'],
    next: ['POST', '/me/player/next'],
    previous: ['POST', '/me/player/previous'],
    volume: ['PUT', `/me/player/volume?volume_percent=${Math.max(0, Math.min(100, Math.round(value)))}`],
  }
  if (!routes[action]) return
  const r = await api(...routes[action])
  if (r && !r.ok) {
    const j = await r.json().catch(() => ({}))
    if (r.status === 404 || j.error?.reason === 'NO_ACTIVE_DEVICE') lastError = 'No active Spotify device — start playback in Spotify first'
    else if (r.status === 403 && (j.error?.reason === 'PREMIUM_REQUIRED' || /premium/i.test(j.error?.message || ''))) {
      lastError = 'Playback controls require Spotify Premium'
      if (profile) profile.premium = false
    } else lastError = 'Spotify: ' + (j.error?.message || 'error ' + r.status) // e.g. 403 "Restriction violated" — NOT a premium downgrade
    errorHoldUntil = Date.now() + 4000
    pushState()
  }
  setTimeout(() => poll(true), 300) // re-sync quickly after a command
}

// ---------- mock mode (runnable check without Spotify credentials) ----------
function startMock() {
  tokens = { access: 'mock', refresh: 'mock', expiresAt: Date.now() + 864e5 }
  profile = { name: 'Mock User', premium: true }
  playback = {
    is_playing: true,
    progress_ms: 61000,
    item: { name: 'Harvest Moon', artists: [{ name: 'Neil Young' }], duration_ms: 203000, album: { images: [{ url: 'mock' }] } },
    device: { volume_percent: 55, name: 'Mock Device' },
  }
  const art = fs.readFileSync(path.join(__dirname, 'assets', 'mock-art.png'))
  lastArt = { url: 'mock', data: 'data:image/png;base64,' + art.toString('base64') }
}

function mockControl(action, value) {
  if (action === 'play') playback.is_playing = true
  else if (action === 'pause') playback.is_playing = false
  else if (action === 'volume') playback.device.volume_percent = Math.round(value)
  else if (action === 'next' || action === 'previous') {
    playback.progress_ms = 0
    playback.item.name = action === 'next' ? 'Unknown Legend' : 'Harvest Moon'
  }
  pushState()
}

// ---------- windows ----------
const topY = () => screen.getPrimaryDisplay().workArea.y
const widgetW = () => Math.round(WIDGET_W * cfg.scale)
const widgetH = () => Math.round(WIDGET_H * cfg.scale)

function clampX(x) {
  const { workArea } = screen.getPrimaryDisplay()
  return Math.max(workArea.x, Math.min(x, workArea.x + workArea.width - widgetW()))
}

function defaultX() {
  const { workArea } = screen.getPrimaryDisplay()
  return clampX(cfg.widgetX ?? Math.round(workArea.x + (workArea.width - widgetW()) / 2))
}

function applyScale() {
  if (!widget || widget.isDestroyed()) return
  const b = widget.getBounds()
  widget.webContents.setZoomFactor(cfg.scale)
  widget.setBounds({ x: clampX(b.x), y: topY(), width: widgetW(), height: widgetH() })
}

// corner-drag: track the cursor in main (unaffected by page zoom), left edge anchored, aspect locked
function startResize() {
  if (resizing || !widget || widget.isDestroyed()) return
  resizing = true
  resizeTimer = setInterval(() => {
    const b = widget.getBounds()
    cfg.scale = clampScale((screen.getCursorScreenPoint().x - b.x) / WIDGET_W)
    widget.webContents.setZoomFactor(cfg.scale)
    widget.setBounds({ x: b.x, y: b.y, width: widgetW(), height: widgetH() })
  }, 20)
  clearTimeout(resizeFailsafe)
  resizeFailsafe = setTimeout(stopResize, 15000) // belt for a lost pointerup
}

function stopResize() {
  if (!resizing) return
  resizing = false
  clearInterval(resizeTimer)
  clearTimeout(resizeFailsafe)
  setCfg({ scale: cfg.scale }) // persist + re-broadcast + refresh tray check state
}

function createWidget() {
  widget = new BrowserWindow({
    width: widgetW(), height: widgetH(), x: defaultX(), y: topY(),
    frame: false, transparent: true, resizable: false, movable: true,
    alwaysOnTop: true, skipTaskbar: true, hasShadow: false, show: false,
    focusable: true, fullscreenable: false, minimizable: false, maximizable: false,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true },
  })
  widget.setAlwaysOnTop(true, 'screen-saver')
  widget.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
  widget.setIgnoreMouseEvents(true, { forward: true }) // interactive only while the cursor is over the bar (see interval below)
  widget.on('close', e => { if (!quitting) e.preventDefault() }) // closable:false would abort app.quit() on macOS
  widget.loadFile('widget.html')
  widget.on('moved', () => {
    const [x, y] = widget.getPosition()
    if (y !== topY()) widget.setPosition(x, topY()) // stay pinned to the top edge
    clearTimeout(saveXTimer)
    saveXTimer = setTimeout(() => { cfg.widgetX = x; setCfg({}) }, 400)
  })
  widget.webContents.on('did-finish-load', () => {
    widget.webContents.setZoomFactor(cfg.scale)
    widget.webContents.send('config', cfg)
    pushState()
    applyDisplayMode()
  })
}

function openSettings() {
  if (settingsWin && !settingsWin.isDestroyed()) { settingsWin.show(); settingsWin.focus(); return }
  settingsWin = new BrowserWindow({
    width: 440, height: 730, resizable: false, fullscreenable: false, maximizable: false,
    title: 'Spotiwidget Settings',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true },
  })
  settingsWin.removeMenu()
  settingsWin.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://')) shell.openExternal(url)
    return { action: 'deny' }
  })
  settingsWin.loadFile('settings.html')
  settingsWin.webContents.on('did-finish-load', () => {
    settingsWin.webContents.send('config', cfg)
    pushState()
    poll(true)
  })
  settingsWin.on('closed', () => { settingsWin = null })
}

// ---------- visibility / display modes ----------
function showWidget() {
  if (widgetVisible) return
  widgetVisible = true
  widget.showInactive()
  widget.webContents.send('slide', true)
  poll(true)
}

function hideWidget() {
  if (!widgetVisible) return
  widgetVisible = false
  widget.webContents.send('slide', false)
  setTimeout(() => { if (!widgetVisible && widget && !widget.isDestroyed()) widget.hide() }, 260)
}

function applyDisplayMode() {
  clearInterval(hoverTimer)
  hoverTimer = null
  clearTimeout(hideTimer)
  hideTimer = null
  if (cfg.displayMode === 'always') showWidget()
  else if (cfg.displayMode === 'off') hideWidget()
  else hoverTimer = setInterval(checkHover, 120) // hover: leave visibility as-is; checkHover's grace period settles it
}

function checkHover() {
  const pt = screen.getCursorScreenPoint()
  const d = screen.getPrimaryDisplay() // ponytail: top-edge check lives on the primary display; per-display if anyone asks
  const b = widget.getBounds() // trigger follows the widget's actual footprint
  const pad = 12 // small grab margin around the bar's width
  const inZone = pt.y >= d.bounds.y && pt.y <= d.bounds.y + 3 &&
                 pt.x >= b.x - pad && pt.x <= b.x + b.width + pad
  // corridor from the top edge down through the widget, so crossing the macOS menu bar doesn't flicker it away
  const overWidget = widgetVisible && pt.x >= b.x - 8 && pt.x <= b.x + b.width + 8 && pt.y <= b.y + b.height + 8
  if (inZone && !widgetVisible) showWidget()
  if (widgetVisible && !inZone && !overWidget) {
    if (!hideTimer) hideTimer = setTimeout(() => { hideTimer = null; hideWidget() }, 500)
  } else {
    clearTimeout(hideTimer)
    hideTimer = null
  }
}

// ---------- tray ----------
function trayIcon() {
  const file = process.platform === 'win32' ? 'tray-win.png' : 'trayTemplate.png'
  return nativeImage.createFromPath(path.join(__dirname, 'assets', file))
}

function rebuildTray() {
  if (!tray) return
  const modes = { always: 'Always on', hover: 'Show on hover', off: 'Hidden (off)' }
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Spotiwidget', enabled: false },
    { type: 'separator' },
    ...Object.entries(modes).map(([m, label]) => ({
      label, type: 'radio', checked: cfg.displayMode === m, click: () => setCfg({ displayMode: m }),
    })),
    { type: 'separator' },
    { label: 'Widget size', submenu: Object.entries(SIZE_PRESETS).map(([label, v]) => ({
      label, type: 'radio', checked: Math.abs(cfg.scale - v) < 0.03, click: () => setCfg({ scale: v }),
    })) },
    { type: 'separator' },
    { label: 'Settings…', click: openSettings },
    tokens
      ? { label: `Disconnect Spotify${profile ? ` (${profile.name})` : ''}`, click: disconnect }
      : { label: 'Connect Spotify…', click: connectSpotify },
    { type: 'separator' },
    { label: 'Quit Spotiwidget', click: () => app.quit() },
  ]))
}

// ---------- ipc ----------
ipcMain.handle('config:get', () => cfg)
ipcMain.on('config:set', (e, patch) => setCfg(patch))
ipcMain.on('control', (e, action, value) => control(action, value))
ipcMain.on('connect', connectSpotify)
ipcMain.on('disconnect', disconnect)
ipcMain.on('open-settings', openSettings)
ipcMain.on('resize:start', startResize)
ipcMain.on('resize:end', stopResize)
ipcMain.on('widget:hide', () => { // mouseleave from the bar: same grace period as checkHover, which can still cancel it
  if (cfg.displayMode !== 'hover' || hideTimer) return
  hideTimer = setTimeout(() => { hideTimer = null; hideWidget() }, 500)
})

// ---------- lifecycle ----------
if (!app.requestSingleInstanceLock()) app.quit()
else app.whenReady().then(() => {
  app.dock?.hide()
  loadConfig()
  if (MOCK) startMock()
  else loadTokens()
  createWidget()
  tray = new Tray(trayIcon())
  tray.setToolTip('Spotiwidget')
  rebuildTray()
  if (tokens && !MOCK) fetchProfile().then(pushState)
  poll(true)
  screen.on('display-metrics-changed', () => widget.setPosition(defaultX(), topY()))

  // transparent windows swallow clicks in their invisible margins; only be clickable while the cursor is over the bar
  let interactive = false
  setInterval(() => {
    if (!widget || widget.isDestroyed() || !widgetVisible) return
    const pt = screen.getCursorScreenPoint()
    const b = widget.getBounds()
    // ponytail: full window width + a little under the bar, so slider drags that overshoot don't lose their pointerup
    // stay interactive through a corner-drag even as the cursor rides the growing right/bottom edge
    const over = resizing || (pt.x >= b.x && pt.x <= b.x + b.width && pt.y >= b.y && pt.y <= b.y + b.height)
    if (over !== interactive) {
      interactive = over
      widget.setIgnoreMouseEvents(!over, { forward: true })
    }
  }, 100)

  if (process.env.SPOTIWIDGET_SHOT) { // self-check: dump both windows as PNGs and exit
    openSettings()
    setTimeout(async () => {
      fs.writeFileSync(process.env.SPOTIWIDGET_SHOT, (await widget.webContents.capturePage()).toPNG())
      fs.writeFileSync(process.env.SPOTIWIDGET_SHOT.replace('.png', '-settings.png'), (await settingsWin.webContents.capturePage()).toPNG())
      app.quit()
    }, 3000)
  }
})

app.on('before-quit', () => { quitting = true })
app.on('window-all-closed', () => { /* tray app: keep running */ })
