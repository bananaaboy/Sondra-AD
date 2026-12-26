import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { chromium } from 'playwright-core'

process.env.SONDRA_TEST_ALLOW_LOCAL = '1'

import { createEngineServer } from '../../engine/httpServer.mjs'
import { todayYmd } from '../../shared/calendarRules.mjs'
import { normalizeMerkItem } from '../../shared/merklisteMerge.mjs'

function startE2EMockServer() {
  const driveFiles = new Map()
  let nextId = 1
  const payload = crypto.randomBytes(512 * 1024)

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url || '/', `http://${req.headers.host}`)
    const origin = `http://${req.headers.host}`

    if (u.pathname === '/drive/v3/about') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          user: { displayName: 'E2E Konto', emailAddress: 'e2e@sondra.local' },
          storageQuota: {
            limit: String(15 * 1024 ** 3),
            usage: String(2 * 1024 ** 3),
            usageInDrive: String(2 * 1024 ** 3),
            usageInDriveTrash: '0',
          },
        }),
      )
      return
    }

    if (u.pathname === '/drive/v3/files' && req.method === 'GET') {
      const q = u.searchParams.get('q') || ''
      const wantTrashed = q.includes('trashed = true')
      const parentIds = [...q.matchAll(/'([^']+)' in parents/g)].map((m) => m[1])
      const nameMatch = q.match(/name = '([^']+)'/)
      const wantFolder = q.includes("mimeType = 'application/vnd.google-apps.folder'")
      const wantNotFolder = q.includes("mimeType != 'application/vnd.google-apps.folder'")

      const matched = [...driveFiles.values()].filter((f) => {
        if (Boolean(f.trashed) !== wantTrashed) return false
        if (parentIds.length && !parentIds.some((id) => f.parents.includes(id))) return false
        if (nameMatch && f.name !== nameMatch[1]) return false
        if (wantFolder && f.mimeType !== 'application/vnd.google-apps.folder') return false
        if (wantNotFolder && f.mimeType === 'application/vnd.google-apps.folder') return false
        return true
      })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          files: matched.map((f) => ({
            id: f.id,
            name: f.name,
            size: String(f.data.byteLength),
            modifiedTime: f.modifiedTime,
            mimeType: f.mimeType,
            parents: f.parents,
            appProperties: f.appProperties,
          })),
        }),
      )
      return
    }

    if (u.pathname === '/drive/v3/files' && req.method === 'POST') {
      const chunks = []
      for await (const c of req) chunks.push(c)
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      const id = `f-${nextId++}`
      const rec = {
        id,
        name: body.name,
        mimeType: body.mimeType,
        parents: body.parents || ['root'],
        appProperties: body.appProperties || {},
        trashed: false,
        modifiedTime: new Date().toISOString(),
        data: Buffer.alloc(0),
      }
      driveFiles.set(id, rec)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ id, name: rec.name, mimeType: rec.mimeType, parents: rec.parents }))
      return
    }

    const fidMatch = u.pathname.match(/^\/drive\/v3\/files\/([^/]+)$/)
    if (fidMatch) {
      const f = driveFiles.get(decodeURIComponent(fidMatch[1]))
      if (!f) {
        res.writeHead(404)
        res.end('{}')
        return
      }
      if (req.method === 'GET' && u.searchParams.get('alt') === 'media') {
        res.writeHead(200, { 'content-type': f.mimeType })
        res.end(f.data)
        return
      }
      if (req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ id: f.id, name: f.name, trashed: f.trashed, mimeType: f.mimeType, parents: f.parents }))
        return
      }
      if (req.method === 'DELETE') {
        driveFiles.delete(f.id)
        res.writeHead(204)
        res.end()
        return
      }
    }

    if (u.pathname.startsWith('/upload/drive/v3/files')) {
      const chunks = []
      for await (const c of req) chunks.push(c)
      const raw = Buffer.concat(chunks)
      const existingMatch = u.pathname.match(/^\/upload\/drive\/v3\/files\/([^/]+)$/)
      if (existingMatch) {
        const f = driveFiles.get(decodeURIComponent(existingMatch[1]))
        f.data = raw
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ id: f.id, name: f.name, size: String(raw.byteLength), mimeType: f.mimeType, parents: f.parents, appProperties: f.appProperties }))
        return
      }
      const ct = String(req.headers['content-type'] || '')
      const boundary = ct.match(/boundary=(.+)$/)?.[1]?.trim() || ''
      const sep = Buffer.from(`--${boundary}`)
      const firstIdx = raw.indexOf('\r\n\r\n')
      const metaEnd = raw.indexOf(sep, firstIdx)
      const meta = JSON.parse(raw.subarray(firstIdx + 4, metaEnd - 2).toString('utf8'))
      const secEnd = raw.indexOf('\r\n\r\n', metaEnd)
      const endBound = raw.lastIndexOf(Buffer.from(`\r\n--${boundary}--`))
      const data = Buffer.from(raw.subarray(secEnd + 4, endBound))
      const id = `f-${nextId++}`
      const rec = {
        id,
        name: meta.name,
        mimeType: meta.mimeType || 'video/mp4',
        parents: meta.parents || ['root'],
        appProperties: meta.appProperties || {},
        trashed: false,
        modifiedTime: new Date().toISOString(),
        data,
      }
      driveFiles.set(id, rec)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ id, name: rec.name, size: String(data.byteLength), mimeType: rec.mimeType, parents: rec.parents, appProperties: rec.appProperties }))
      return
    }

    if (u.pathname === '/anime/stream/dandadan') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(`
        <div class="series-title"><h1><span>Dandadan</span></h1></div>
        <a href="/anime/stream/dandadan/staffel-1">S1</a>
        <a href="/anime/stream/dandadan/staffel-1/episode-1">E1</a>
      `)
      return
    }

    if (u.pathname === '/anime/stream/dandadan/staffel-1/episode-1') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(`
        <div class="series-title"><h1><span>Dandadan</span></h1></div>
        <ul><li class="episodeLink" data-lang-key="3" data-link-target="/redirect/1"><h4>Filemoon</h4></li></ul>
      `)
      return
    }

    // Eine Serie mit zwei Staffeln und einem Film, zum Auswählen.
    const orion = /^\/anime\/stream\/orion(?:\/(?:staffel-(\d+)|filme)(?:\/(?:episode|film)-(\d+))?)?$/.exec(u.pathname)
    if (orion) {
      const season = u.pathname.includes('/filme') ? 0 : Number(orion[1] ?? 1)
      const at = (nr, ep = '') => `/anime/stream/orion/${nr ? `staffel-${nr}` : 'filme'}${ep && `/${nr ? 'episode' : 'film'}-${ep}`}`
      const count = [1, 2, 3][season]
      if (!count || Number(orion[2] ?? 1) > count) {
        res.writeHead(302, { Location: '/anime/stream/orion' })
        res.end()
        return
      }
      const rows = Array.from({ length: count }, (_, i) => `<tr data-episode-id="${i + 1}"><td><a href="${at(season, i + 1)}">${i + 1}</a></td><td><a href="${at(season, i + 1)}"><strong>Titel ${season}-${i + 1}</strong></a></td></tr>`)
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(`
        <div class="series-title"><h1><span>Orion</span></h1></div>
        ${[1, 2, 0].map((nr) => `<a href="${at(nr)}">${nr || 'Filme'}</a>`).join('')}
        ${orion[2] ? '<ul><li class="episodeLink" data-lang-key="3" data-link-target="/redirect/1"><h4>Filemoon</h4></li></ul>' : `<table>${rows.join('')}</table>`}
      `)
      return
    }

    if (u.pathname === '/redirect/1') {
      res.writeHead(302, { Location: `${origin}/filemoon/ep1` })
      res.end()
      return
    }

    if (u.pathname === '/filemoon/ep1') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(`<script>file: "${origin}/media/ep1.mp4"</script>`)
      return
    }

    if (u.pathname === '/media/ep1.mp4') {
      res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': String(payload.byteLength) })
      res.end(payload)
      return
    }

    if (u.pathname === '/animekalender') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end('<h1>Kalender</h1>')
      return
    }

    if (u.pathname === '/api/calendar') {
      const entry = (title, slug) => ({ title, url: `/anime/${slug}/staffel-1/episode-2`, season: 1, episode: 2, time: '23:59', language_id: 3 })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ [todayYmd()]: [entry('Dandadan', 'dandadan'), entry('Fremde Serie', 'fremde-serie')] }))
      return
    }

    res.writeHead(404)
    res.end()
  })

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        baseUrl: `http://127.0.0.1:${server.address().port}`,
        close: () => new Promise((r) => server.close(() => r())),
      })
    })
  })
}

async function runE2E() {
  if (!fs.existsSync('dist/index.html')) {
    throw new Error('dist/index.html fehlt. Zuerst `npm run build` ausführen.')
  }

  const mock = await startE2EMockServer()
  process.env.SONDRA_DRIVE_API_BASE = `${mock.baseUrl}/drive/v3`
  process.env.SONDRA_DRIVE_UPLOAD_BASE = `${mock.baseUrl}/upload/drive/v3`

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sondra-ad-e2e-'))
  const engine = await createEngineServer({
    rootDir: path.resolve('dist'),
    dataDir: workDir,
    port: 0,
    runtimeMode: 'server',
  })

  await engine.driveAuth.setDirectRefreshToken({
    refreshToken: 'e2e-refresh',
    accessToken: 'e2e-access',
    expiresIn: 3600,
  })

  let browser = null
  try {
    // Ohne eigenen Browser von Playwright: der des Systems, wenn er genannt ist oder am üblichen Ort liegt.
    const systemBrowser = [process.env.CHROMIUM_PATH, '/opt/pw-browsers/chromium'].find((file) => file && fs.existsSync(file))
    browser = await chromium.launch({ headless: true, ...(systemBrowser ? { executablePath: systemBrowser } : {}) })
    const page = await browser.newPage({ viewport: { width: 1366, height: 860 } })
    const pageErrors = []
    page.on('pageerror', (err) => pageErrors.push(err.message))
    page.on('console', (msg) => {
      if (msg.type() === 'error') pageErrors.push(msg.text())
    })

    await page.goto(engine.url, { waitUntil: 'networkidle' })
    await page.waitForSelector('h1:has-text("Sondra")')

    const tabCount = await page.locator('[data-tab]').count()
    assert.equal(tabCount, 7)

    const driveBtnDots = await page.locator('header button:has-text("Drive") span.rounded-pill').count()
    assert.equal(driveBtnDots, 0)
    const headerStatusPills = await page.locator('header button:has-text("Aktiv"), header button:has-text("Pausiert")').count()
    assert.equal(headerStatusPills, 0)

    await page.click('[data-tab][data-panel="merkliste"]')
    await page.waitForSelector('h2:has-text("Merkliste")')

    await page.click('button:has-text("Serie hinzufügen")')
    await page.fill('dialog input[placeholder*="aniworld"]', `${mock.baseUrl}/anime/stream/dandadan`)
    await page.fill('dialog input[placeholder*="Frieren"]', 'Dandadan')
    await page.click('dialog button:has-text("Speichern & prüfen")')

    await page.waitForSelector('main li:has-text("Dandadan") [data-open]:has-text("Alle ungesehenen Folgen geladen")', { timeout: 15_000 })

    await page.click('button:has-text("Regeln")')
    await page.waitForSelector('dialog:has-text("Staffel-spezifische Downloads")')
    await page.click('dialog button:has-text("+ Staffel")')
    await page.waitForSelector('dialog:has-text("Staffel 2")')
    await page.click('dialog button:has-text("Regeln übernehmen")')

    // Kalender wie in Sondra: Woche ab Montag, eigener Termin, Serie mit Sendetag.
    await page.click('[data-tab][data-panel="kalender"]')
    await page.waitForSelector('h2:has-text("Kalender")')
    assert.equal(await page.locator('section[aria-label^="Montag"]').count(), 1)
    await page.waitForSelector('text=Diese Woche ist leer.')
    await page.click('button:has-text("Termin eintragen")')
    await page.waitForSelector('dialog:has-text("Neuer Eintrag")')
    await page.fill('dialog label:has-text("Name") input', 'Filmabend')
    await page.fill('dialog label:has-text("Uhrzeit") input', '19:30')
    await page.click('dialog button:has-text("Eintragen")')
    await page.waitForSelector('section button:has-text("Filmabend")')
    await page.waitForSelector('section button:has-text("19:30")')
    await page.click('section button:has-text("Filmabend")')
    await page.waitForSelector('dialog:has-text("Eintrag ändern")')
    await page.keyboard.press('Escape')
    await page.click('button:text-is("Eintrag")')
    await page.click('dialog button[role="radio"]:has-text("Serie, die jede Woche läuft")')
    await page.selectOption('dialog label:has-text("Wochentag") select', '0')
    await page.click('dialog button:has-text("Eintragen")')
    await page.waitForSelector('section[aria-label^="Montag"] button:has-text("Dandadan")')
    await page.screenshot({ path: path.join(workDir, 'kalender.png') })
    if (process.env.SONDRA_E2E_SHOTS) {
      fs.copyFileSync(path.join(workDir, 'kalender.png'), path.join(process.env.SONDRA_E2E_SHOTS, 'kalender.png'))
    }

    await page.click('[data-tab][data-panel="merkliste"]')
    await page.waitForSelector('h2:has-text("Merkliste")')

    await page.click('button:has-text("Verlauf")')
    await page.waitForSelector('dialog:has-text("Zuletzt geschaut (Verlauf)")')
    await page.click('dialog button:has-text("Schließen")')

    await page.click('[data-tab][data-panel="warteschlange"]')
    await page.waitForSelector('h2:has-text("Warteschlange")')
    await page.waitForSelector('button:has-text("Danach herunterfahren")')
    await page.waitForFunction(() => document.body.innerText.includes('Fertig'), null, { timeout: 10_000 })

    await page.click('[data-tab][data-panel="speicher"]')
    await page.waitForSelector('h2:has-text("Speicher & Archiv")')
    await page.click('button:has-text("Vorschau berechnen")')
    await page.waitForFunction(() => document.body.innerText.includes('Es wird nichts gelöscht'), null, { timeout: 10_000 })

    await page.click('[data-tab][data-panel="protokoll"]')
    await page.waitForSelector('h2:has-text("Protokoll")')
    await page.waitForFunction(() => document.body.innerText.includes('Geladen: Dandadan'), null, { timeout: 10_000 })

    await page.click('[data-tab][data-panel="warteschlange"]')
    await page.click('button:has-text("Verlauf leeren")')
    await page.waitForFunction(() => document.body.innerText.includes('Verlauf (0)'), null, { timeout: 5_000 })

    // Ein Serienlink lädt nichts ungefragt: Erst stehen Staffeln, Filme und Folgen zum Ankreuzen da.
    await page.fill('main form input', `${mock.baseUrl}/anime/stream/orion`)
    await page.click('main form button:has-text("Einreihen")')
    await page.waitForSelector('[data-season-chooser]:has-text("2 Staffeln und Filme")')
    assert.equal(engine.store.getQueue().some((job) => job.title.startsWith('Orion')), false)
    await page.click('[data-season="2"] summary')
    await page.click('[data-season="2"] label:has-text("Titel 2-1") input')
    await page.click('[data-season="2"] label:has-text("Titel 2-2") input', { modifiers: ['Shift'] })
    await page.click('[data-season-chooser] button:has-text("Auswahl laden (2)")', { trial: true })
    // Auf die Merkliste: Das Formular ist ausgefüllt, und die Haken stehen danach noch da.
    await page.click('[data-season-chooser] button:has-text("Auf die Merkliste")')
    await page.waitForSelector('dialog[open]:has-text("Serie auf die Merkliste setzen")')
    assert.equal(await page.inputValue('dialog[open] input[placeholder*="Frieren"]'), 'Orion')
    assert.equal(await page.inputValue('dialog[open] input[placeholder*="aniworld"]'), `${mock.baseUrl}/anime/stream/orion`)
    await page.keyboard.press('Escape')
    await page.click('[data-tab][data-panel="warteschlange"]')
    await page.click('[data-season-chooser] button:has-text("Auswahl laden (2)")', { trial: true })
    await page.click('[data-season="0"] > input')
    await page.click('[data-season-chooser] button:has-text("Auswahl laden")')
    await page.waitForSelector('[role="status"]:has-text("3 Einträge eingereiht.")')
    await page.waitForSelector('[data-season-chooser]', { state: 'detached' })
    await page.waitForFunction(() => document.body.innerText.includes('Verlauf (3)'), null, { timeout: 15_000 })
    assert.deepEqual(
      engine.store.getQueue().filter((job) => job.title.startsWith('Orion')).map((job) => [job.title, job.status]).sort(),
      [['Orion - Film 1 - Titel 0-1', 'completed'], ['Orion - S02E01 - Titel 2-1', 'completed'], ['Orion - S02E02 - Titel 2-2', 'completed']],
    )
    // Eine einzelne Folge, die es dort nicht gibt: Das steht dann auch so da.
    await page.fill('main form input', `${mock.baseUrl}/anime/stream/orion/staffel-2/episode-9`)
    await page.click('main form button:has-text("Einreihen")')
    await page.waitForSelector('main li:has-text("S02E09"):has-text("Nicht gefunden")')
    await page.click('main li:has-text("S02E09") button:has-text("Entfernen")')
    await page.waitForSelector('main li:has-text("S02E09")', { state: 'detached' })
    await page.click('button:has-text("Verlauf leeren")')
    await page.waitForFunction(() => document.body.innerText.includes('Verlauf (0)'), null, { timeout: 5_000 })

    // Zu jeder Serie der Merkliste führt derselbe Weg: Unter ihrem Balken steht, was vom Ungesehenen da ist, daneben „Folgen wählen“.
    const listed = engine.store.getMerkItems()
    const seasons = [{ number: 1, episodes: 2, watched: [1, 2] }, { number: 2, episodes: 3, watched: [] }, { number: 0, episodes: 1, watched: [] }]
    engine.store.saveMerkliste([...listed, normalizeMerkItem({ id: 'orion', title: 'Orion', url: `${mock.baseUrl}/anime/stream/orion`, season: 2, episode: 1, seasons })])
    engine.store.markEpisodeDownloaded('orion', 2, 1, { fileName: 'Orion - S02E01.mp4', sizeBytes: 1000 })
    await page.reload({ waitUntil: 'networkidle' })
    await page.click('[data-tab][data-panel="merkliste"]')
    await page.waitForSelector('button:has-text("Am Schauen (2)")')
    await page.waitForSelector('[data-series="orion"] [data-open]:has-text("1 von 3 ungesehenen geladen")')
    assert.deepEqual(
      await page.locator('[data-series="orion"] [data-open] span[title]').evaluateAll((parts) => parts.map((part) => part.title)),
      ['Staffel 2: 1 von 3 ungesehenen geladen', 'Filme: 0 von 1 ungesehenen geladen'],
    )
    // Mehrere Serien auf einmal: Es ändert sich nur, was gewählt wurde.
    const ownRules = () => engine.store.getConfig().seriesOverrides
    const rulesBefore = ownRules()
    engine.store.saveConfig({ seriesOverrides: { ...rulesBefore, orion: { language: 'ger_dub', enabled: false } } })
    await page.click('button:has-text("Mehrere anpassen")')
    assert.equal(await page.locator('main [data-series] button:text-is("Regeln")').count(), 0)
    assert.equal(await page.locator('button:has-text("Regeln anpassen")').isDisabled(), true)
    await page.click('[role="toolbar"] button:text-is("Alle")')
    await page.waitForSelector('[role="toolbar"]:has-text("2 Serien gewählt")')
    await page.click('button:has-text("Regeln anpassen")')
    await page.selectOption('dialog label:has-text("Videoqualität") select', { label: '720p (HD)' })
    await page.selectOption('dialog label:has-text("Auto-Download") select', { label: 'Aus' })
    await page.click('dialog button:has-text("Für 2 Serien übernehmen")')
    await page.waitForSelector('[role="toolbar"]', { state: 'detached' })
    assert.deepEqual(ownRules().orion, { language: 'ger_dub', enabled: false, videoPref: '720p' })
    assert.equal(ownRules()[listed[0].id].videoPref, '720p')
    await page.waitForFunction(() => document.querySelectorAll('main [data-series] [role="switch"][aria-checked="false"]').length === 2)
    engine.store.saveConfig({ seriesOverrides: rulesBefore })
    await page.reload({ waitUntil: 'networkidle' })

    await page.click('[data-series="orion"] button:has-text("Folgen wählen")')
    await page.waitForSelector('[data-season-chooser]:has-text("Orion")')
    await page.click('[data-season="2"] summary')
    await page.waitForSelector('[data-season="2"] label:has-text("Titel 2-1"):has-text("Geladen")')
    await page.click('[data-season-chooser] button[aria-label="Schließen"]')
    await page.waitForSelector('[data-season-chooser]', { state: 'detached' })
    engine.store.unmarkEpisode('orion', 2, 1)
    engine.store.saveMerkliste(listed)

    // Jeder Bereich beginnt mit demselben Kopf: Formen, Name, ein Satz.
    for (const panel of ['uebersicht', 'merkliste', 'kalender', 'warteschlange', 'speicher', 'protokoll', 'einstellungen']) {
      await page.click(`[data-tab][data-panel="${panel}"]`)
      await page.waitForSelector(`main h2`)
      assert.equal(await page.locator('main [data-page-head]').count(), 1, panel)
      assert.equal(await page.locator('main [data-page-head] [data-shape-art]').count(), 1, panel)
    }

    // Archiv: eine in Sondra archivierte Serie wird nicht mehr überwacht und lässt sich zurückholen.
    const series = engine.store.getMerkItems()[0]
    await page.evaluate(
      (id) =>
        fetch('/api/ad/merkliste/archive', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id, archived: true }),
        }).then((r) => r.json()),
      series.id,
    )
    await page.reload({ waitUntil: 'networkidle' })
    await page.click('[data-tab][data-panel="merkliste"]')
    await page.waitForSelector('[data-archived]')
    await page.click('button:has-text("Archiviert (1)")')
    await page.click('button:has-text("Aus dem Archiv holen")')
    await page.waitForSelector('button:has-text("Archiviert (0)")')
    assert.equal(engine.store.getMerkItems()[0].archive.state, 'out')

    // Release-Kalender: einbinden, nur die Merkliste zeigen, dann alle; eine fremde Serie auf die Merkliste setzen.
    await page.click('[data-tab][data-panel="kalender"]')
    await page.click('[data-page-head] button:has-text("Release")')
    await page.fill('dialog input[placeholder*="animekalender"]', `${mock.baseUrl}/animekalender`)
    await page.click('dialog button:text-is("Laden")')
    await page.waitForSelector('text=2 Einträge aus 2 Serien gefunden, 1 davon auf Ihrer Merkliste.')
    await page.click('dialog button:has-text("In den Kalender übernehmen")')
    await page.waitForSelector('[data-calendar-entry="release"]:has-text("S01E02")')
    assert.equal(await page.locator('[data-calendar-entry="release"]').count(), 1)
    await page.click('[data-tab][data-panel="uebersicht"]')
    await page.waitForSelector('[data-upcoming] li:has-text("Dandadan"):has-text("S01E02")')
    await page.click('[data-tab][data-panel="kalender"]')
    await page.click('[data-release-feeds] button:has-text("AniWorld")')
    await page.click('dialog button[role="radio"]:text-is("Alle")')
    await page.click('dialog button:has-text("Änderungen speichern")')
    await page.click('[data-calendar-entry="release"]:has-text("Fremde Serie")')
    await page.click('dialog button:has-text("Auf die Merkliste")')
    // Die Testadresse ist keine von AniWorld: Dann öffnet sich das Formular, der Name steht schon da.
    await page.waitForSelector('dialog[open]:has-text("Serie auf die Merkliste setzen")')
    assert.equal(await page.inputValue('dialog input[placeholder*="Frieren"]'), 'Fremde Serie')
    await page.selectOption('dialog label:has-text("Status") select', 'hiatus')
    await page.click('dialog button:has-text("Speichern & prüfen")')
    // Filterknöpfe gibt es nur für Status, die vorkommen.
    await page.click('main button[aria-pressed]:has-text("Hiatus")')
    assert.equal(await page.locator('main button[aria-pressed]:has-text("Pausiert")').count(), 0)
    await page.waitForFunction(() => !document.querySelector('main').innerText.includes('Dandadan'))
    assert.equal(engine.store.getMerkItems().find((item) => item.title === 'Fremde Serie')?.status, 'hiatus')

    // Gesperrte Serie: Ihr Name steht nirgends, bis man sie einblendet.
    const lock = (locked) =>
      engine.store.saveMerkliste(engine.store.getMerkItems().map((item) => (item.title === 'Dandadan' ? { ...item, extra: { ...item.extra, locked } } : item)))
    lock(true)
    await page.waitForSelector('[data-locked-series]')
    for (const panel of ['uebersicht', 'kalender', 'warteschlange', 'speicher', 'protokoll', 'merkliste']) {
      await page.click(`[data-tab][data-panel="${panel}"]`)
      await page.waitForTimeout(150)
      assert.equal(/dandadan/i.test(await page.evaluate(() => document.body.innerHTML)), false, panel)
    }
    await page.click('[data-locked-series] button:has-text("Einblenden")')
    await page.waitForSelector('li:has-text("Dandadan"):has-text("Gesperrt")')
    lock(false)
    await page.waitForSelector('[data-locked-series]', { state: 'detached' })

    // Schnellsuche: Strg+K, tippen, Eingabetaste.
    await page.keyboard.press('Control+k')
    await page.waitForSelector('[data-command-palette][open]')
    await page.keyboard.type('nachtmodus')
    await page.waitForSelector('[data-search-result="teil:zeitplan"][aria-selected="true"]')
    await page.keyboard.press('Enter')
    await page.waitForSelector('[data-settings-part="zeitplan"]')
    await page.click('[data-open-search]')
    await page.keyboard.type('dandadan')
    await page.waitForSelector('[data-search-group="serie"] [role="option"]')
    await page.keyboard.press('Escape')
    await page.waitForSelector('[data-command-palette][open]', { state: 'detached', timeout: 3_000 })

    await page.click('[data-tab][data-panel="einstellungen"]')
    await page.waitForSelector('h2:has-text("Einstellungen")')
    assert.equal(await page.locator('[data-settings-tab]').count(), 8)
    await page.click('[data-settings-tab="verbindung"]')
    await page.click('label:has-text("Sondra Wrapped"), button:has-text("Sondra Wrapped")')
    await page.waitForTimeout(400)
    assert.equal(engine.store.getConfig().countInWrapped, false)
    await page.click('[data-settings-tab="darstellung"]')
    await page.waitForSelector('[data-festtage-state]')
    await page.click('[data-festtag-row="schnee"] button:text-is("Immer")')
    await page.waitForSelector('.fest-sky', { state: 'attached' })
    await page.click('[data-festtage-all="off"]')
    await page.waitForSelector('.fest-sky', { state: 'detached' })
    await page.click('[data-settings-tab="downloads"]')
    await page.waitForSelector('text=Sprach-Priorität & Auto-Upgrade')
    await page.click('[data-settings-tab="betrieb"]')
    await page.waitForSelector('text=Mit Windows automatisch starten')
    await page.click('[data-settings-tab="zeitplan"]')
    await page.waitForSelector('text=Download-Zeitfenster / Nachtmodus')
    await page.waitForSelector('text=Geplantes Herunterfahren')
    await page.click('[data-settings-tab="meldungen"]')
    await page.waitForSelector('text=Benachrichtigungen & Handy-Push')
    await page.click('[data-settings-tab="erweitert"]')
    await page.waitForSelector('text=Hoster-Reihenfolge')

    await page.click('footer button:has-text("Was ist neu in")')
    await page.waitForSelector('dialog:has-text("Was ist neu")')
    const { version } = JSON.parse(fs.readFileSync('package.json', 'utf8'))
    await page.waitForSelector(`dialog [data-release="${version}"]`)
    await page.keyboard.press('Escape')

    await page.click('header button[aria-label^="Erscheinungsbild"]')
    await page.waitForTimeout(200)

    // Die Windows-App, mit nachgebauter Brücke: Updates melden sich nur, wenn es etwas zu tun gibt, und in jeder Fensterbreite.
    const appPage = await browser.newPage({ viewport: { width: 1366, height: 700 } })
    appPage.on('pageerror', (err) => pageErrors.push(err.message))
    await appPage.addInitScript(() => {
      let state = { status: 'current', version: '1.0.0', channel: 'setup' }
      let tell = () => {}
      window.fakeUpdate = (next, quietly) => {
        state = { version: '1.0.0', channel: 'setup', ...next }
        if (!quietly) tell(state)
      }
      window.sondraAd = {
        isDesktopApp: true,
        updateState: async () => state,
        checkForUpdates: async () => {
          state = { ...state, status: 'checking' }
          setTimeout(() => window.fakeUpdate({ status: 'current' }), 400)
          return state
        },
        installUpdate: async () => (window.installAsked = true),
        onUpdate: (listener) => {
          tell = listener
          return () => {}
        },
      }
    })
    await appPage.goto(engine.url, { waitUntil: 'networkidle' })
    const chip = appPage.locator('header [data-version-chip]')
    assert.equal(await chip.innerText(), 'v1.0.0')
    assert.equal(await appPage.locator('header [data-update]').count(), 0)
    await chip.click()
    await appPage.waitForSelector('header [data-version-chip] :text-is("Suche Updates …")')
    await appPage.waitForSelector('header [data-version-chip] :text-is("v1.0.0 ist aktuell")')
    for (const width of [1366, 1000, 768, 640, 430, 360]) {
      await appPage.setViewportSize({ width, height: 700 })
      for (const next of [{ status: 'current' }, { status: 'downloading', next: '1.0.1', percent: 100 }, { status: 'error', message: 'Kein Netz' }, { status: 'ready', next: '1.0.1' }, { status: 'ready', next: '1.0.1', waiting: true }]) {
        await appPage.evaluate((state) => window.fakeUpdate(state), next)
        await appPage.waitForFunction((status) => (document.querySelector('header [data-update]')?.dataset.update ?? 'current') === status, next.status)
        const row = await appPage.evaluate(() => {
          const line = document.querySelector('header .shell')
          return { over: line.scrollWidth - line.clientWidth, height: line.getBoundingClientRect().height }
        })
        assert.ok(row.over <= 0 && row.height < 56, `Kopf bei ${width} px mit ${JSON.stringify(next)}: ${JSON.stringify(row)}`)
      }
    }
    await appPage.setViewportSize({ width: 1366, height: 700 })
    await appPage.waitForSelector('header [data-update]:has-text("1.0.1 folgt nach dem Download")')
    // Geht die Meldung „fertig geladen“ verloren, fragt die Seite selbst nach.
    await appPage.evaluate(() => window.fakeUpdate({ status: 'downloading', next: '1.0.1', percent: 100 }))
    await appPage.evaluate(() => window.fakeUpdate({ status: 'ready', next: '1.0.1' }, true))
    await appPage.click('header button:has-text("Auf 1.0.1 aktualisieren")')
    await appPage.waitForFunction(() => window.installAsked === true)

    // 1.1.2: Reaktionsschnelle Reiterleiste & Bernstein-Anzeige (data-tabrule) über alle Fensterbreiten.
    const checkTabRuleAlignment = async (targetPage, attr, label) => {
      const info = await targetPage.evaluate((tabAttr) => {
        const nav = document.querySelector('header nav')
        const active = nav?.querySelector(`[${tabAttr}][aria-current="page"]`)
        const rule = nav?.querySelector('[data-tabrule]')
        const more = nav?.querySelector('[data-tab-more]')
        if (!nav || !active || !rule) return { ok: false, reason: 'missing element' }
        const navBox = nav.getBoundingClientRect()
        const actBox = active.getBoundingClientRect()
        const ruleBox = rule.getBoundingClientRect()
        const cs = window.getComputedStyle(active)
        const padL = parseFloat(cs.paddingLeft) || 0
        const padR = parseFloat(cs.paddingRight) || 0
        const expectedLeft = actBox.left + padL
        const expectedWidth = actBox.width - padL - padR
        const leftDiff = Math.abs(ruleBox.left - expectedLeft)
        const widthDiff = Math.abs(ruleBox.width - expectedWidth)
        const navOverflow = nav.scrollWidth - nav.clientWidth
        const visibleInViewport = actBox.left >= navBox.left - 1 && actBox.right <= navBox.right + 1 && ruleBox.width > 8 && ruleBox.height >= 2
        return {
          ok: navOverflow <= 1 && visibleInViewport && leftDiff <= 2 && widthDiff <= 2,
          panel: active.getAttribute('data-panel'),
          navOverflow,
          visibleInViewport,
          leftDiff,
          widthDiff,
          hasMore: Boolean(more),
          visibleTabs: nav.querySelectorAll(`[${tabAttr}]`).length,
        }
      }, attr)
      assert.ok(info.ok, `Reiter-Anzeige (${label}): ${JSON.stringify(info)}`)
      return info
    }

    await appPage.evaluate(() => window.fakeUpdate({ status: 'current' }))
    for (const width of [1366, 900, 640, 430, 360]) {
      await appPage.setViewportSize({ width, height: 700 })
      await appPage.waitForTimeout(80)
      const info = await checkTabRuleAlignment(appPage, 'data-tab', `App ${width}px`)
      if (width >= 900) assert.equal(info.visibleTabs, 7, `Bei ${width}px stehen alle 7 Reiter nebeneinander`)
      if (width <= 430) assert.equal(info.hasMore, true, `Bei ${width}px fasst „Mehr“ die übrigen Reiter zusammen`)
    }
    // Über „Mehr“ bei 360 px zu „Einstellungen“ wechseln: aktiver Reiter + Anzeige rücken sichtbar in die Zeile.
    await appPage.click('header nav [data-tab-more]')
    await appPage.waitForSelector('header nav [role="menu"] [role="menuitem"][data-panel="einstellungen"]')
    await appPage.click('header nav [role="menu"] [role="menuitem"][data-panel="einstellungen"]')
    await appPage.waitForSelector('h2:has-text("Einstellungen")')
    await appPage.waitForTimeout(480)
    const narrowActive = await checkTabRuleAlignment(appPage, 'data-tab', 'App 360px Einstellungen')
    assert.equal(narrowActive.panel, 'einstellungen')
    // Zurück auf 1366 px vergrößern: alle 7 Reiter erscheinen wieder, Anzeige sitzt sofort (ohne Glide-Verzug) unter „Einstellungen“.
    await appPage.setViewportSize({ width: 1366, height: 700 })
    await appPage.waitForTimeout(80)
    const wideActive = await checkTabRuleAlignment(appPage, 'data-tab', 'App 1366px Einstellungen')
    assert.equal(wideActive.panel, 'einstellungen')
    assert.equal(wideActive.visibleTabs, 7)
    assert.equal(wideActive.hasMore, false)

    await appPage.close()

    // Nach einem Update steht einmal, was neu ist – lesbar neben dem Schmuck der Festtage.
    const newsPage = await browser.newPage({ viewport: { width: 1366, height: 700 } })
    newsPage.on('pageerror', (err) => pageErrors.push(err.message))
    await newsPage.addInitScript(() => {
      if (localStorage.getItem('sondra-ad:gesehene-version')) return
      localStorage.setItem('sondra-ad:gesehene-version', '0.9.0')
      localStorage.setItem('sondra:festtage', JSON.stringify({ halloween: 'always' }))
    })
    await newsPage.goto(engine.url, { waitUntil: 'networkidle' })
    for (const width of [1366, 768, 390, 344]) {
      await newsPage.setViewportSize({ width, height: 700 })
      const news = await newsPage.evaluate(() => {
        const line = [...document.querySelectorAll('[role="status"]')].find((el) => el.textContent.startsWith('Neu in'))
        const parts = [...line.children].map((el) => el.getBoundingClientRect()).filter((box) => box.width > 0)
        const decor = [...document.querySelectorAll('[data-fest-decor]')].map((el) => el.getBoundingClientRect())
        const covered = decor.some((d) => parts.some((b) => b.left < d.right && b.right > d.left && b.top < d.bottom && b.bottom > d.top))
        return { decor: decor.length, covered, over: line.scrollWidth - line.clientWidth }
      })
      assert.ok(news.decor > 0 && !news.covered && news.over <= 0, `„Neu in“ bei ${width} px: ${JSON.stringify(news)}`)
    }
    await newsPage.click('[role="status"] button:has-text("Ansehen")')
    await newsPage.waitForSelector(`dialog [data-release="${version}"]`)
    await newsPage.reload({ waitUntil: 'networkidle' })
    assert.equal(await newsPage.locator('[role="status"]:has-text("Neu in")').count(), 0)
    await newsPage.close()

    const webPage = await browser.newPage({ viewport: { width: 1366, height: 860 } })
    webPage.on('pageerror', (err) => pageErrors.push(err.message))
    webPage.on('console', (msg) => {
      if (msg.type() === 'error') pageErrors.push(msg.text())
    })

    await webPage.goto(`${engine.url}?web=1`, { waitUntil: 'networkidle' })
    await webPage.waitForSelector('h2:has-text("Sondra AD für Windows")')
    assert.equal(await webPage.locator('[data-site-tab]').count(), 4)
    await webPage.waitForSelector('text=Microsoft Store')
    await webPage.waitForSelector('text=Setup für Windows (.exe)')

    await webPage.click('a:has-text("Setup herunterladen")')
    await webPage.waitForSelector('dialog h3:has-text("Warum Windows warnt")')
    await webPage.click('dialog button:has-text("Abbrechen")')

    await webPage.click('[data-site-tab][data-panel="datenschutz"]')
    await webPage.waitForSelector('h2:has-text("Datenschutz")')

    await webPage.click('[data-site-tab][data-panel="lizenzen"]')
    await webPage.waitForSelector('h2:has-text("Lizenzen & Quellcode")')

    await webPage.click('[data-site-tab][data-panel="einrichtung"]')
    await webPage.waitForSelector('h2:has-text("Einrichtung & Hilfe")')
    await webPage.waitForTimeout(480)

    for (const width of [1366, 640, 360, 1366]) {
      await webPage.setViewportSize({ width, height: 860 })
      await webPage.waitForTimeout(80)
      const info = await checkTabRuleAlignment(webPage, 'data-site-tab', `Website ${width}px`)
      assert.equal(info.panel, 'einrichtung')
    }
    await webPage.close()

    assert.deepEqual(pageErrors, [])
    console.log('Browser-E2E erfolgreich abgeschlossen (App-Modus, Auswahl aus einer Serie, responsive Reiter-Anzeige + Website mit Downloads, Store, Datenschutz & Lizenzen).')
  } finally {
    await browser?.close()
    await engine.close()
    await mock.close()
    fs.rmSync(workDir, { recursive: true, force: true })
  }
}

await runE2E()
