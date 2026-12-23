import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { chromium } from 'playwright-core'

process.env.SONDRA_TEST_ALLOW_LOCAL = '1'

import { createEngineServer } from '../../engine/httpServer.mjs'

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

    await page.waitForFunction(
      () => document.body.innerText.includes('Dandadan') && document.body.innerText.includes('1 in Drive'),
      null,
      { timeout: 15_000 },
    )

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
    await page.waitForFunction(() => document.body.innerText.includes('Bereinigungs-Plan'), null, { timeout: 10_000 })

    await page.click('[data-tab][data-panel="protokoll"]')
    await page.waitForSelector('h2:has-text("Protokoll")')
    await page.waitForFunction(() => document.body.innerText.includes('Geladen: Dandadan'), null, { timeout: 10_000 })

    await page.click('[data-tab][data-panel="warteschlange"]')
    await page.click('button:has-text("Verlauf leeren")')
    await page.waitForFunction(() => document.body.innerText.includes('Verlauf (0)'), null, { timeout: 5_000 })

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
    await page.waitForSelector('text=Auto-Download an', { state: 'attached' }).catch(() => {})
    assert.equal(engine.store.getMerkItems()[0].archive.state, 'out')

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
    await page.waitForSelector(`dialog [data-release="${JSON.parse(fs.readFileSync('package.json', 'utf8')).version}"]`)
    await page.keyboard.press('Escape')

    await page.click('header button[aria-label^="Erscheinungsbild"]')
    await page.waitForTimeout(200)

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
    await webPage.close()

    assert.deepEqual(pageErrors, [])
    console.log('Browser-E2E erfolgreich abgeschlossen (App-Modus ohne Drive-Indikator + Website mit Downloads, Store, Datenschutz & Lizenzen).')
  } finally {
    await browser?.close()
    await engine.close()
    await mock.close()
    fs.rmSync(workDir, { recursive: true, force: true })
  }
}

await runE2E()
