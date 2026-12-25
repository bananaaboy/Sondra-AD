// Store-Screenshots: echte Sondra-AD-Oberfläche mit erfundenen Beispieldaten und simuliertem Google Drive.
// Aufruf im Repo-Ordner nach `npm run build`: node scripts/store/store-shots.mjs store/screenshots dark
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

const REPO = process.cwd()
const OUT = process.argv[2]
const THEME = process.argv[3] || 'light'
fs.mkdirSync(OUT, { recursive: true })
process.chdir(REPO)
process.env.SONDRA_TEST_ALLOW_LOCAL = '1'

const { chromium } = await import(path.join(REPO, 'node_modules/playwright-core/index.mjs'))

// `out` ist die letzte erschienene Folge, `have` die letzte, die schon in Drive liegt.
const SERIES = [
  { id: 's1', title: 'Lord of Mysteries', out: 7, have: 6, seen: 6, rating: 5, status: 'ongoing' },
  { id: 's2', title: 'The Eminence in Shadow', out: 14, have: 13, seen: 12, rating: 5, status: 'watching' },
  { id: 's3', title: 'Solo Leveling', out: 5, have: 5, seen: 3, rating: 4, status: 'ongoing' },
  { id: 's4', title: "JoJo's Bizarre Adventure", out: 13, have: 12, seen: 11, rating: 5, status: 'watching' },
  { id: 's5', title: 'Re:Zero', out: 4, have: 3, seen: 2, rating: 5, status: 'watching' },
  { id: 's6', title: 'Sousou no Frieren', out: 9, have: 9, seen: 8, rating: 5, status: 'watching', airing: { weekday: 5, time: '23:00', remind: 10 } },
  { id: 's7', title: 'A Certain Magical Index', out: 24, have: 24, seen: 24, rating: 4, status: 'done' },
  { id: 's8', title: 'Naruto', out: 220, have: 50, seen: 47, rating: 4, status: 'paused' },
]

// Der eingebundene Sendeplan dieser Woche: Tag ab Montag, Serie, Folge, Uhrzeit.
const PLAN = [
  [0, 's3', 5, '17:30'],
  [1, 's5', 4, '18:30'],
  [2, 's2', 14, '16:30'],
  [3, 's4', 13, '18:00'],
  [4, 's1', 7, '17:00'],
]
const monday = new Date()
monday.setDate(monday.getDate() - ((monday.getDay() + 6) % 7))
const ymd = (offset) => {
  const d = new Date(monday)
  d.setDate(d.getDate() + offset)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}
const sendeplan = () =>
  [
    'BEGIN:VCALENDAR',
    ...PLAN.flatMap(([offset, id, episode, time]) => [
      'BEGIN:VEVENT',
      `DTSTART:${ymd(offset).replaceAll('-', '')}T${time.replace(':', '')}00`,
      `SUMMARY:${SERIES.find((s) => s.id === id).title} S01E${String(episode).padStart(2, '0')}`,
      'END:VEVENT',
    ]),
    'END:VCALENDAR',
  ].join('\r\n')

// --- simuliertes Google Drive ---------------------------------------------------
const FOLDER = 'application/vnd.google-apps.folder'
const files = new Map()
let nextId = 1
const add = (name, parent, extra = {}) => {
  const id = extra.id || `f${nextId++}`
  files.set(id, { id, name, parents: [parent], mimeType: FOLDER, size: 0, appProperties: {}, modifiedTime: new Date().toISOString(), ...extra })
  return id
}
add('Sondra', 'root', { id: 'sondra' })
add('Serien', 'sondra', { id: 'serien' })
add('Merkliste', 'sondra', { id: 'merk' })
add('Geräte', 'sondra', { id: 'geraete' })
for (const s of SERIES) {
  const sf = add(s.title, 'serien')
  const st = add('Staffel 1', sf)
  for (let e = Math.max(1, s.have - 4); e <= s.have; e += 1) {
    add(`${s.title} - S01E${String(e).padStart(2, '0')}.mp4`, st, {
      mimeType: 'video/mp4',
      size: 380_000_000 + ((e * 37_000_000) % 160_000_000),
      appProperties: { sondraSerie: s.id, sondraStaffel: '1', sondraFolge: String(e) },
    })
  }
}
const json = (res, body, status = 200) => {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}
const view = (f) => ({ ...f, size: String(f.size) })
const mock = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x')
  const chunks = []
  for await (const c of req) chunks.push(c)
  if (u.pathname === '/sendeplan.ics') return res.writeHead(200, { 'content-type': 'text/calendar' }).end(sendeplan())
  if (u.pathname.endsWith('/about')) {
    return json(res, {
      user: { displayName: 'Beispiel', emailAddress: 'beispiel@example.com' },
      storageQuota: { limit: String(2 * 1024 ** 4), usage: String(612 * 1024 ** 3), usageInDrive: String(600 * 1024 ** 3), usageInDriveTrash: '0' },
    })
  }
  if (u.pathname === '/drive/v3/files' && req.method === 'GET') {
    const q = u.searchParams.get('q') || ''
    if (q.includes('trashed = true')) return json(res, { files: [] })
    const parents = [...q.matchAll(/'([^']+)' in parents/g)].map((m) => m[1])
    const name = q.match(/name = '([^']+)'/)?.[1]
    const list = [...files.values()].filter(
      (f) =>
        (!parents.length || parents.some((id) => f.parents.includes(id))) &&
        (!name || f.name === name) &&
        (!q.includes("mimeType = 'application/vnd.google-apps.folder'") || f.mimeType === FOLDER) &&
        (!q.includes("mimeType != 'application/vnd.google-apps.folder'") || f.mimeType !== FOLDER),
    )
    return json(res, { files: list.map(view) })
  }
  const m = u.pathname.match(/\/files\/([^/]+)$/)
  if (m && req.method === 'GET' && !u.pathname.startsWith('/upload')) {
    const f = files.get(decodeURIComponent(m[1]))
    if (!f) return json(res, { error: {} }, 404)
    if (u.searchParams.get('alt') === 'media') {
      res.writeHead(200)
      return res.end(Buffer.from('\0\0\0\x18ftypisom', 'latin1'))
    }
    return json(res, view(f))
  }
  if (u.pathname === '/drive/v3/files' && req.method === 'POST') {
    const body = JSON.parse(Buffer.concat(chunks).toString() || '{}')
    const id = add(body.name, (body.parents || ['root'])[0], { mimeType: body.mimeType || FOLDER })
    return json(res, view(files.get(id)))
  }
  if (u.pathname.startsWith('/upload')) {
    const id = add('Datei', 'merk', { mimeType: 'application/octet-stream' })
    return json(res, view(files.get(id)))
  }
  return json(res, { id: 'x' })
})
await new Promise((r) => mock.listen(0, '127.0.0.1', r))
const base = `http://127.0.0.1:${mock.address().port}`
process.env.SONDRA_DRIVE_API_BASE = `${base}/drive/v3`
process.env.SONDRA_DRIVE_UPLOAD_BASE = `${base}/upload/drive/v3`

// --- Engine mit Beispieldaten ---------------------------------------------------
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sondra-store-'))
const { createEngineServer } = await import(path.join(REPO, 'engine/httpServer.mjs'))
const engine = await createEngineServer({ rootDir: path.join(REPO, 'dist'), dataDir, port: 0, runtimeMode: 'desktop' })
const { store } = engine
// Für die Bilder nichts wirklich herunterladen: Warteschlange bleibt so, wie sie gesetzt wird.
engine.worker.pumpQueue = async () => {}

const now = Date.now()
store.saveConfig({
  enabled: true,
  concurrency: 2,
  checkIntervalMinutes: 30,
  localDir: 'C:\\Users\\Beispiel\\Videos\\Sondra',
  autostartWindows: true,
  desktopNotifications: true,
})
store.saveMerkliste(
  SERIES.map((s, i) => ({
    id: s.id,
    url: `https://example.org/anime/${s.title.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`,
    title: s.title,
    language: 'auto',
    season: 1,
    episode: Math.min(s.out, s.seen + 1),
    mode: 'video',
    audioFormat: 'mp3',
    videoPref: 'untouched',
    audioPref: 'high',
    autoTranscribe: false,
    status: s.status,
    rating: s.rating,
    updatedAt: now - i * 3_600_000,
    lastOpenedAt: now - i * 5_400_000,
    seasons: [{ number: 1, episodes: s.out, watched: Array.from({ length: s.seen }, (_, k) => k + 1) }],
    onlineAvailable: { maxSeason: 1, maxEpisode: s.out, checkedAt: now - 12 * 60_000, hasNew: s.seen < s.out },
    history: s.seen
      ? [{ id: `h-${s.id}`, season: 1, episode: s.seen, at: now - (i + 1) * 7_200_000 }]
      : [],
  })),
)
store.updateMerkMeta({ lastSyncAt: now - 4 * 60_000, lastCheckAt: now - 12 * 60_000, nextCheckAt: now + 18 * 60_000 })

await engine.driveAuth.setDirectRefreshToken({ refreshToken: 'r', accessToken: 'a', expiresIn: 86_400 })
await engine.driveService.syncMerkliste().catch((e) => console.error('sync', e.message))
for (const f of files.values()) {
  const h = f.appProperties || {}
  if (!h.sondraSerie) continue
  const s = SERIES.find((x) => x.id === h.sondraSerie)
  store.markEpisodeDownloaded(h.sondraSerie, Number(h.sondraStaffel), Number(h.sondraFolge), {
    at: now - ((s.have - h.sondraFolge) * 7 + SERIES.indexOf(s)) * 86_400_000 - 3 * 3_600_000,
    driveFileId: f.id,
    fileName: f.name,
    sizeBytes: f.size,
    drivePath: `Serien/${s.title}/Staffel 1/${f.name}`,
  })
}

const job = (over) => ({
  id: `job-${Math.random().toString(36).slice(2, 8)}`,
  url: 'https://example.org/folge',
  seriesId: null,
  season: 1,
  language: null,
  mode: null,
  videoPref: null,
  preferredHoster: null,
  manualForce: false,
  isUpgrade: false,
  progress: 0,
  loadedBytes: 0,
  totalBytes: 0,
  speedBps: 0,
  etaSeconds: null,
  attempts: 0,
  nextRetryAt: null,
  activeHoster: null,
  triedHosters: [],
  error: null,
  createdAt: now - 600_000,
  updatedAt: now,
  ...over,
})
const ep = (sid, e) => {
  const s = SERIES.find((x) => x.id === sid)
  const slug = s.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
  return { seriesId: sid, seriesTitle: s.title, episode: e, title: `${s.title} - S01E${String(e).padStart(2, '0')}`, url: `https://example.org/anime/${slug}/staffel-1/episode-${e}` }
}
store.setQueue(
  [
    job({ ...ep('s1', 7), status: 'downloading', progress: 64, loadedBytes: 301_000_000, totalBytes: 470_000_000, speedBps: 8_400_000, etaSeconds: 21, activeHoster: 'Direkt' }),
    job({ ...ep('s2', 14), status: 'uploading', progress: 38, loadedBytes: 160_000_000, totalBytes: 421_000_000, speedBps: 5_100_000, etaSeconds: 51 }),
    job({ ...ep('s4', 13), status: 'queued' }),
    job({ ...ep('s5', 4), status: 'waiting_language', nextRetryAt: now + 3 * 3_600_000, error: 'Bisher nur auf Englisch Sub verfügbar.' }),
    job({ ...ep('s2', 13), status: 'completed', progress: 100, totalBytes: 438_000_000, drivePath: 'Serien/The Eminence in Shadow/Staffel 1/The Eminence in Shadow - S01E13.mp4', completedAt: now - 25 * 60_000 }),
    job({ ...ep('s4', 12), status: 'completed', progress: 100, totalBytes: 402_000_000, drivePath: "Serien/JoJo's Bizarre Adventure/Staffel 1/JoJo's Bizarre Adventure - S01E12.mp4", completedAt: now - 95 * 60_000 }),
  ],
  true,
)

const logs = [
  ['sync', '2 neue Folgen eingereiht', '7 Serien überprüft.'],
  ['download', 'Folge bereit: The Eminence in Shadow', 'The Eminence in Shadow - S01E13.mp4 liegt in Sondra/Serien/The Eminence in Shadow/Staffel 1.'],
  ['sync', 'Mit Google Drive abgeglichen', 'Sondra-Merkliste.sqlite ist auf allen Geräten aktuell.'],
  ['download', "Folge bereit: JoJo's Bizarre Adventure", "JoJo's Bizarre Adventure - S01E12.mp4 liegt in Sondra/Serien/JoJo's Bizarre Adventure/Staffel 1."],
]
for (const [category, title, message] of logs.reverse()) store.addLog({ category, title, message })

// Kalender
const send = (route, body) =>
  fetch(`${engine.url}api/ad/${route}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
for (const s of SERIES) if (s.airing) await send('calendar/airing', { seriesId: s.id, airing: s.airing })
await send('calendar/event', { event: { title: 'Anime-Abend', date: ymd(4), time: '20:00', endTime: '23:00', repeat: 'weekly', remind: 60 } })
await send('releases/preview', { url: `${base}/sendeplan.ics` })
await send('releases/save', { feed: { url: `${base}/sendeplan.ics`, provider: 'ical', label: 'Sendeplan', mode: 'merkliste' } })

// --- Bilder ---------------------------------------------------------------------
const browser = await chromium.launch({ ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}) })
const ctx = await browser.newContext({ viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 2, colorScheme: THEME })
const page = await ctx.newPage()
await page.addInitScript((theme) => {
  try {
    localStorage.setItem('sondra:theme', theme)
    // Zeitlose Bilder: ohne Schnee und andere Festtage.
    localStorage.setItem('sondra:festtage', JSON.stringify(Object.fromEntries(['neujahr', 'valentin', 'ostern', 'bundesfeier', 'halloween', 'schnee', 'weihnachten'].map((id) => [id, 'off']))))
  } catch {}
}, THEME)
await page.goto(engine.url, { waitUntil: 'networkidle' })
await page.waitForSelector('[data-tab]')
const shoot = async (panel, file, prep) => {
  await page.click(`[data-tab][data-panel="${panel}"]`)
  await page.waitForTimeout(900)
  if (prep) await prep()
  await page.waitForTimeout(700)
  await page.screenshot({ path: path.join(OUT, file) })
  console.log('ok', file)
}
await shoot('uebersicht', '1-uebersicht.png')
await shoot('merkliste', '2-merkliste.png')
await shoot('kalender', '3-kalender.png')
await shoot('warteschlange', '4-warteschlange.png', async () => {
  await page.fill('input[placeholder*="Medienadresse"]', 'https://example.org/anime/naruto/staffel-1')
  await page.locator('input[placeholder*="Medienadresse"]').blur()
})
await shoot('speicher', '5-speicher.png', async () => {
  await page.waitForTimeout(1500)
})
await shoot('einstellungen', '6-einstellungen.png', async () => {
  await page.click('[data-settings-tab="betrieb"]')
})

await browser.close()
await engine.close()
mock.close()
fs.rmSync(dataDir, { recursive: true, force: true })
