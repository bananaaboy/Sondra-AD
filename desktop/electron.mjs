import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  nativeTheme,
  net,
  Notification,
  powerSaveBlocker,
  safeStorage,
  screen,
  session,
  shell,
  Tray,
} from 'electron'
import electronUpdater from 'electron-updater'
import { createEngineServer } from '../engine/httpServer.mjs'
import { windowsTool } from '../engine/programs.mjs'
import { createLeaving, tellAboutUpdate, WORK_EVENTS, workOf } from './background.mjs'
import { renewShortcuts, shortcutFolders } from './shortcuts.mjs'
import { buildTrayIconPng } from './trayIcon.mjs'
import { setupUpdates } from './updater.mjs'
import { createWindowMemory, placeWindow } from './window.mjs'

const IN_STORE = process.windowsStore === true
const PORTABLE_EXE_DIR = IN_STORE ? null : (process.env.PORTABLE_EXECUTABLE_DIR ?? null)
const PORTABLE_EXE_FILE = IN_STORE ? null : (process.env.PORTABLE_EXECUTABLE_FILE ?? null)
const PORT = PORTABLE_EXE_DIR ? 47211 : 47210

function resolvePortableDataDir() {
  if (!PORTABLE_EXE_DIR) return null
  const beside = path.join(PORTABLE_EXE_DIR, 'Sondra-AD-Daten')
  try {
    fs.mkdirSync(beside, { recursive: true })
    const probe = path.join(beside, '.schreibprobe')
    fs.writeFileSync(probe, '')
    fs.rmSync(probe, { force: true })
    return beside
  } catch {
    return path.join(app.getPath('appData'), 'Sondra AD Portabel')
  }
}

const PORTABLE_DATA = resolvePortableDataDir()
if (PORTABLE_DATA) app.setPath('userData', PORTABLE_DATA)

const SMOKE = process.env.SONDRA_SMOKE
/** Das Logo als eigene Datei neben der App, siehe `scripts/logo-ico.mjs`. */
const LOGO = process.env.SONDRA_LOGO_INLINED || ''
const START_MINIMIZED = process.argv.includes('--minimized') || process.argv.includes('--hidden')

const primary = app.requestSingleInstanceLock()
if (!primary) app.exit(0)

let mainWindow = null
let tray = null
let engine = null
let leaving = null
let maximizeOnShow = false
let blockerId = null

function logFile() {
  return path.join(app.getPath('userData'), 'sondra-ad.log')
}

function writeLog(message) {
  try {
    fs.mkdirSync(app.getPath('userData'), { recursive: true })
    fs.appendFileSync(logFile(), `${new Date().toISOString()}  ${message}\n`)
  } catch {}
}

function updatePowerSaveBlocker(active) {
  try {
    if (active) {
      if (blockerId === null || !powerSaveBlocker.isStarted(blockerId)) {
        blockerId = powerSaveBlocker.start('prevent-app-suspension')
      }
    } else if (blockerId !== null && powerSaveBlocker.isStarted(blockerId)) {
      powerSaveBlocker.stop(blockerId)
      blockerId = null
    }
  } catch {}
}

function applyWindowsAutostart(enable) {
  if (process.platform !== 'win32' || SMOKE) return false
  try {
    if (PORTABLE_EXE_FILE) {
      const regKey = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'
      if (enable) {
        execFileSync(
          windowsTool('reg.exe'),
          ['add', regKey, '/v', 'SondraAD', '/t', 'REG_SZ', '/d', `"${PORTABLE_EXE_FILE}" --minimized`, '/f'],
          { windowsHide: true },
        )
      } else {
        execFileSync(windowsTool('reg.exe'), ['delete', regKey, '/v', 'SondraAD', '/f'], { windowsHide: true })
      }
      return true
    }
    if (app.isPackaged) {
      app.setLoginItemSettings({
        openAtLogin: Boolean(enable),
        args: ['--minimized'],
      })
      return true
    }
  } catch (err) {
    writeLog(`Autostart-Änderung fehlgeschlagen: ${err?.message ?? err}`)
  }
  return false
}

function readWindowsAutostart() {
  if (process.platform !== 'win32') return false
  try {
    if (PORTABLE_EXE_FILE) {
      execFileSync(windowsTool('reg.exe'), ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run', '/v', 'SondraAD'], {
        windowsHide: true,
        stdio: 'ignore',
      })
      return true
    }
    if (app.isPackaged) {
      return Boolean(app.getLoginItemSettings({ args: ['--minimized'] }).openAtLogin)
    }
  } catch {}
  return Boolean(engine?.store.getConfig().autostartWindows)
}

function showMainWindow() {
  if (!mainWindow) return
  if (mainWindow.isMinimized()) mainWindow.restore()
  if (maximizeOnShow) mainWindow.maximize()
  maximizeOnShow = false
  mainWindow.show()
  mainWindow.focus()
}

/** Ohne Verweis räumt der Speicher eine Meldung weg, und ein Klick darauf täte nichts mehr. */
let notices = []

function notify(title, body) {
  try {
    if (!Notification.isSupported()) return
    const n = new Notification({ title, body })
    notices = [...notices.slice(-4), n]
    n.on('click', () => showMainWindow())
    n.show()
  } catch {}
}

const currentWork = () => workOf(engine.store.getQueue(), engine.store.getMerkItems(), Boolean(engine.store.getConfig().enabled))

let trayRefreshTimer = null
let trayLook = ''
let trayMenu = null
let trayMenuText = ''
let trayMenuOpen = false

function scheduleTrayRebuild() {
  if (trayRefreshTimer) return
  trayRefreshTimer = setTimeout(() => {
    trayRefreshTimer = null
    rebuildTrayMenu()
  }, 600)
}

/** Neben der Uhr zeichnet Windows das Symbol in genau dieser Größe; jede andere würde unscharf. */
function trayImage(active) {
  return nativeImage.createFromBuffer(buildTrayIconPng(Math.round(16 * screen.getPrimaryDisplay().scaleFactor), active))
}

function rebuildTrayMenu() {
  if (!engine) return
  const cfg = engine.store.getConfig()
  const work = currentWork()
  mainWindow?.setProgressBar(work.loading ? work.percent / 100 : -1)
  if (!tray) return

  const look = `${screen.getPrimaryDisplay().scaleFactor}:${Boolean(cfg.enabled)}`
  if (look !== trayLook) {
    trayLook = look
    tray.setImage(trayImage(Boolean(cfg.enabled)))
  }
  tray.setToolTip(`Sondra AD — ${work.line}`)

  const shutdownState = engine.scheduler.getShutdownState()
  const template = [
    {
      label: work.line,
      enabled: false,
    },
    { type: 'separator' },
    {
      label: 'Sondra AD öffnen',
      click: () => showMainWindow(),
    },
    {
      label: 'Jetzt auf neue Folgen prüfen',
      click: () => {
        void engine.scheduler.runCheckCycle({ reason: 'manual' })
      },
    },
    { type: 'separator' },
    {
      label: cfg.enabled ? 'Downloads pausieren' : 'Downloads fortsetzen',
      click: () => {
        const updated = engine.store.saveConfig({ enabled: !cfg.enabled })
        updatePowerSaveBlocker(Boolean(updated.preventSuspend && updated.enabled))
        if (updated.enabled) void engine.worker.pumpQueue()
        rebuildTrayMenu()
      },
    },
    {
      label: 'Nach Warteschlange herunterfahren',
      type: 'checkbox',
      checked: Boolean(cfg.shutdownAfterQueue),
      click: (item) => {
        engine.scheduler.setShutdownAfterQueue(item.checked)
        rebuildTrayMenu()
      },
    },
  ]

  if (shutdownState.countdownEndsAt || shutdownState.waitingForDownloads) {
    template.push({
      label: 'Herunterfahren abbrechen',
      click: () => {
        engine.scheduler.cancelPendingShutdown()
        rebuildTrayMenu()
      },
    })
  }

  template.push(
    {
      label: 'Mit Windows starten',
      type: 'checkbox',
      checked: Boolean(cfg.autostartWindows),
      click: (item) => {
        engine.store.saveConfig({ autostartWindows: item.checked })
        applyWindowsAutostart(item.checked)
        rebuildTrayMenu()
      },
    },
    { type: 'separator' },
    ...(updater && updater.getState().status !== 'off'
      ? [
          updater.getState().status === 'ready'
            ? {
                label: `Auf ${updater.getState().next || ''} aktualisieren`,
                click: () => void updater.installNow(),
              }
            : {
                label: 'Nach Updates suchen',
                click: () => {
                  updater.checkNow()
                },
              },
        ]
      : []),
    {
      label: 'Beenden',
      click: () => void leaving?.leave(),
    },
  )

  // Ein offenes Menü bleibt, wie es ist: Sonst fiele es beim Laden alle paar Augenblicke unter der Maus weg.
  const text = JSON.stringify(template.map(({ label, checked }) => [label, checked]))
  if (trayMenuOpen || text === trayMenuText) return
  trayMenuText = text
  trayMenu = Menu.buildFromTemplate(template)
  trayMenu.on('menu-will-show', () => {
    trayMenuOpen = true
  })
  trayMenu.on('menu-will-close', () => {
    trayMenuOpen = false
    scheduleTrayRebuild()
  })
  tray.setContextMenu(trayMenu)
}

function setupTray() {
  if (SMOKE) return
  for (const event of WORK_EVENTS) engine.store.events.on(event, scheduleTrayRebuild)
  try {
    tray = new Tray(trayImage(true))
    tray.on('click', () => showMainWindow())
    tray.on('double-click', () => showMainWindow())
    rebuildTrayMenu()
  } catch (err) {
    writeLog(`System-Tray nicht verfügbar: ${err?.message ?? err}`)
  }
}

/** Die Verknüpfungen dieses Kontos zeigen das aktuelle Logo, siehe `shortcuts.mjs`. */
async function renewOwnShortcuts() {
  if (process.platform !== 'win32' || !app.isPackaged || IN_STORE || !LOGO) return null
  try {
    let logo = path.join(path.dirname(process.execPath), LOGO)
    // Die portable Fassung entpackt sich jedes Mal woandershin: Dort liegt das Logo bei den Daten.
    if (PORTABLE_EXE_FILE) {
      const kept = path.join(app.getPath('userData'), LOGO)
      if (!fs.existsSync(kept)) fs.copyFileSync(logo, kept)
      logo = kept
    }
    if (!fs.existsSync(logo)) return null
    const result = await renewShortcuts({
      folders: shortcutFolders(app.getPath('desktop')),
      exe: PORTABLE_EXE_FILE ?? process.execPath,
      logo,
      shell,
    })
    if (result.renewed || result.kept) {
      writeLog(`Logo: ${result.renewed} Verknüpfungen umgestellt${result.kept ? `, ${result.kept} ohne Schreibrecht` : ''}`)
    }
    return result
  } catch (err) {
    writeLog(`Logo der Verknüpfungen: ${err?.message ?? err}`)
    return null
  }
}

ipcMain.handle('sondra-ad:pick-folder', async (_event, title) => {
  const opts = {
    title: String(title || 'Ordner auswählen'),
    properties: ['openDirectory', 'createDirectory'],
  }
  const res = mainWindow ? await dialog.showOpenDialog(mainWindow, opts) : await dialog.showOpenDialog(opts)
  if (res.canceled || !res.filePaths?.[0]) return null
  return res.filePaths[0]
})

ipcMain.handle('sondra-ad:open-folder', async (_event, dirPath) => {
  if (typeof dirPath !== 'string' || !path.isAbsolute(dirPath)) return false
  try {
    fs.mkdirSync(dirPath, { recursive: true })
    // Eine Datei würde Windows hier starten statt anzeigen.
    if (!fs.statSync(dirPath).isDirectory()) return false
    await shell.openPath(dirPath)
    return true
  } catch {
    return false
  }
})

ipcMain.handle('sondra-ad:hide-to-tray', () => {
  if (!mainWindow || !tray) return false
  leaving?.hide()
  return true
})

ipcMain.handle('sondra-ad:get-autostart', () => readWindowsAutostart())

ipcMain.handle('sondra-ad:set-autostart', (_event, enabled) => {
  const flag = Boolean(enabled)
  engine?.store.saveConfig({ autostartWindows: flag })
  applyWindowsAutostart(flag)
  rebuildTrayMenu()
  return flag
})

let updater = null

app.on('second-instance', () => {
  writeLog('Zweiter Start erkannt: bringe Fenster nach vorn.')
  showMainWindow()
})

let settled = false
let settling = null

// Bevor Sondra AD geht, hören laufende Downloads mitsamt ihren Hilfsprogrammen auf und stehen wieder in der Warteschlange.
app.on('before-quit', (event) => {
  leaving?.now()
  if (settled || !engine) return
  event.preventDefault()
  mainWindow?.hide()
  settling ??= Promise.race([engine.close(), new Promise((resolve) => setTimeout(resolve, 4_000))])
    .catch((err) => writeLog(`Beenden: ${err?.message ?? err}`))
    .then(() => {
      settled = true
      app.quit()
    })
})

process.on('uncaughtException', (err) => writeLog(`Unbehandelt: ${err?.stack ?? err}`))
process.on('unhandledRejection', (err) => writeLog(`Unbehandelt (Promise): ${err?.stack ?? err}`))

const BUILT_GOOGLE = {
  clientId: process.env.SONDRA_GOOGLE_CLIENT_ID_INLINED || '',
  clientSecret: process.env.SONDRA_GOOGLE_CLIENT_SECRET_INLINED || '',
}

/** Verschließt mit Windows. Sicher ist das erst, wenn Chromium seinen eigenen Schlüssel auf der Platte hat. */
const WINDOWS_VAULT = {
  canEncrypt: () => safeStorage.isEncryptionAvailable(),
  encrypt: (text) => safeStorage.encryptString(text),
  decrypt: (buf) => safeStorage.decryptString(buf),
  settled: () => {
    try {
      return Boolean(JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'Local State'), 'utf8')).os_crypt?.encrypted_key)
    } catch {
      return false
    }
  },
}

/** Lassen sich die eigenen Daten nicht öffnen, entscheidet der Mensch davor. Von selbst fängt Sondra AD nie neu an. */
async function startEngine(options) {
  try {
    return await createEngineServer(options)
  } catch (err) {
    if (err?.code !== 'VAULT_LOCKED' || SMOKE) throw err
    writeLog(err.message)
    const { response } = await dialog.showMessageBox({
      type: 'warning',
      title: 'Sondra AD',
      message: 'Die gespeicherten Daten lassen sich nicht öffnen.',
      detail: `${err.message}\n\nMelden Sie sich mit dem Windows-Konto an, mit dem Sondra AD eingerichtet wurde. Oder fangen Sie neu an: Die alten Dateien bleiben im Ordner „Unlesbar“ liegen, geladene Folgen bleiben, wo sie sind.`,
      buttons: ['Beenden', 'Neu anfangen'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    })
    if (response !== 1) {
      app.exit(0)
      return new Promise(() => {})
    }
    return createEngineServer({ ...options, resetVault: true })
  }
}

const isOwnPage = (url) => {
  try {
    return new URL(url).origin === new URL(engine.url).origin
  } catch {
    return false
  }
}

async function boot() {
  writeLog(
    `Start ${app.getVersion()} · ${process.platform} ${process.arch} · Electron ${process.versions.electron}${IN_STORE ? ' · Microsoft Store' : ''}${PORTABLE_DATA ? ` · portabel, Daten in ${PORTABLE_DATA}` : ''}`,
  )
  Menu.setApplicationMenu(null)

  const siteRoot = process.env.SONDRA_APP_DIR ?? path.join(process.resourcesPath, 'site')
  const windowKey = crypto.randomBytes(32).toString('base64url')
  engine = await startEngine({
    rootDir: siteRoot,
    dataDir: app.getPath('userData'),
    host: '127.0.0.1',
    port: PORT,
    runtimeMode: 'desktop',
    vault: process.platform === 'win32' ? WINDOWS_VAULT : null,
    portable: Boolean(PORTABLE_DATA),
    windowKey,
    openExternal: (url) => shell.openExternal(url),
    onFocus: () => showMainWindow(),
    builtClientId: BUILT_GOOGLE.clientId,
    builtClientSecret: BUILT_GOOGLE.clientSecret,
    onNotify: ({ title, body }) => notify(title, body),
    onAutostartChange: (flag) => {
      applyWindowsAutostart(flag)
      rebuildTrayMenu()
    },
    onConfigChange: (cfg) => {
      updatePowerSaveBlocker(Boolean(cfg.preventSuspend && cfg.enabled))
      rebuildTrayMenu()
    },
  })

  writeLog(`Dienst läuft auf ${engine.url}`)

  const initialCfg = engine.store.getConfig()
  if (initialCfg.autostartWindows) {
    applyWindowsAutostart(true)
  }
  updatePowerSaveBlocker(Boolean(initialCfg.preventSuspend && initialCfg.enabled))

  const memory = createWindowMemory(path.join(app.getPath('userData'), 'fenster.json'))
  leaving = createLeaving({
    work: currentWork,
    staysOpen: () => Boolean(engine.store.getConfig().closeToTray),
    canHide: () => Boolean(tray),
    window: () => mainWindow,
    dialog,
    memory,
    notify,
    quit: () => app.quit(),
  })

  updater = setupUpdates({
    autoUpdater: electronUpdater.autoUpdater,
    fetchImpl: net.fetch,
    log: writeLog,
    ipcMain,
    window: () => mainWindow,
    version: app.getVersion(),
    enabled: Boolean(app.isPackaged && process.platform === 'win32' && !IN_STORE && !SMOKE),
    channel: IN_STORE ? 'store' : PORTABLE_EXE_DIR ? 'portable' : 'setup',
    beforeInstall: (next, waiting) => leaving.beforeUpdate(next, waiting),
    // Vor dem Setup, nicht erst beim Beenden: Es wartet nur einen Augenblick, dann schließt es Sondra AD selbst.
    endWork: (when) => (when === 'later' ? engine.worker.finishActive() : engine.worker.stop()),
    goOn: () => engine.worker.resume(),
    onState: (state) => {
      scheduleTrayRebuild()
      const watching = mainWindow?.isVisible() && !mainWindow.isMinimized()
      if (!watching && engine.store.getConfig().desktopNotifications) tellAboutUpdate(state, memory, notify)
    },
  })

  setupTray()

  const primaryId = screen.getPrimaryDisplay().id
  const displays = screen.getAllDisplays().sort((a, b) => Number(b.id === primaryId) - Number(a.id === primaryId))
  const size = { width: 1280, height: 860, minWidth: 360, minHeight: 520 }
  const show = !SMOKE && !START_MINIMIZED
  maximizeOnShow = memory.get().maximized === true

  mainWindow = new BrowserWindow({
    title: 'Sondra AD',
    ...size,
    ...placeWindow(memory.get(), displays.map((display) => display.workArea), size),
    show: show && !maximizeOnShow,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#0a110d' : '#f8faf8',
    autoHideMenuBar: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: path.join(app.getAppPath(), 'preload.cjs'),
    },
  })

  if (show && maximizeOnShow) showMainWindow()

  let rememberTimer = null
  const remember = () => {
    clearTimeout(rememberTimer)
    rememberTimer = setTimeout(() => {
      if (SMOKE || !mainWindow || mainWindow.isMinimized() || !mainWindow.isVisible()) return
      memory.save({ ...mainWindow.getNormalBounds(), maximized: mainWindow.isMaximized() })
    }, 500)
  }
  for (const event of ['resize', 'move', 'maximize', 'unmaximize']) mainWindow.on(event, remember)

  mainWindow.on('page-title-updated', (e) => e.preventDefault())

  // Nur das eigene Fenster kennt diesen Schlüssel. Andere Programme und Webseiten kommen so nicht an den Dienst.
  await session.defaultSession.cookies.set({
    url: engine.url,
    name: engine.access.cookieName(),
    value: windowKey,
    httpOnly: true,
    sameSite: 'strict',
  })
  session.defaultSession.setPermissionRequestHandler((_contents, permission, answer) => answer(permission === 'clipboard-sanitized-write'))
  session.defaultSession.setPermissionCheckHandler((_contents, permission) => permission === 'clipboard-sanitized-write')

  const openOutside = (url) => {
    if (/^https?:/i.test(url) && !isOwnPage(url)) void shell.openExternal(url)
  }
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    openOutside(url)
    return { action: 'deny' }
  })
  // Das Fenster zeigt immer nur Sondra AD. Alles andere öffnet der Browser.
  for (const event of ['will-navigate', 'will-redirect']) {
    mainWindow.webContents.on(event, (details) => {
      if (isOwnPage(details.url)) return
      details.preventDefault()
      openOutside(details.url)
    })
  }
  mainWindow.webContents.on('will-attach-webview', (details) => details.preventDefault())

  mainWindow.on('close', (event) => {
    if (!SMOKE) leaving.onClose(event)
  })
  mainWindow.on('closed', () => {
    mainWindow = null
  })

  mainWindow.webContents.on('did-finish-load', () => {
    writeLog(`Geladen: ${mainWindow?.webContents.getURL()}`)
  })

  if (!SMOKE) setTimeout(() => void renewOwnShortcuts(), 5_000)

  if (SMOKE) {
    mainWindow.webContents.once('did-finish-load', async () => {
      await new Promise((r) => setTimeout(r, 3000))
      const seen = await mainWindow.webContents.executeJavaScript(
        `({ isolated: crossOriginIsolated, heading: document.querySelector('h1,h2')?.textContent ?? null, tabs: document.querySelectorAll('[data-tab]').length })`,
      )
      const shortcuts = await renewOwnShortcuts()
      fs.writeFileSync(SMOKE, JSON.stringify({ url: engine.url, ...seen, userData: app.getPath('userData'), logo: LOGO, shortcuts, deviceName: engine.store.getConfig().deviceName }))
      await engine.close()
      app.exit(0)
    })
  }

  let lastErr = null
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      await mainWindow.loadURL(engine.url)
      lastErr = null
      break
    } catch (err) {
      lastErr = err
      await new Promise((r) => setTimeout(r, 500 * attempt))
    }
  }

  if (lastErr && SMOKE) {
    fs.writeFileSync(SMOKE, JSON.stringify({ error: String(lastErr?.message ?? lastErr) }))
    await engine.close()
    app.exit(1)
  }
}

app.setAppUserModelId('ch.lizge.sondra.ad')

if (primary) {
  app.whenReady().then(() =>
    boot().catch((err) => {
      const msg = String(err?.message ?? err)
      writeLog(`Start fehlgeschlagen: ${err?.stack ?? err}`)
      if (SMOKE) fs.writeFileSync(SMOKE, JSON.stringify({ error: msg }))
      else dialog.showErrorBox('Sondra AD konnte nicht starten', `${msg}\n\nProtokoll: ${logFile()}`)
      app.exit(1)
    }),
  )
}
