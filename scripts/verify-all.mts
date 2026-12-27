import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

process.env.SONDRA_TEST_ALLOW_LOCAL = '1'

import { createEngineServer } from '../engine/httpServer.mjs'
import { computeNextShutdownAt, nameOfLink, normalizeInputUrl } from '../engine/scheduler.mjs'
import { createDownloaderWorker, getSeriesUsedBytes, isInsideTimeWindow, resolveEffectiveBandwidthKbps } from '../engine/downloaderWorker.mjs'
import { resolveBindIpv4 } from '../engine/mediaTools.mjs'
import { createStore } from '../engine/store.mjs'
import { openVault } from '../engine/vault.mjs'
import { downloadHlsSegmentsNative } from '../engine/transfer.mjs'
import { verifyAbgleich } from './verify-abgleich.mts'
import { verifyDesktop } from './verify-desktop.mts'
import { verifyMerkliste } from './verify-merkliste.mts'
import { verifyMp4 } from './verify-mp4.mts'
import { verifyReasons } from './verify-reasons.mts'
import { verifyReleases } from './verify-releases.mts'
import { verifyNames } from './verify-names.mts'
import { verifySafety } from './verify-safety.mts'
import { verifySpace } from './verify-space.mts'
import { verifyTransfer } from './verify-transfer.mts'
import { dispatchPushNotifications } from '../engine/pushNotify.mjs'
import { testWebdavConnection, uploadFileToWebdav } from '../engine/webdavClient.mjs'
import { checkAniworldOnlineUpdates, extractAniworld } from '../api/extractors.js'
import { decryptPairingBundle, encryptPairingBundle } from '../engine/driveAuth.mjs'
import { checkRecord } from '../shared/deviceIdentity.mjs'
import { deserializeSondraSqlite, serializeSondraSqlite } from '../shared/sqlite.mjs'
import {
  LOCAL_PICTURE,
  buildAniworldEpisodeUrl,
  deriveLinkTitle,
  folderMatchKey,
  isLocked,
  localSeriesFolderName,
  maskLocked,
  mergeAppState,
  mergeShared,
  normalizeMerkItem,
  parseLinkEpisodeInfo,
  readSharedMerkliste,
  seasonNumberFromFolderName,
  seriesFolderName,
  sharedKey,
  sharedSqliteBytes,
  upgradeStoredSeriesUrl,
  urlsMatchSeries,
} from '../shared/merklisteMerge.mjs'
import { sniffMediaBuffer } from '../engine/mediaCheck.mjs'
import {
  addDays as calAddDays,
  itemsOn as calItemsOn,
  occursOn as calOccursOn,
  restsOn,
  weekdayOf as calWeekdayOf,
} from '../shared/calendarRules.mjs'
import { createCalendarStore, normalizeEvent as normalizeCalEvent, readCalendarFile } from '../engine/calendar.mjs'
import { foldText, pastedUrl, quickSearch, type QuickEntry } from '../src/lib/quickSearch'
import { EventEmitter } from 'node:events'
import { spawnSync } from 'node:child_process'
import { buildTrayIconPng } from '../desktop/trayIcon.mjs'
import { makeStoreTiles } from './store-tiles.mjs'

const md5Of = (bytes: Uint8Array) => crypto.createHash('md5').update(bytes).digest('hex')

function startMockEcosystem() {
  const driveQueries = []
  const driveReads: string[] = []
  const driveFiles = new Map()
  const uploadSessions = new Map()
  let nextId = 1
  let quotaLimitBytes = 20 * 1024 ** 3
  let otherUsageBytes = 2 * 1024 * 1024

  let voeShouldFail = true
  let s1e3Languages = [2]
  let season2Released = false
  const mp4Payload = crypto.randomBytes(6 * 1024 * 1024)

  const calcSondraBytes = () => {
    let sum = 0
    for (const f of driveFiles.values()) {
      if (f.mimeType !== 'application/vnd.google-apps.folder') sum += f.data.byteLength
    }
    return sum
  }

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url || '/', `http://${req.headers.host}`)

    if (u.pathname === '/oauth/token' && req.method === 'POST') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          access_token: 'mock-access-token',
          refresh_token: 'mock-refresh-token',
          expires_in: 3600,
          scope: 'https://www.googleapis.com/auth/drive.file',
        }),
      )
      return
    }

    if (u.pathname === '/drive/v3/about') {
      const sondraBytes = calcSondraBytes()
      const trashBytes = [...driveFiles.values()]
        .filter((f) => f.trashed && f.mimeType !== 'application/vnd.google-apps.folder')
        .reduce((s, f) => s + f.data.byteLength, 0)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          user: { displayName: 'Test Nutzer', emailAddress: 'nutzer@example.com' },
          storageQuota: {
            limit: String(quotaLimitBytes),
            usage: String(otherUsageBytes + sondraBytes),
            usageInDrive: String(otherUsageBytes + sondraBytes - trashBytes),
            usageInDriveTrash: String(trashBytes),
          },
        }),
      )
      return
    }

    if (u.pathname === '/drive/v3/files' && req.method === 'GET') {
      const q = u.searchParams.get('q') || ''
      const wantTrashed = q.includes('trashed = true')
      // Mehrere Ordner bzw. Namen in einer Frage („… or …“), wie Drive es erlaubt.
      const parentIds = [...q.matchAll(/'([^']+)' in parents/g)].map((m) => m[1])
      const names = [...q.matchAll(/name = '((?:[^'\\]|\\.)+)'/g)].map((m) => m[1].replace(/\\(.)/g, '$1'))
      driveQueries.push(q)
      const wantFolder = q.includes("mimeType = 'application/vnd.google-apps.folder'")
      const wantNotFolder = q.includes("mimeType != 'application/vnd.google-apps.folder'")

      const matched = [...driveFiles.values()].filter((f) => {
        if (Boolean(f.trashed) !== wantTrashed) return false
        if (parentIds.length > 0 && !f.parents.some((p) => parentIds.includes(p))) return false
        if (names.length > 0 && !names.includes(f.name)) return false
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
            md5Checksum: md5Of(f.data),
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
      const id = `df-${nextId++}`
      const record = {
        id,
        name: body.name,
        mimeType: body.mimeType || 'application/octet-stream',
        parents: body.parents || ['root'],
        appProperties: body.appProperties || {},
        trashed: false,
        modifiedTime: new Date().toISOString(),
        data: Buffer.alloc(0),
      }
      driveFiles.set(id, record)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ id, name: record.name, mimeType: record.mimeType, parents: record.parents }))
      return
    }

    const fileIdMatch = u.pathname.match(/^\/drive\/v3\/files\/([^/]+)$/)
    if (fileIdMatch) {
      const fid = decodeURIComponent(fileIdMatch[1])
      const f = driveFiles.get(fid)
      if (!f) {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'Not found' } }))
        return
      }
      if (req.method === 'GET') {
        if (u.searchParams.get('alt') === 'media') {
          driveReads.push(f.name)
          res.writeHead(200, { 'content-type': f.mimeType, 'content-length': String(f.data.byteLength) })
          res.end(f.data)
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            id: f.id,
            name: f.name,
            size: String(f.data.byteLength),
            md5Checksum: md5Of(f.data),
            trashed: f.trashed,
            mimeType: f.mimeType,
            parents: f.parents,
            modifiedTime: f.modifiedTime,
            appProperties: f.appProperties,
          }),
        )
        return
      }
      if (req.method === 'DELETE') {
        driveFiles.delete(fid)
        res.writeHead(204)
        res.end()
        return
      }
      if (req.method === 'PATCH') {
        const chunks = []
        for await (const c of req) chunks.push(c)
        const patch = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}
        const addParents = u.searchParams.get('addParents')
        const removeParents = u.searchParams.get('removeParents')
        if (removeParents) {
          const rm = new Set(removeParents.split(','))
          f.parents = f.parents.filter((p) => !rm.has(p))
        }
        if (addParents && !f.parents.includes(addParents)) f.parents.push(addParents)
        if (patch.appProperties) f.appProperties = { ...f.appProperties, ...patch.appProperties }
        if (typeof patch.trashed === 'boolean') f.trashed = patch.trashed
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            id: f.id,
            name: f.name,
            size: String(f.data.byteLength),
            md5Checksum: md5Of(f.data),
            mimeType: f.mimeType,
            parents: f.parents,
            modifiedTime: f.modifiedTime,
            appProperties: f.appProperties,
          }),
        )
        return
      }
    }

    if (u.pathname.startsWith('/upload/drive/v3/files')) {
      const uploadType = u.searchParams.get('uploadType')
      const existingMatch = u.pathname.match(/^\/upload\/drive\/v3\/files\/([^/]+)$/)
      const existingId = existingMatch ? decodeURIComponent(existingMatch[1]) : null

      if (uploadType === 'resumable') {
        const chunks = []
        for await (const c of req) chunks.push(c)
        const meta = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}
        const sid = `sess-${nextId++}`
        const total = Number(req.headers['x-upload-content-length']) || 0
        uploadSessions.set(sid, {
          existingId,
          meta,
          mime: req.headers['x-upload-content-type'] || 'video/mp4',
          total,
          buf: Buffer.alloc(total),
          received: 0,
        })
        res.writeHead(200, {
          Location: `http://${req.headers.host}/upload/session/${sid}`,
        })
        res.end()
        return
      }

      const chunks = []
      for await (const c of req) chunks.push(c)
      const raw = Buffer.concat(chunks)

      if (existingId && uploadType === 'media') {
        const f = driveFiles.get(existingId)
        f.data = raw
        f.modifiedTime = new Date().toISOString()
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            id: f.id,
            name: f.name,
            size: String(f.data.byteLength),
            md5Checksum: md5Of(f.data),
            mimeType: f.mimeType,
            parents: f.parents,
            modifiedTime: f.modifiedTime,
            appProperties: f.appProperties,
          }),
        )
        return
      }

      const contentType = String(req.headers['content-type'] || '')
      const bMatch = contentType.match(/boundary=(.+)$/)
      const boundary = bMatch ? bMatch[1].trim() : ''
      const sep = Buffer.from(`--${boundary}`)
      const firstIdx = raw.indexOf('\r\n\r\n')
      const metaPartEnd = raw.indexOf(sep, firstIdx)
      const metaJsonStr = raw.subarray(firstIdx + 4, metaPartEnd - 2).toString('utf8')
      const meta = JSON.parse(metaJsonStr)
      const secondHeaderEnd = raw.indexOf('\r\n\r\n', metaPartEnd)
      const endBoundary = raw.lastIndexOf(Buffer.from(`\r\n--${boundary}--`))
      const payload = raw.subarray(secondHeaderEnd + 4, endBoundary)

      const id = `df-${nextId++}`
      const record = {
        id,
        name: meta.name,
        mimeType: meta.mimeType || 'application/octet-stream',
        parents: meta.parents || ['root'],
        appProperties: meta.appProperties || {},
        trashed: false,
        modifiedTime: new Date().toISOString(),
        data: Buffer.from(payload),
      }
      driveFiles.set(id, record)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          id: record.id,
          name: record.name,
          size: String(record.data.byteLength),
          md5Checksum: md5Of(record.data),
          mimeType: record.mimeType,
          parents: record.parents,
          modifiedTime: record.modifiedTime,
          appProperties: record.appProperties,
        }),
      )
      return
    }

    const sessMatch = u.pathname.match(/^\/upload\/session\/([^/]+)$/)
    if (sessMatch && req.method === 'PUT') {
      const sess = uploadSessions.get(sessMatch[1])
      const chunks = []
      for await (const c of req) chunks.push(c)
      const body = Buffer.concat(chunks)
      const cr = String(req.headers['content-range'] || '')
      const m = cr.match(/bytes (\d+)-(\d+)\/(\d+)/)
      if (m) {
        const start = Number(m[1])
        body.copy(sess.buf, start)
        sess.received = Math.max(sess.received, start + body.length)
      }
      if (sess.received < sess.total) {
        res.writeHead(308, { Range: `bytes=0-${sess.received - 1}` })
        res.end()
        return
      }
      uploadSessions.delete(sessMatch[1])
      const id = sess.existingId || `df-${nextId++}`
      const prev = sess.existingId ? driveFiles.get(sess.existingId) : null
      const record = {
        id,
        name: prev?.name || sess.meta.name,
        mimeType: sess.mime,
        parents: prev?.parents || sess.meta.parents || ['root'],
        appProperties: { ...(prev?.appProperties || {}), ...(sess.meta.appProperties || {}) },
        trashed: false,
        modifiedTime: new Date().toISOString(),
        data: sess.buf,
      }
      driveFiles.set(id, record)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          id: record.id,
          name: record.name,
          size: String(record.data.byteLength),
          md5Checksum: md5Of(record.data),
          mimeType: record.mimeType,
          parents: record.parents,
          modifiedTime: record.modifiedTime,
          appProperties: record.appProperties,
        }),
      )
      return
    }

    const origin = `http://${req.headers.host}`

    if (u.pathname === '/anime/stream/frieren') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(`
        <div class="series-title"><h1><span>Frieren</span></h1></div>
        <a href="/anime/stream/frieren/staffel-1">Staffel 1</a>
        ${season2Released ? '<a href="/anime/stream/frieren/staffel-2">Staffel 2</a>' : ''}
        <a href="/anime/stream/frieren/staffel-1/episode-1">E1</a>
        <a href="/anime/stream/frieren/staffel-1/episode-2">E2</a>
        <a href="/anime/stream/frieren/staffel-1/episode-3">E3</a>
      `)
      return
    }

    if (u.pathname === '/anime/stream/frieren/staffel-2') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(`
        <div class="series-title"><h1><span>Frieren</span></h1></div>
        <a href="/anime/stream/frieren/staffel-2/episode-1">S2E1</a>
      `)
      return
    }

    const epMatch = u.pathname.match(/^\/anime\/stream\/frieren\/staffel-(\d+)\/episode-(\d+)$/)
    if (epMatch) {
      const sNum = Number(epMatch[1])
      const eNum = Number(epMatch[2])
      const langs = sNum === 1 && eNum === 3 ? s1e3Languages : [3, 1]
      const lis = langs
        .flatMap((lk) => [
          `<li class="episodeLink" data-lang-key="${lk}" data-link-target="/redirect/voe-${sNum}-${eNum}"><h4>VOE</h4></li>`,
          `<li class="episodeLink" data-lang-key="${lk}" data-link-target="/redirect/fm-${sNum}-${eNum}"><h4>Filemoon</h4></li>`,
        ])
        .join('\n')
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(`
        <div class="series-title"><h1><span>Frieren</span></h1></div>
        <span class="episodeGermanTitle">Folge ${eNum}</span>
        <ul>${lis}</ul>
      `)
      return
    }

    // Der Aufbau seit dem Umbau 2026: Adressen ohne /stream/, Knöpfe mit data-play-url, Filme als Staffel 0.
    if (/^\/(?:anime|serie)\/stream\/solo-leveling/.test(u.pathname)) {
      res.writeHead(301, { Location: `${origin}${u.pathname.replace('/stream/', '/')}` })
      res.end()
      return
    }
    const solo = u.pathname.match(/^\/anime\/solo-leveling(?:\/staffel-(\d+)(?:\/episode-(\d+))?)?$/)
    if (solo) {
      const season = solo[1] === undefined ? 1 : Number(solo[1])
      const head = '<h1 class="series-hero__title fw-bold">Solo Leveling</h1>'
      const nav = [0, 1].map((n) => `<a href="/anime/solo-leveling/staffel-${n}">Staffel ${n}</a>`).join('')
      if (solo[2] === undefined) {
        const rows = (season === 0 ? [1] : [1, 2])
          .map(
            (n) => `<tr class="episode-row " onclick="window.location='/anime/solo-leveling/staffel-${season}/episode-${n}'">
              <th scope="row" class="episode-number-cell">${n}</th>
              <td><strong class="d-block episode-title-ger"></strong><span class="episode-title-eng">Folge &#039;${n}&#039;</span></td></tr>`,
          )
          .join('')
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end(`${head}${nav}<table><tbody>${rows}</tbody></table>`)
        return
      }
      const button = (id, target, hoster, track, lang) =>
        `<button type="button" class="link-box" data-link-id="${id}" data-play-url="/r?t=${target}" data-provider-name="${hoster}" data-track-key="${track}" data-language-id="${lang}"></button>`
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'set-cookie': ['aniworld_session=probe; Path=/'] })
      res.end(`<h1 class="episode-title"><span class="episode-title__context">Solo Leveling · Staffel ${season} · Episode ${solo[2]}</span>
        <span class="episode-title__main">Ich bin es gewohnt</span></h1>
        <h2 class="series-info-card__title"><a href="/anime/solo-leveling">Solo Leveling</a></h2>
        ${button(1, 'sperre', 'VOE', 'ja+de', 3)}${button(2, 'fm', 'Filemoon', 'ja+de', 3)}${button(3, 'cookie', 'Filemoon', 'de', 1)}`)
      return
    }
    if (u.pathname === '/r') {
      const token = u.searchParams.get('t')
      if (token === 'sperre') {
        res.writeHead(200, { 'content-type': 'text/html' })
        res.end(`<form id="player-prepare-form"><div class="cf-turnstile"></div></form><script>window.location='/falsch'</script>`)
        return
      }
      if (token === 'cookie' && !String(req.headers.cookie || '').includes('aniworld_session=probe')) {
        res.writeHead(403)
        res.end()
        return
      }
      res.writeHead(302, { Location: `${origin}/filemoon/embed` })
      res.end()
      return
    }

    if (u.pathname.startsWith('/redirect/voe-')) {
      res.writeHead(302, { Location: `${origin}/voe/embed` })
      res.end()
      return
    }

    if (u.pathname.startsWith('/redirect/fm-')) {
      res.writeHead(302, { Location: `${origin}/filemoon/embed` })
      res.end()
      return
    }

    if (u.pathname === '/voe/embed') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(`<script>var sources = { 'mp4': '${origin}/media/voe-broken.mp4' };</script>`)
      return
    }

    if (u.pathname === '/filemoon/embed') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(`<script>file: "${origin}/media/filemoon-ok.mp4"</script>`)
      return
    }

    if (u.pathname === '/media/voe-broken.mp4') {
      if (voeShouldFail) {
        res.writeHead(503)
        res.end('VOE Server Overload')
        return
      }
      res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': String(mp4Payload.byteLength) })
      res.end(mp4Payload)
      return
    }

    if (u.pathname === '/media/filemoon-ok.mp4') {
      res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': String(mp4Payload.byteLength) })
      res.end(mp4Payload)
      return
    }

    res.writeHead(404)
    res.end('Not found')
  })

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        driveFiles,
        driveQueries,
        driveReads,
        setVoeFail: (val) => {
          voeShouldFail = val
        },
        setS1E3Langs: (langs) => {
          s1e3Languages = langs
        },
        releaseSeason2: () => {
          season2Released = true
        },
        setQuotaLimit: (bytes) => {
          quotaLimitBytes = bytes
        },
        close: () => new Promise((r) => server.close(() => r())),
      })
    })
  })
}

async function waitUntil(predicate, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((r) => setTimeout(r, 80))
  }
  throw new Error('Zeitüberschreitung beim Warten auf Bedingung.')
}

async function main() {
  console.log('1. Prüfe Tray-PNG-Generator, Store-Kacheln und SQLite-Merkliste …')
  const png = buildTrayIconPng(32, true)
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
  const tileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sondra-ad-tiles-'))
  makeStoreTiles(tileDir)
  assert.equal(fs.existsSync(path.join(tileDir, 'StoreLogo.png')), true)
  assert.equal(fs.existsSync(path.join(tileDir, 'Wide310x150Logo.png')), true)
  assert.equal(fs.existsSync(path.join(tileDir, 'Square44x44Logo.targetsize-256_altform-unplated.png')), true)
  fs.rmSync(tileDir, { recursive: true, force: true })

  const itemA = normalizeMerkItem({
    id: 'merk-1',
    title: 'Frieren',
    url: 'https://aniworld.to/anime/stream/frieren',
    season: 1,
    episode: 2,
    seasons: [{ number: 1, episodes: 3, watched: [1] }],
    updatedAt: 1000,
  })
  const sqliteBytes = sharedSqliteBytes([itemA], { 'old-id': 500 })
  const roundtrip = readSharedMerkliste(sqliteBytes)
  assert.ok(roundtrip)
  assert.equal(roundtrip.items.length, 1)
  assert.equal(roundtrip.items[0].title, 'Frieren')
  assert.deepEqual(roundtrip.items[0].seasons?.[0].watched, [1])
  assert.equal(roundtrip.removed['old-id'], 500)

  const newerRemote = {
    items: [normalizeMerkItem({ ...itemA, episode: 3, updatedAt: 2000 })],
    removed: {},
  }
  const merged = mergeShared([itemA], {}, newerRemote)
  assert.equal(merged.items[0].episode, 3)

  // Sondras Datei: Sendetag, Archiv-Markierung, „Lesen“ und künftige Felder überleben Lesen und Schreiben.
  const lesenRows = [['one-piece', 'One Piece', '{"neu":1}'], ['blob', null, 4.5]]
  const lesenSql = 'CREATE TABLE lesen_serien (serien_key TEXT NOT NULL, name TEXT, extra_json TEXT)'
  const sondraItem = {
    id: 's-1', title: 'Dandadan', url: 'https://aniworld.to/anime/dandadan', season: 1, episode: 1, updatedAt: 5000,
    airing: { weekday: 3, time: '18:00', remind: 10 }, archive: { state: 'in', at: 4000 }, extra: { zukunft: { a: 1 } },
  }
  const sondraBytes = serializeSondraSqlite({
    items: [sondraItem], removed: {}, appState: { ordner: { value: ['a'], updatedAt: 10 } },
    otherTables: [{ name: 'lesen_serien', createSql: lesenSql, rows: lesenRows }],
  })
  const readBack = readSharedMerkliste(sondraBytes)
  assert.deepEqual(readBack.items[0].airing, sondraItem.airing)
  assert.deepEqual(readBack.items[0].archive, sondraItem.archive)
  assert.deepEqual(readBack.items[0].extra, sondraItem.extra)
  const again = readSharedMerkliste(sharedSqliteBytes(readBack.items, readBack.removed, readBack.appState, readBack.otherTables))
  assert.deepEqual(again.otherTables, [{ name: 'lesen_serien', createSql: lesenSql, rows: lesenRows }])
  assert.deepEqual(again.appState, { ordner: { value: ['a'], updatedAt: 10 } })
  assert.equal(again.key, readBack.key)
  // Eine ältere Sondra-AD-Fassung hat die Angaben verloren: gleicher Stand → sie kommen zurück.
  const { airing: _a, archive: _b, extra: _c, ...stripped } = readBack.items[0]
  assert.deepEqual(mergeShared([stripped], {}, readBack).items[0], readBack.items[0])
  const newerStripped = { ...stripped, updatedAt: 9000 }
  assert.equal(mergeShared([newerStripped], {}, readBack).items[0].airing, undefined)
  assert.deepEqual(mergeShared([newerStripped], {}, readBack, { fillOlder: true }).items[0].airing, sondraItem.airing)
  assert.deepEqual(mergeAppState({ x: { value: 1, updatedAt: 5 } }, { x: { value: 2, updatedAt: 9 }, y: { value: 3, updatedAt: 1 } }), {
    x: { value: 2, updatedAt: 9 }, y: { value: 3, updatedAt: 1 },
  })

  // Sondra 1.3.11: neue Status, Zeitraum mit Pause und Rückkehr, gesperrte Serien – nichts davon geht verloren.
  const pausedItem = {
    id: 's-2', title: 'Overgeared', url: 'https://aniworld.to/anime/overgeared', season: 1, episode: 4, updatedAt: 7000, status: 'hiatus',
    airing: { weekday: 3, time: '18:00', remind: 10, from: '2026-04-02', until: '2026-06-25', returnDate: '2026-10-08', returnNote: 'Cour 2', kanal: 'neu' },
    extra: { locked: true }, cover: LOCAL_PICTURE,
    seasons: [{ number: 0, episodes: 1, watched: [] }, { number: 1, episodes: 12, watched: [1, 2, 3], cover: LOCAL_PICTURE }],
  }
  const futureItem = { ...pausedItem, id: 's-3', title: 'Zukunft', status: 'abgesetzt', extra: undefined, cover: undefined, airing: { from: '2027-01-08' } }
  const newer = readSharedMerkliste(serializeSondraSqlite({ items: [pausedItem, futureItem], removed: {}, appState: {}, otherTables: [] }))
  assert.equal(newer.items[0].status, 'hiatus')
  assert.deepEqual(newer.items[0].airing, pausedItem.airing)
  assert.deepEqual(newer.items[0].seasons.map((s) => s.number), [0, 1], 'Reihenfolge der Staffeln wie in der Datei')
  assert.ok(isLocked(newer.items[0]))
  assert.equal(maskLocked('Overgeared S01E04 ist da', newer.items), 'Gesperrte Serie S01E04 ist da')
  assert.equal(
    maskLocked('Serien/Re-Zero/Re-Zero - S01E04.mp4', [{ ...newer.items[0], title: 'Re:Zero' }]),
    'Serien/Gesperrte Serie/Gesperrte Serie - S01E04.mp4',
  )
  // Ein Status, den erst eine spätere Fassung kennt: hier wie „Am Schauen“, in der Datei bleibt er stehen.
  assert.equal(newer.items[1].status, 'watching')
  assert.deepEqual(newer.items[1].airing, { from: '2027-01-08' })
  const written = deserializeSondraSqlite(sharedSqliteBytes(newer.items, {}))
  assert.deepEqual(written.items.map((i) => i.status), ['hiatus', 'abgesetzt'])
  assert.equal(written.items[0].cover, LOCAL_PICTURE, 'Marke für ein eigenes Bild auf einem anderen Gerät bleibt')
  assert.equal(written.items[0].seasons[1].cover, LOCAL_PICTURE)
  assert.equal(written.items[0].extra.locked, true)

  // Sondra AD 1.1.0 hat das alles verworfen. Liegen die Stände praktisch im selben Moment, kommt es zurück …
  const oldAd = { ...newer.items[0], status: 'watching', airing: { weekday: 3, time: '18:00', remind: 10 }, cover: undefined, seasons: [{ number: 0, episodes: 1, watched: [] }, { number: 1, episodes: 12, watched: [1, 2, 3] }] }
  for (const own of [oldAd, { ...oldAd, updatedAt: 7001 }]) {
    const back = mergeShared([own], {}, { items: [newer.items[0]], removed: {} }).items[0]
    assert.deepEqual([back.status, back.airing, back.cover, back.seasons[1].cover], ['hiatus', pausedItem.airing, LOCAL_PICTURE, LOCAL_PICTURE])
  }
  // … auch wenn ein zweiter Rechner mit der alten Fassung sie gerade in Drive überschrieben hat.
  const fromOldAd = mergeShared([newer.items[0]], {}, { items: [{ ...oldAd, updatedAt: 7001, onlineAvailable: { maxSeason: 2, maxEpisode: 1, checkedAt: 7001 } }], removed: {} }).items[0]
  assert.deepEqual([fromOldAd.updatedAt, fromOldAd.status, fromOldAd.airing.until, fromOldAd.onlineAvailable.maxSeason], [7001, 'hiatus', '2026-06-25', 2])
  // Von Hand geändert (Minuten später): Dann gilt, was dort steht.
  const byHand = mergeShared([newer.items[0]], {}, { items: [{ ...oldAd, airing: undefined, updatedAt: 7000 + 60_000 }], removed: {} }).items[0]
  assert.deepEqual([byHand.status, byHand.airing], ['watching', undefined])
  // Ein eigenes Bild, das hier liegt, kommt an seinen Platz zurück.
  const mine = { ...newer.items[0], cover: 'data:image/png;base64,AAAA' }
  assert.equal(mergeShared([mine], {}, { items: [{ ...newer.items[0], updatedAt: 8_000_000 }], removed: {} }).items[0].cover, mine.cover)

  // Zwei einige Geräte schreiben nicht: Reihenfolge und Bild-Marken zählen nicht zum Stand. Die Reihenfolge gehört der Datei.
  const reversed = [...newer.items].reverse().map((item) => Object.fromEntries(Object.entries(item).reverse()))
  assert.equal(sharedKey(reversed, {}), sharedKey(newer.items, {}))
  assert.equal(sharedKey([{ ...newer.items[0], cover: undefined }], {}), sharedKey([newer.items[0]], {}))
  assert.notEqual(sharedKey([{ ...newer.items[0], status: 'ongoing' }], {}), sharedKey([newer.items[0]], {}))
  assert.deepEqual(mergeShared([itemA, ...reversed], {}, { items: newer.items, removed: {} }).items.map((i) => i.id), ['merk-1', 's-2', 's-3'])

  // Veraltete Adressen: alte Domain, `/stream/`, Filme – die Folge bleibt, was stimmt, bleibt auch.
  assert.ok(urlsMatchSeries('https://s.to/serie/stream/breaking-bad/staffel-2/episode-1', 'https://serienstream.to/serie/breaking-bad'))
  assert.ok(urlsMatchSeries('http://186.2.175.5/serie/stream/dark', 'https://serienstream.to/serie/dark'))
  assert.ok(!urlsMatchSeries('https://aniworld.to/anime/frieren', 'https://aniworld.to/anime/frieren-2'))
  const live = 'https://serienstream.to/serie/breaking-bad'
  assert.equal(upgradeStoredSeriesUrl('https://s.to/serie/stream/breaking-bad/staffel-2/episode-1', live), `${live}/staffel-2/episode-1`)
  assert.equal(upgradeStoredSeriesUrl('https://s.to/serie/stream/breaking-bad/filme/film-2', live), `${live}/staffel-0/episode-2`)
  assert.equal(upgradeStoredSeriesUrl(`${live}/staffel-1`, live), `${live}/staffel-1`)
  assert.equal(upgradeStoredSeriesUrl(live, 'https://serienstream.to/serie/stream/breaking-bad'), live)
  assert.equal(upgradeStoredSeriesUrl('https://beispiel.invalid/serie/x', live), 'https://beispiel.invalid/serie/x')

  // Adressen der umgebauten Seiten (ohne /stream/) und die alten.
  assert.equal(buildAniworldEpisodeUrl('https://aniworld.to/anime/dandadan/staffel-1/episode-3', 2, 4), 'https://aniworld.to/anime/dandadan/staffel-2/episode-4')
  assert.equal(buildAniworldEpisodeUrl('https://s.to/serie/dark', 0, 2), 'https://s.to/serie/dark/staffel-0/episode-2')
  assert.equal(buildAniworldEpisodeUrl('https://aniworld.to/anime/stream/frieren', 0, 2), 'https://aniworld.to/anime/stream/frieren/filme/film-2')
  assert.equal(buildAniworldEpisodeUrl('https://beispiel.invalid/anime/frieren', 1, 1), null)
  assert.equal(deriveLinkTitle('https://aniworld.to/anime/kaguya-sama-love-is-war/staffel-1'), 'Kaguya Sama Love Is War')
  assert.deepEqual(parseLinkEpisodeInfo('https://s.to/serie/dark/staffel-0/episode-2'), { season: 0, episode: 2 })
  // Links ohne Serie heißen wie ihre Datei; eine Seite verrät ihren Titel erst beim Laden.
  assert.deepEqual(nameOfLink('https://beispiel.invalid/a/Urlaub_am-See%20(2).mp4?x=1'), { title: 'Urlaub am See (2)', unnamed: false })
  assert.deepEqual(nameOfLink('https://beispiel.invalid/100%.mp3'), { title: '100%', unnamed: false })
  assert.deepEqual(nameOfLink('https://www.youtube.com/watch?v=abc'), { title: 'Video von youtube.com', unnamed: true })
  assert.deepEqual(nameOfLink('https://soundcloud.com/a/b', 'audio'), { title: 'Audio von soundcloud.com', unnamed: true })

  // Schnellsuche: alle Wörter müssen passen, Umlaute sind egal, der Titel wiegt schwerer als die Stichwörter.
  const quick: QuickEntry[] = [
    { id: 'pruefen', category: 'aktion', title: 'Jetzt prüfen', subtitle: 'Merkliste durchsehen', quick: true },
    { id: 'frieren', category: 'serie', title: 'Frieren', subtitle: 'Am Schauen' },
    { id: 'zeit', category: 'einstellung', title: 'Zeitplan', subtitle: 'Nachtmodus', words: 'herunterfahren pruefen' },
  ]
  assert.equal(foldText('Größe Übersicht'), 'grosse ubersicht')
  assert.deepEqual(quickSearch('', quick).flatMap((g) => g.items.map((i) => i.id)), ['pruefen'])
  assert.deepEqual(quickSearch('PRÜF', quick)[0].items.map((i) => i.id), ['pruefen'])
  assert.deepEqual(quickSearch('nacht herunter', quick).map((g) => g.category), ['einstellung'])
  assert.deepEqual(quickSearch('frieren nacht', quick), [])
  assert.equal(pastedUrl(' https://aniworld.to/anime/frieren '), 'https://aniworld.to/anime/frieren')
  assert.equal(pastedUrl('frieren https://x.de'), null)

  console.log('2. Prüfe verschlüsseltes Sondra-Kopplungspaket …')
  const bundle = encryptPairingBundle({ auth: { refreshToken: 'rt-123' }, config: { language: 'ger_sub' } }, 'geheim-123456')
  assert.ok(bundle.startsWith('SONDRA-AD-PAIR-2.'))
  const opened = decryptPairingBundle(bundle, 'geheim-123456')
  assert.equal(opened.auth.refreshToken, 'rt-123')
  assert.throws(() => decryptPairingBundle(bundle, 'falsch'))

  console.log('3. Starte Mock-Ökosystem (Google Drive v3 + AniWorld + VOE/FileMoon) …')
  const mock = await startMockEcosystem()
  process.env.SONDRA_DRIVE_API_BASE = `${mock.baseUrl}/drive/v3`
  process.env.SONDRA_DRIVE_UPLOAD_BASE = `${mock.baseUrl}/upload/drive/v3`

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sondra-ad-verify-'))
  const fakeSondraDir = path.join(workDir, 'FakeSondra')
  fs.mkdirSync(fakeSondraDir, { recursive: true })
  fs.writeFileSync(
    path.join(fakeSondraDir, 'herunterladen.json'),
    JSON.stringify({ cookies: 'firefox', bindAddress: 'default' }),
  )
  fs.writeFileSync(path.join(fakeSondraDir, 'google-drive-schluessel.bin'), Buffer.from('plain:mock-sondra-refresh'))

  const triggeredPowerActions = []
  const dataDir = path.join(workDir, 'ad-data')
  const engine = await createEngineServer({
    rootDir: path.resolve('dist'),
    dataDir,
    port: 0,
    runtimeMode: 'server',
    onPowerAction: async (action) => {
      triggeredPowerActions.push(action)
    },
  })
  // Nichts davon gehört in den Downloads-Ordner dessen, der die Prüfung startet.
  engine.store.saveConfig({ localDir: path.join(workDir, 'geladen') })

  try {
    console.log('4. Prüfe lokale Sondra-Übernahme & Geräte-Registrierung …')
    const impRes = await fetch(`${engine.url}api/ad/sondra/import`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ customDir: fakeSondraDir }),
    }).then((r) => r.json())
    assert.equal(impRes.ok, true)
    assert.equal(impRes.config.browserCookies, 'firefox')

    await assert.rejects(() => engine.driveAuth.startAuthFlow({ openBrowser: false }))
    engine.store.saveConfig({
      googleClientId: 'test-desktop-client.apps.googleusercontent.com',
      googleClientSecret: 'test-desktop-secret',
    })
    const authStart = await engine.driveAuth.startAuthFlow({ openBrowser: false })
    const parsedAuth = new URL(authStart.authUrl)
    assert.equal(parsedAuth.searchParams.get('response_type'), 'code')
    assert.equal(parsedAuth.searchParams.get('code_challenge_method'), 'S256')
    assert.equal(parsedAuth.searchParams.get('access_type'), 'offline')
    assert.ok(authStart.redirectUri.startsWith('http://127.0.0.1:'))
    await engine.driveAuth.disconnect()

    await engine.driveAuth.setDirectRefreshToken({
      refreshToken: 'mock-refresh',
      accessToken: 'mock-access',
      expiresIn: 3600,
    })

    const hb = await engine.driveService.heartbeatDeviceRecord()
    assert.ok(hb?.self)
    const verifiedRecord = await checkRecord(hb.self)
    assert.ok(verifiedRecord)
    assert.equal(verifiedRecord.id, hb.self.id)

    console.log('5. Prüfe Auto-Download, Hoster-Fallback (VOE 503 -> FileMoon), Resumable Upload & Sprach-Warteliste …')
    await fetch(`${engine.url}api/ad/config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        language: 'ger_sub',
        waitForPreferredLanguage: true,
        storageTarget: 'drive_only',
      }),
    })

    await fetch(`${engine.url}api/ad/merkliste/upsert`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: 'frieren-id',
        title: 'Frieren',
        url: `${mock.baseUrl}/anime/stream/frieren`,
        status: 'watching',
        season: 1,
        episode: 2,
        seasons: [{ number: 1, episodes: 3, watched: [1] }],
        checkImmediately: false,
      }),
    })

    const check1 = await engine.scheduler.runCheckCycle({ reason: 'manual' })
    assert.equal(check1.totalQueued, 2)

    await waitUntil(() => {
      const q = engine.store.getQueue()
      const e2 = q.find((j) => j.episode === 2)
      const e3 = q.find((j) => j.episode === 3)
      return e2?.status === 'completed' && e3?.status === 'waiting_language'
    })

    const qAfter1 = engine.store.getQueue()
    const jobE2 = qAfter1.find((j) => j.episode === 2)
    assert.equal(jobE2.activeHoster, 'Filemoon')
    assert.ok(jobE2.triedHosters.some((h) => h.includes('VOE')))
    assert.equal(jobE2.drivePath, 'Serien/Frieren/Staffel 1/Frieren - S01E02.mp4')

    const stagingEntries = fs.readdirSync(engine.store.getConfig().tempDir)
    assert.equal(stagingEntries.length, 0)

    mock.setS1E3Langs([3, 2])
    engine.worker.retryJob(qAfter1.find((j) => j.episode === 3).id)
    await waitUntil(() => engine.store.getQueue().find((j) => j.episode === 3)?.status === 'completed')

    console.log('6. Prüfe Erkennung neuer Staffeln bei abgeschlossenen Serien („Fertig“ -> Staffel 2) …')
    const curMerk = engine.store.getMerkItems()
    engine.store.saveMerkliste(
      curMerk.map((m) => ({
        ...m,
        status: 'done',
        seasons: [{ number: 1, episodes: 3, watched: [1, 2, 3] }],
      })),
    )
    mock.releaseSeason2()
    const checkS2 = await engine.scheduler.runCheckCycle({ reason: 'manual' })
    assert.equal(checkS2.totalQueued, 1)
    await waitUntil(() =>
      engine.store.getQueue().some((j) => j.season === 2 && j.episode === 1 && j.status === 'completed'),
    )

    console.log('7. Prüfe Speicherlimit-Bereinigung (Gesehene löschen, Ungesehene schützen) …')
    engine.store.saveConfig({
      cleanupEnabled: true,
      maxSondraDriveGb: 0.01,
      minFreeDriveGb: 0,
      keepRecentWatchedCount: 0,
      protectUnwatched: true,
    })

    const previewCleanup = await engine.scheduler.runStorageCleanup({ dryRun: true })
    assert.ok(previewCleanup.candidates.length >= 1)
    assert.ok(previewCleanup.candidates.every((c) => c.name.includes('S01E02') || c.name.includes('S01E03')))
    assert.ok(!previewCleanup.candidates.some((c) => c.name.includes('S02E01')))

    const execCleanup = await engine.scheduler.runStorageCleanup({ dryRun: false })
    assert.ok(execCleanup.deletedCount >= 1)
    assert.equal(engine.store.hasEpisode('frieren-id', 2, 1), true)

    console.log('8. Prüfe Inaktivitäts-Archivierung & Wiederherstellung …')
    const sixtyDaysAgo = Date.now() - 60 * 86_400_000
    for (const f of mock.driveFiles.values()) {
      if (f.name.includes('S02E01')) {
        f.modifiedTime = new Date(sixtyDaysAgo).toISOString()
      }
    }
    engine.store.saveMerkliste(
      engine.store.getMerkItems().map((m) => ({
        ...m,
        lastOpenedAt: sixtyDaysAgo,
        updatedAt: sixtyDaysAgo,
        history: [],
      })),
    )
    engine.store.saveConfig({
      inactivityEnabled: true,
      inactivityDays: 45,
      inactivityActions: ['drive_archive', 'pause_series'],
    })

    const archRes = await engine.scheduler.runInactivityCheck({ dryRun: false })
    assert.equal(archRes.processed, 1)
    assert.equal(archRes.pausedSeries, 1)

    const archIdx = engine.store.getEpisodeIndex().archived['frieren-id::S2E1']
    assert.ok(archIdx)
    assert.ok(archIdx.drivePath.startsWith('Archiv/Frieren/Staffel 2/'))

    await engine.scheduler.restoreFromArchive({
      driveFileId: archIdx.driveFileId,
      seriesId: 'frieren-id',
      season: 2,
      episode: 1,
      seriesTitle: 'Frieren',
    })
    const dlIdx = engine.store.getEpisodeIndex().downloaded['frieren-id::S2E1']
    assert.ok(dlIdx)
    assert.ok(dlIdx.drivePath.startsWith('Serien/Frieren/Staffel 2/'))

    // Auf die Festplatte ausgelagert: Eine eigene Datei gleichen Namens bleibt dort, wie sie ist.
    const shelf = path.join(workDir, 'Archiv', 'Frieren', 'Staffel 2')
    fs.mkdirSync(shelf, { recursive: true })
    fs.writeFileSync(path.join(shelf, dlIdx.fileName), 'eigene Fassung')
    mock.driveFiles.get(dlIdx.driveFileId).modifiedTime = new Date(sixtyDaysAgo).toISOString()
    engine.store.saveConfig({ localArchiveDir: path.join(workDir, 'Archiv'), inactivityActions: ['offload_local'] })
    assert.equal((await engine.scheduler.runInactivityCheck({ dryRun: false })).processed, 1)
    const shelved = engine.store.getEpisodeIndex().archived['frieren-id::S2E1']
    assert.deepEqual(fs.readdirSync(shelf).sort(), [dlIdx.fileName.replace('.mp4', ' (2).mp4'), dlIdx.fileName])
    assert.equal(fs.readFileSync(path.join(shelf, dlIdx.fileName), 'utf8'), 'eigene Fassung')
    assert.equal(fs.statSync(shelved.localArchivePath).size, dlIdx.sizeBytes)
    await engine.scheduler.restoreFromArchive({ seriesId: 'frieren-id', season: 2, episode: 1 })
    assert.equal(engine.store.getEpisodeIndex().downloaded['frieren-id::S2E1'].drivePath, dlIdx.drivePath)
    assert.deepEqual(fs.readdirSync(shelf), [dlIdx.fileName])

    console.log('9. Prüfe Staffel-spezifische Regeln & Alle-abbrechen …')
    engine.worker.clearCompletedJobs()
    engine.store.unmarkEpisode('frieren-id', 1, 2)
    engine.store.unmarkEpisode('frieren-id', 1, 3)
    engine.store.saveConfig({
      enabled: false,
      seriesOverrides: {
        'frieren-id': {
          enabled: true,
          seasonRules: {
            '1': { enabled: true, fromEpisode: 2, toEpisode: 3, maxEpisodes: 1 },
            '2': { enabled: false },
          },
        },
      },
    })
    engine.store.saveMerkliste(
      engine.store.getMerkItems().map((m) => ({
        ...m,
        status: 'watching',
        season: 1,
        episode: 1,
        updatedAt: Date.now() + 10_000,
        seasons: [
          { number: 1, episodes: 3, watched: [] },
          { number: 2, episodes: 1, watched: [] },
        ],
      })),
    )
    const beforeQueueLen = engine.store.getQueue().length
    const seasonCheck = await engine.scheduler.runCheckCycle({ reason: 'manual', seriesId: 'frieren-id' })
    assert.equal(seasonCheck.totalQueued, 1)
    const addedJob = engine.store.getQueue()[beforeQueueLen]
    assert.equal(addedJob.season, 1)
    assert.equal(addedJob.episode, 2)

    const cancelledCount = engine.worker.cancelAllJobs()
    assert.equal(cancelledCount, 1)
    assert.equal(engine.store.getQueue()[beforeQueueLen].status, 'cancelled')

    console.log('10. Prüfe geplantes Herunterfahren (Wartezeit, Countdown, Abbruch & Auslösung) …')
    const baseTime = new Date(2026, 4, 10, 22, 0, 0, 0).getTime()
    const next03 = computeNextShutdownAt('03:00', baseTime)
    assert.ok(next03 && next03 > baseTime)
    assert.equal(new Date(next03).getHours(), 3)
    assert.equal(new Date(next03).getMinutes(), 0)

    engine.store.saveConfig({
      scheduledShutdownEnabled: true,
      scheduledShutdownTime: '03:00',
      scheduledShutdownAction: 'shutdown',
      scheduledShutdownWaitForDownloads: true,
      scheduledShutdownRepeatDaily: false,
    })
    const schedState1 = engine.scheduler.recomputeShutdownSchedule()
    assert.equal(schedState1.enabled, true)
    assert.ok(schedState1.scheduledAt && schedState1.scheduledAt > Date.now())

    const dummyId = 'shutdown-test-job'
    engine.store.setQueue([
      ...engine.store.getQueue(),
      {
        id: dummyId,
        seriesId: 'frieren-id',
        seriesTitle: 'Frieren',
        seriesUrl: `${mock.baseUrl}/anime/stream/frieren`,
        season: 1,
        episode: 99,
        langKey: 3,
        langLabel: 'Ger-Sub',
        episodeUrl: `${mock.baseUrl}/anime/stream/frieren/staffel-1/episode-1`,
        status: 'downloading',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
    ])

    const waitState = await engine.scheduler.checkScheduledShutdown(schedState1.scheduledAt + 1000, 60_000)
    assert.equal(waitState.waitingForDownloads, true)
    assert.equal(waitState.countdownEndsAt, null)
    assert.equal(triggeredPowerActions.length, 0)

    engine.store.patchQueueItem(dummyId, { status: 'cancelled' }, true)
    const countdownState = await engine.scheduler.checkScheduledShutdown(schedState1.scheduledAt + 2000, 60_000)
    assert.equal(countdownState.waitingForDownloads, false)
    assert.ok(countdownState.countdownEndsAt && countdownState.countdownEndsAt > schedState1.scheduledAt)

    const cancelRes = await fetch(`${engine.url}api/ad/power/cancel-shutdown`, { method: 'POST' }).then((r) => r.json())
    assert.equal(cancelRes.ok, true)
    assert.equal(cancelRes.shutdownState.enabled, false)
    assert.equal(cancelRes.shutdownState.countdownEndsAt, null)
    assert.equal(triggeredPowerActions.length, 0)

    engine.store.saveConfig({
      scheduledShutdownEnabled: true,
      scheduledShutdownTime: '03:00',
      scheduledShutdownAction: 'shutdown',
      scheduledShutdownWaitForDownloads: true,
      scheduledShutdownRepeatDaily: false,
    })
    const schedState2 = engine.scheduler.recomputeShutdownSchedule()
    await engine.scheduler.checkScheduledShutdown(schedState2.scheduledAt + 1000, 0)
    assert.deepEqual(triggeredPowerActions, ['shutdown'])
    assert.equal(engine.store.getConfig().scheduledShutdownEnabled, false)

    console.log('11. Prüfe Zeitfenster, Nach-Queue-Shutdown, Kalender mit Erinnerungen, Push-Dienste & WebDAV …')
    const at0200 = new Date(2026, 4, 11, 2, 0, 0, 0).getTime()
    const at1400 = new Date(2026, 4, 11, 14, 0, 0, 0).getTime()
    assert.equal(isInsideTimeWindow('23:00', '07:00', at0200), true)
    assert.equal(isInsideTimeWindow('23:00', '07:00', at1400), false)
    const nightBw = resolveEffectiveBandwidthKbps(
      {
        downloadWindowEnabled: true,
        downloadWindowStart: '23:00',
        downloadWindowEnd: '07:00',
        downloadWindowMode: 'throttle_outside',
        maxBandwidthKbps: 0,
        daytimeMaxBandwidthKbps: 1200,
      },
      at0200,
    )
    assert.equal(nightBw.allowed, true)
    assert.equal(nightBw.maxBandwidthKbps, 0)
    const dayBw = resolveEffectiveBandwidthKbps(
      {
        downloadWindowEnabled: true,
        downloadWindowStart: '23:00',
        downloadWindowEnd: '07:00',
        downloadWindowMode: 'throttle_outside',
        maxBandwidthKbps: 0,
        daytimeMaxBandwidthKbps: 1200,
      },
      at1400,
    )
    assert.equal(dayBw.allowed, true)
    assert.equal(dayBw.maxBandwidthKbps, 1200)
    const pauseBw = resolveEffectiveBandwidthKbps(
      {
        downloadWindowEnabled: true,
        downloadWindowStart: '23:00',
        downloadWindowEnd: '07:00',
        downloadWindowMode: 'pause_outside',
        maxBandwidthKbps: 0,
      },
      at1400,
    )
    assert.equal(pauseBw.allowed, false)

    const afterQRes = await fetch(`${engine.url}api/ad/power/after-queue`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    }).then((r) => r.json())
    assert.equal(afterQRes.ok, true)
    assert.equal(afterQRes.shutdownState.shutdownAfterQueue, true)
    engine.scheduler.triggerShutdownAfterQueueIfReady(Date.now(), 0)
    assert.deepEqual(triggeredPowerActions, ['shutdown', 'shutdown'])
    assert.equal(engine.store.getConfig().shutdownAfterQueue, false)

    engine.store.saveConfig({
      seriesOverrides: {
        ...engine.store.getConfig().seriesOverrides,
        'frieren-id': {
          ...(engine.store.getConfig().seriesOverrides['frieren-id'] || {}),
          airDay: 5,
          maxStorageGb: 10,
        },
      },
    })
    // Kalender wie in Sondra: Tage ab Montag, Termine mit Wiederholung, Sendetage nie geschätzt.
    assert.equal(calAddDays('2026-03-28', 1), '2026-03-29')
    assert.equal(calAddDays('2026-10-24', 7), '2026-10-31')
    assert.equal(calWeekdayOf('2026-11-23'), 0)
    assert.equal(calWeekdayOf('2026-11-29'), 6)
    assert.equal(calOccursOn({ date: '2026-10-19', repeat: 'weekly' }, '2026-10-26'), true)
    assert.equal(calOccursOn({ date: '2026-10-19', repeat: 'weekly' }, '2026-10-27'), false)
    assert.equal(calOccursOn({ date: '2026-10-19', repeat: 'none' }, '2026-10-18'), false)
    assert.equal(normalizeCalEvent({ title: 'X', date: '2026-02-30' }), null)
    assert.equal(normalizeCalEvent({ title: 'X', date: '2026-02-03', remind: 10 })?.remind, undefined)
    const onFriday = calItemsOn('2026-11-27', [], [
      { id: 'a', title: 'Läuft', status: 'watching', airing: { weekday: 4, time: '20:00' } },
      { id: 'b', title: 'Später', status: 'later', airing: { weekday: 4 } },
      { id: 'c', title: 'Ohne Tag', status: 'watching' },
    ])
    assert.deepEqual(onFriday.map((i) => i.title), ['Läuft'])
    // Zeitraum, Pause und Rückkehr wie in Sondra 1.3.11: donnerstags bis 25. Juni, weiter am 8. Oktober.
    const cour = { id: 'o', title: 'Overgeared', status: 'ongoing', airing: { weekday: 3, time: '18:00', remind: 10, from: '2026-04-02', until: '2026-06-25', returnDate: '2026-10-08', returnNote: 'Cour 2' } }
    const on = (ymd: string, entry = cour) => calItemsOn(ymd, [], [entry]).map((i) => i.subLabel ?? 'Folge').join()
    assert.deepEqual(
      ['2026-03-26', '2026-04-02', '2026-05-14', '2026-06-25', '2026-07-02', '2026-10-08', '2026-10-15'].map((d) => on(d)),
      ['', 'Startet', 'Folge', 'Bis hier · danach Pause · Cour 2', '', 'Geht weiter · Cour 2', 'Folge'],
    )
    const pause = { id: 'h', title: 'Hunter x Hunter', status: 'hiatus', airing: { weekday: 6, returnDate: '2027-01-03' } }
    assert.deepEqual(['2026-12-27', '2027-01-03', '2027-01-10'].map((d) => on(d, pause)), ['', 'Geht weiter', 'Folge'])
    assert.equal(on('2026-05-14', { ...cour, status: 'done' }), '')
    // Ein besonderer Tag ohne Folge (Pause beginnt an einem anderen Wochentag) erinnert nicht.
    const midweek = calItemsOn('2026-06-23', [], [{ ...cour, airing: { ...cour.airing, until: '2026-06-23' } }])
    assert.deepEqual([midweek[0].subLabel, midweek[0].remind], ['Pause (Hiatus) · Cour 2', undefined])
    assert.deepEqual(
      [['2026-03-26', cour], ['2026-05-14', cour], ['2026-07-02', cour], ['2026-10-08', cour], ['2026-12-27', pause], ['2027-01-03', pause], ['2026-05-14', { status: 'upcoming' }], ['2026-05-14', { status: 'watching' }]].map(
        ([ymd, entry]) => restsOn(entry, ymd),
      ),
      [true, false, true, false, true, false, true, false],
    )

    const calRes = await fetch(`${engine.url}api/ad/calendar`).then((r) => r.json())
    assert.equal(calRes.ok, true)
    assert.deepEqual(calRes.calendar.events, [])
    const airRes = await fetch(`${engine.url}api/ad/calendar/airing`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ seriesId: 'frieren-id', airing: { weekday: 4, time: '20:00', remind: 10 } }),
    }).then((r) => r.json())
    assert.deepEqual(airRes.calendar.airing['frieren-id'], { weekday: 4, time: '20:00', remind: 10 })
    const badEvent = await fetch(`${engine.url}api/ad/calendar/event`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ event: { title: '', date: '2026-11-27' } }),
    })
    assert.equal(badEvent.status, 400)
    const evRes = await fetch(`${engine.url}api/ad/calendar/event`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ event: { title: 'Filmabend', date: '2026-11-20', time: '19:00', repeat: 'weekly', remind: 30 } }),
    }).then((r) => r.json())
    assert.equal(evRes.ok, true)
    assert.equal(evRes.calendar.events.length, 1)

    const shownReminders = []
    engine.store.events.on('reminder', (line) => shownReminders.push(line))
    const due = engine.scheduler.remindFromCalendar(new Date(2026, 10, 27, 18, 35))
    assert.deepEqual(due.map((d) => d.title), ['Filmabend'])
    assert.equal(due[0].body, 'Um 19:00 Uhr, in 25 Min.')
    assert.equal(shownReminders.length, 1)
    assert.equal(engine.scheduler.remindFromCalendar(new Date(2026, 10, 27, 18, 40)).length, 0)
    const frierenStatus = engine.store.getMerkItems().find((m) => m.id === 'frieren-id')?.status ?? 'watching'
    const dueSeries = engine.scheduler.remindFromCalendar(new Date(2026, 10, 27, 19, 55))
    assert.deepEqual(dueSeries.map((d) => d.title), frierenStatus === 'watching' ? ['Heute: Frieren'] : [])

    const delRes = await fetch(`${engine.url}api/ad/calendar/event/delete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: evRes.event.id }),
    }).then((r) => r.json())
    assert.equal(delRes.calendar.events.length, 0)

    // Alter Wochenplan: fest eingestellter Tag (0 = Sonntag) wird einmalig zum Sendetag (6 = Sonntag).
    const migrateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sondra-kal-'))
    const fakeStore = {
      events: new EventEmitter(),
      vault: openVault(migrateDir).vault,
      getConfig: () => ({ seriesOverrides: { alt: { airDay: 0 }, geschaetzt: {} } }),
      getMerkItems: () => [{ id: 'alt', title: 'Alt', status: 'watching' }],
    }
    assert.deepEqual(createCalendarStore({ store: fakeStore }).snapshot().airing, { alt: { weekday: 6 } })
    fs.rmSync(migrateDir, { recursive: true, force: true })
    assert.ok(getSeriesUsedBytes(engine.store, 'frieren-id') > 0)

    const receivedRequests = []
    const auxServer = http.createServer(async (req, res) => {
      const chunks = []
      for await (const c of req) chunks.push(c)
      receivedRequests.push({ method: req.method, url: req.url, bytes: Buffer.concat(chunks).byteLength })
      if (req.method === 'OPTIONS') {
        res.writeHead(200, { DAV: '1,2' })
        res.end()
        return
      }
      if (req.method === 'MKCOL' || req.method === 'PUT') {
        res.writeHead(201)
        res.end()
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
    })
    await new Promise((r) => auxServer.listen(0, '127.0.0.1', () => r()))
    const auxPort = auxServer.address().port
    const auxBase = `http://127.0.0.1:${auxPort}`
    try {
      process.env.SONDRA_TELEGRAM_API_BASE = auxBase
      process.env.SONDRA_PUSHOVER_API_URL = `${auxBase}/pushover`
      const pushResults = await dispatchPushNotifications(
        {
          telegramBotToken: 'bot123',
          telegramChatId: '999',
          ntfyUrl: `${auxBase}/ntfy-topic`,
          pushoverAppToken: 'app1',
          pushoverUserKey: 'usr1',
        },
        { title: 'Test', body: 'Hallo' },
      )
      assert.equal(pushResults.length, 3)
      assert.ok(pushResults.every((r) => r.ok))

      const wdTest = await testWebdavConnection({ url: `${auxBase}/dav`, username: 'u', password: 'p', basePath: '/Sondra' })
      assert.equal(wdTest.ok, true)
      const tmpSample = path.join(workDir, 'sample.mp4')
      fs.writeFileSync(tmpSample, Buffer.from('0123456789'))
      const wdUp = await uploadFileToWebdav({
        url: `${auxBase}/dav`,
        username: 'u',
        password: 'p',
        basePath: '/Sondra',
        segments: ['Frieren', 'Season 01'],
        fileName: 'Frieren - S01E01.mp4',
        localFilePath: tmpSample,
      })
      assert.equal(wdUp.size, 10)
      assert.ok(receivedRequests.some((r) => r.method === 'PUT' && r.url.includes('Frieren%20-%20S01E01.mp4')))
    } finally {
      delete process.env.SONDRA_TELEGRAM_API_BASE
      delete process.env.SONDRA_PUSHOVER_API_URL
      await new Promise((r) => auxServer.close(() => r()))
    }

    console.log('12. Prüfe AES-128/fMP4-HLS, Laden in mehreren Verbindungen, Drive-Fallback auf lokal, Direktstart & Verlauf-Löschung …')
    const hlsKey = crypto.randomBytes(16)
    const hlsInit = Buffer.from('FTYP-FMP4-INIT-HEADER')
    const hlsPlainSeg = Buffer.from('DECRYPTED-VIDEO-SEGMENT-PAYLOAD-12345')
    const seqIv = Buffer.alloc(16)
    seqIv.writeBigUInt64BE(10n, 8)
    const cipher = crypto.createCipheriv('aes-128-cbc', hlsKey, seqIv)
    const hlsEncSeg = Buffer.concat([cipher.update(hlsPlainSeg), cipher.final()])

    const hlsServer = http.createServer((req, res) => {
      if (req.url === '/enc.key') {
        res.writeHead(200, { 'content-type': 'application/octet-stream' })
        res.end(hlsKey)
        return
      }
      if (req.url === '/init.mp4') {
        res.writeHead(200, { 'content-type': 'video/mp4' })
        res.end(hlsInit)
        return
      }
      if (req.url === '/seg10.m4s') {
        res.writeHead(200, { 'content-type': 'video/iso.segment' })
        res.end(hlsEncSeg)
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise((r) => hlsServer.listen(0, '127.0.0.1', () => r()))
    const hlsBase = `http://127.0.0.1:${hlsServer.address().port}`
    try {
      const m3u8 = [
        '#EXTM3U',
        '#EXT-X-VERSION:7',
        '#EXT-X-MEDIA-SEQUENCE:10',
        '#EXT-X-MAP:URI="init.mp4"',
        '#EXT-X-KEY:METHOD=AES-128,URI="enc.key"',
        '#EXTINF:4.0,',
        'seg10.m4s',
        '#EXT-X-ENDLIST',
      ].join('\n')
      const writtenHls = await downloadHlsSegmentsNative(
        m3u8,
        `${hlsBase}/master.m3u8`,
        path.join(workDir, 'test-hls.ts'),
        { referer: `${hlsBase}/embed/1` },
      )
      assert.ok(writtenHls.endsWith('test-hls.mp4'))
      const combined = fs.readFileSync(writtenHls)
      assert.equal(Buffer.compare(combined, Buffer.concat([hlsInit, hlsPlainSeg])), 0)
    } finally {
      await new Promise((r) => hlsServer.close(() => r()))
    }

    await verifyTransfer(workDir)

    await engine.driveAuth.disconnect()
    engine.store.saveConfig({ enabled: false, storageTarget: 'drive_only' })
    const manualAdd = await fetch(`${engine.url}api/ad/queue/add`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: `${mock.baseUrl}/media/filemoon-ok.mp4` }),
    }).then((r) => r.json())
    assert.equal(manualAdd.ok, true)
    assert.equal(manualAdd.count, 1)
    const manualJobId = manualAdd.job.id

    await waitUntil(() => engine.store.getQueue().find((j) => j.id === manualJobId)?.status === 'completed')
    const completedManual = engine.store.getQueue().find((j) => j.id === manualJobId)
    assert.ok(completedManual.localPath && fs.existsSync(completedManual.localPath))
    assert.equal(completedManual.driveFileId, null)

    engine.store.saveMerkliste(
      engine.store.getMerkItems().map((m) =>
        m.id === 'frieren-id'
          ? {
              ...m,
              history: [
                { id: 'wh-1', season: 1, episode: 1, at: Date.now() - 5000 },
                { id: 'wh-2', season: 1, episode: 2, at: Date.now() },
              ],
            }
          : m,
      ),
    )
    const whRem1 = await fetch(`${engine.url}api/ad/watch-history/remove`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ seriesId: 'frieren-id', entryId: 'wh-1' }),
    }).then((r) => r.json())
    assert.equal(whRem1.ok, true)
    assert.equal(whRem1.merkItems.find((m) => m.id === 'frieren-id').history.length, 1)

    const whClear = await fetch(`${engine.url}api/ad/watch-history/remove`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ clearAll: true }),
    }).then((r) => r.json())
    assert.equal(whClear.ok, true)
    assert.equal(whClear.merkItems.find((m) => m.id === 'frieren-id').history.length, 0)

    const sampleLog = engine.store.getLogs(1)[0]
    assert.ok(sampleLog)
    const logRem = await fetch(`${engine.url}api/ad/logs/remove`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: sampleLog.id }),
    }).then((r) => r.json())
    assert.equal(logRem.ok, true)
    assert.ok(!logRem.logs.some((l) => l.id === sampleLog.id))

    const dlKeysBefore = Object.keys(engine.store.getEpisodeIndex().downloaded)
    assert.ok(dlKeysBefore.length >= 1)
    const histRem = await fetch(`${engine.url}api/ad/history/remove`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key: dlKeysBefore[0] }),
    }).then((r) => r.json())
    assert.equal(histRem.ok, true)
    assert.equal(histRem.episodeIndex.downloaded[dlKeysBefore[0]].hidden, true)

    const histClear = await fetch(`${engine.url}api/ad/history/clear`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    }).then((r) => r.json())
    assert.equal(histClear.ok, true)
    // Der Verlauf ist leer, geladen bleibt geladen: Sonst lüde Sondra AD danach alles noch einmal.
    assert.deepEqual(Object.keys(histClear.episodeIndex.downloaded), dlKeysBefore)
    assert.ok(Object.values(histClear.episodeIndex.downloaded).every((rec) => rec.hidden))
    assert.ok(!histClear.queue.some((q) => q.status === 'completed'))

    console.log('13. Prüfe Serienordner-Zuordnung, Zusammenführung doppelter Ordner & abspielbare MP4-Dateien …')
    assert.equal(folderMatchKey("Frieren: Beyond Journey's End"), folderMatchKey('frieren - beyond journeys end'))
    assert.equal(folderMatchKey('Kaguya-sama: Love is War'), folderMatchKey('Kaguya Sama Love Is War'))
    assert.equal(folderMatchKey('Für Elise'), folderMatchKey('Fuer Elise'))
    assert.notEqual(folderMatchKey('Frieren'), folderMatchKey('Frieren 2'))
    // Drive-Ordnername exakt wie in der Sondra-App (src/lib/folder.ts), lokal Windows-tauglich.
    assert.equal(seriesFolderName('Re:Zero - Starting Life?'), 'Re:Zero - Starting Life?')
    assert.equal(seriesFolderName('Fate/Zero'), 'Fate-Zero')
    assert.equal(localSeriesFolderName('Re:Zero - Starting Life?'), 'Re-Zero - Starting Life-')
    assert.equal(seasonNumberFromFolderName('Staffel 2'), 2)
    assert.equal(seasonNumberFromFolderName('Season 02'), 2)
    assert.equal(seasonNumberFromFolderName('S2'), 2)
    assert.equal(seasonNumberFromFolderName('Filme'), 0)
    assert.equal(seasonNumberFromFolderName('Extras Teil 2'), null)

    const tsPacket = Buffer.alloc(188 * 4)
    for (let i = 0; i < 4; i += 1) tsPacket[i * 188] = 0x47
    assert.equal(sniffMediaBuffer(tsPacket), 'ts')
    assert.equal(sniffMediaBuffer(Buffer.from('\0\0\0\x18ftypisom\0\0\0\0', 'latin1')), 'mp4')
    assert.equal(sniffMediaBuffer(Buffer.from('<!DOCTYPE html><html><body>403</body></html>')), 'html')
    assert.equal(sniffMediaBuffer(Buffer.from('#EXTM3U\n#EXT-X-VERSION:3\nseg0.ts\n')), 'playlist')
    assert.equal(sniffMediaBuffer(crypto.randomBytes(4096)), 'unknown')

    const ffmpegAvailable = spawnSync('ffmpeg', ['-version']).status === 0
    let realTs = null
    if (ffmpegAvailable) {
      const tsPath = path.join(workDir, 'probe.ts')
      const gen = spawnSync('ffmpeg', [
        '-y', '-loglevel', 'error',
        '-f', 'lavfi', '-i', 'testsrc=duration=1:size=160x120:rate=10',
        '-f', 'lavfi', '-i', 'sine=duration=1',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest',
        '-f', 'mpegts', tsPath,
      ])
      if (gen.status === 0) realTs = fs.readFileSync(tsPath)
    }

    if (realTs) {
      // Hoster liefert eine m3u8-Liste unter ".mp4"-Adresse ohne passenden Content-Type:
      // Ergebnis muss trotzdem ein echtes MP4 sein (kein MPEG-TS mit .mp4-Endung).
      const sneakyServer = http.createServer((req, res) => {
        if (req.url === '/video/sneaky.mp4') {
          res.writeHead(200, { 'content-type': 'application/octet-stream' })
          res.end('#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n#EXTINF:1.0,\nseg0.ts\n#EXT-X-ENDLIST\n')
          return
        }
        if (req.url === '/video/seg0.ts') {
          res.writeHead(200, { 'content-type': 'video/mp2t' })
          res.end(realTs)
          return
        }
        if (req.url === '/video/blocked.mp4') {
          res.writeHead(200, { 'content-type': 'application/octet-stream' })
          res.end('<!DOCTYPE html><html><body>Zugriff verweigert</body></html>')
          return
        }
        res.writeHead(404)
        res.end()
      })
      await new Promise((r) => sneakyServer.listen(0, '127.0.0.1', () => r()))
      const sneakyBase = `http://127.0.0.1:${sneakyServer.address().port}`
      try {
        const add = await fetch(`${engine.url}api/ad/queue/add`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ url: `${sneakyBase}/video/sneaky.mp4` }),
        }).then((r) => r.json())
        assert.equal(add.ok, true)
        await waitUntil(() => engine.store.getQueue().find((j) => j.id === add.job.id)?.status === 'completed')
        const done = engine.store.getQueue().find((j) => j.id === add.job.id)
        assert.ok(done.localPath.endsWith('.mp4'))
        const head = fs.readFileSync(done.localPath).subarray(0, 4096)
        assert.equal(sniffMediaBuffer(head), 'mp4')

        const addBlocked = await fetch(`${engine.url}api/ad/queue/add`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ url: `${sneakyBase}/video/blocked.mp4` }),
        }).then((r) => r.json())
        await waitUntil(() => {
          const j = engine.store.getQueue().find((q) => q.id === addBlocked.job.id)
          return j && j.status !== 'queued' && j.status !== 'downloading' && j.status !== 'uploading'
        })
        const blocked = engine.store.getQueue().find((q) => q.id === addBlocked.job.id)
        assert.notEqual(blocked.status, 'completed')
        assert.ok(!blocked.localPath)
        engine.worker.cancelJob?.(addBlocked.job.id)
      } finally {
        await new Promise((r) => sneakyServer.close(() => r()))
      }
    } else {
      console.log('   (FFmpeg nicht gefunden – MP4-Umpack-Prüfung übersprungen)')
    }

    await engine.driveAuth.setDirectRefreshToken({
      refreshToken: 'mock-refresh',
      accessToken: 'mock-access',
      expiresIn: 3600,
    })
    const ds = engine.driveService
    // Ordner, wie ihn Sondra selbst angelegt hat (andere Schreibweise als der Merklisten-Titel).
    const origSeasonId = await ds.ensureFolderPath(['Serien', 'Kaguya-sama: Love is War', 'Staffel 1'])
    await ds.putBytes([], 'Kaguya - S01E01.mp4', Buffer.from('\0\0\0\x18ftypisom-original-1', 'latin1'), {
      mime: 'video/mp4',
      appProperties: { sondraSerie: 'kaguya-id', sondraStaffel: '1', sondraFolge: '1' },
      folderId: origSeasonId,
    })
    await ds.ensureFolderPath(['Serien', 'Kaguya-sama: Love is War', 'Season 02'])

    const bySeriesId = await ds.resolveSeasonFolder({ seriesId: 'kaguya-id', seriesTitle: 'Kaguya (umbenannt)', season: 1 })
    assert.deepEqual(bySeriesId.segments, ['Serien', 'Kaguya-sama: Love is War', 'Staffel 1'])
    assert.equal(bySeriesId.folderId, origSeasonId)
    const byName = await ds.resolveSeasonFolder({ seriesTitle: 'kaguya sama love is war', season: 2 })
    assert.deepEqual(byName.segments, ['Serien', 'Kaguya-sama: Love is War', 'Season 02'])

    // Gleichzeitige Aufrufe für eine neue Serie dürfen nur EINEN Ordner anlegen.
    const parallel = await Promise.all(
      [1, 2, 3].map(() => ds.resolveSeasonFolder({ seriesTitle: 'Neue Serie', season: 1 })),
    )
    assert.equal(new Set(parallel.map((p) => p.folderId)).size, 1)

    // Altlast: doppelter Ordner mit abweichender Schreibweise → wird beim Abgleich zusammengeführt.
    const dupSeasonId = await ds.ensureFolderPath(['Serien', 'Kaguya Sama - Love Is War', 'Staffel 1'])
    await ds.putBytes([], 'Kaguya - S01E02.mp4', Buffer.from('\0\0\0\x18ftypisom-neu-2', 'latin1'), {
      mime: 'video/mp4',
      appProperties: { sondraSerie: 'kaguya-id', sondraStaffel: '1', sondraFolge: '2' },
      folderId: dupSeasonId,
    })
    await ds.syncMerkliste()
    const treeAfter = await ds.listSondraTree()
    const kaguyaDirs = treeAfter.dirs.filter((d) => /^Serien\/[^/]+$/.test(d.path) && /kaguya/i.test(d.name))
    assert.equal(kaguyaDirs.length, 1)
    assert.equal(kaguyaDirs[0].name, 'Kaguya-sama: Love is War')
    const e2 = treeAfter.files.find((f) => f.name === 'Kaguya - S01E02.mp4')
    assert.equal(e2.path, 'Serien/Kaguya-sama: Love is War/Staffel 1/Kaguya - S01E02.mp4')

    // Altlast aus Sondra AD ≤ 1.0.6: „Re-Zero“ (Doppelpunkt ersetzt) mit mehr Folgen als
    // Sondras eigener Ordner „Re:Zero“ → zusammengeführt wird trotzdem in Sondras Ordner.
    engine.store.saveMerkliste([
      ...engine.store.getMerkItems(),
      normalizeMerkItem({ id: 'rezero-id', title: 'Re:Zero', url: 'https://example.invalid/rezero', status: 'dropped' }),
    ])
    const sondraOwnId = await ds.ensureFolderPath(['Serien', 'Re:Zero', 'Staffel 1'])
    await ds.putBytes([], 'Re Zero - S01E01.mp4', Buffer.from('\0\0\0\x18ftypisom-a', 'latin1'), {
      mime: 'video/mp4',
      appProperties: { sondraSerie: 'rezero-id', sondraStaffel: '1', sondraFolge: '1' },
      folderId: sondraOwnId,
    })
    const legacyAdId = await ds.ensureFolderPath(['Serien', 'Re-Zero', 'Staffel 1'])
    for (const ep of [2, 3]) {
      await ds.putBytes([], `Re-Zero - S01E0${ep}.mp4`, Buffer.from(`\0\0\0\x18ftypisom-${ep}`, 'latin1'), {
        mime: 'video/mp4',
        appProperties: { sondraSerie: 'rezero-id', sondraStaffel: '1', sondraFolge: String(ep) },
        folderId: legacyAdId,
      })
    }
    await ds.syncMerkliste()
    const treeRz = await ds.listSondraTree()
    const rzDirs = treeRz.dirs.filter((d) => /^Serien\/Re.Zero$/.test(d.path))
    assert.deepEqual(rzDirs.map((d) => d.name), ['Re:Zero'])
    assert.equal(treeRz.files.filter((f) => f.path.startsWith('Serien/Re:Zero/Staffel 1/')).length, 3)
    const rzNext = await ds.resolveSeasonFolder({ seriesId: 'rezero-id', seriesTitle: 'Re:Zero', season: 1 })
    assert.equal(rzNext.folderId, sondraOwnId)

    if (realTs) {
      // Bereits hochgeladene MPEG-TS-Datei mit .mp4-Endung wird automatisch repariert.
      const broken = await ds.putBytes([], 'Kaguya - S01E03.mp4', realTs, {
        mime: 'video/mp4',
        appProperties: { sondraSerie: 'kaguya-id', sondraStaffel: '1', sondraFolge: '3' },
        folderId: origSeasonId,
      })
      await engine.scheduler.runCheckCycle({ reason: 'manual', seriesId: 'gibt-es-nicht' })
      const repairedBytes = await ds.readFileBytes(broken.id)
      assert.equal(sniffMediaBuffer(Buffer.from(repairedBytes).subarray(0, 4096)), 'mp4')
    }

    console.log('14. Prüfe die umgebauten Seiten von AniWorld und SerienStream (ohne /stream/, Knöpfe statt Listen, Filme als Staffel 0) …')
    for (const seriesUrl of [`${mock.baseUrl}/anime/solo-leveling`, `${mock.baseUrl}/anime/stream/solo-leveling`]) {
      const online = await checkAniworldOnlineUpdates(seriesUrl, {})
      assert.equal(online.title ?? online.seriesTitle, 'Solo Leveling')
      assert.deepEqual([online.maxSeason, online.maxEpisode], [1, 2])
    }
    const soloSub = await extractAniworld(`${mock.baseUrl}/anime/solo-leveling/staffel-1/episode-1`, { language: 'ger_sub' })
    assert.equal(soloSub.selectedLanguage, 'ger_sub')
    assert.equal(soloSub.hoster, 'Filemoon')
    assert.ok(soloSub.title.startsWith('Solo Leveling - S01E01 - Ich bin es gewohnt'))
    const soloDub = await extractAniworld(`${mock.baseUrl}/anime/solo-leveling/staffel-1/episode-1`, { language: 'ger_dub' })
    assert.equal(soloDub.selectedLanguage, 'ger_dub')
    const soloEng = await extractAniworld(`${mock.baseUrl}/anime/solo-leveling/staffel-1/episode-1`, { language: 'eng_sub', strictLanguage: true })
    assert.equal(soloEng.languageMissing, true)
    const soloFilm = await extractAniworld(`${mock.baseUrl}/anime/solo-leveling/staffel-0/episode-1`, {})
    assert.ok(soloFilm.title.startsWith('Solo Leveling - Film 1'))
    // Und von vorn bis hinten: Serie steht mit neuer Adresse in der Merkliste, die Folgen landen in Drive.
    engine.store.saveConfig({ enabled: true, language: 'ger_sub', languageFallback: 'none', newSeriesMode: 'all', maxSondraDriveGb: 0, seriesOverrides: { ...engine.store.getConfig().seriesOverrides, 'solo-id': { enabled: true, mode: 'all' } } })
    engine.store.saveMerkliste([
      ...engine.store.getMerkItems(),
      normalizeMerkItem({ id: 'solo-id', title: 'Solo Leveling', url: `${mock.baseUrl}/anime/solo-leveling`, status: 'watching', season: 1, episode: 0 }),
    ])
    const soloCheck = await engine.scheduler.runCheckCycle({ reason: 'manual', seriesId: 'solo-id' })
    assert.equal(soloCheck.checkedSeries, 1)
    await waitUntil(() => {
      const jobs = engine.store.getQueue().filter((j) => j.seriesId === 'solo-id')
      return jobs.length > 0 && jobs.every((j) => j.status === 'completed')
    })
    const soloJobs = engine.store.getQueue().filter((j) => j.seriesId === 'solo-id')
    assert.ok(soloJobs.every((j) => /\/anime\/solo-leveling\/staffel-1\/episode-\d$/.test(j.url)))
    engine.store.saveConfig({ enabled: false })

    console.log('15. Prüfe gemeinsame Daten mit Sondra: Lesen, Archiv, Kalender, Papierkorb, Tagebuch & lokale Übernahme …')
    const post = (route, body) =>
      fetch(`${engine.url}api/ad/${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }).then((r) => r.json())
    const driveFileNamed = (name) => [...mock.driveFiles.values()].find((f) => f.name === name && !f.trashed)
    const readRemote = () => readSharedMerkliste(new Uint8Array(driveFileNamed('Sondra-Merkliste.sqlite').data))

    // Sondra schreibt: neue Serie mit Sendetag, dazu „Lesen“.
    const before = readRemote()
    const fromSondra = normalizeMerkItem({ ...sondraItem, updatedAt: Date.now() - 1000, archive: undefined, status: 'watching', url: 'https://example.invalid/dandadan' })
    driveFileNamed('Sondra-Merkliste.sqlite').data = Buffer.from(
      sharedSqliteBytes([...before.items, fromSondra], before.removed, { ordner: { value: ['b'], updatedAt: 20 } }, [
        { name: 'lesen_serien', createSql: lesenSql, rows: lesenRows },
      ]),
    )
    await post('merkliste/sync', {})
    assert.deepEqual(engine.calendarStore.snapshot().airing['s-1'], sondraItem.airing)

    // Sondra AD ändert genau diese Serie – nichts davon geht verloren.
    await post('merkliste/upsert', { id: 's-1', title: 'Dandadan', url: 'https://example.invalid/dandadan', rating: 5, checkImmediately: false })
    const afterEdit = readRemote()
    const edited = afterEdit.items.find((i) => i.id === 's-1')
    assert.equal(edited.rating, 5)
    assert.deepEqual(edited.airing, sondraItem.airing)
    assert.deepEqual(edited.extra, sondraItem.extra)
    assert.deepEqual(afterEdit.otherTables, [{ name: 'lesen_serien', createSql: lesenSql, rows: lesenRows }])
    assert.deepEqual(afterEdit.appState.ordner, { value: ['b'], updatedAt: 20 })

    // Zweiter Abgleich ohne Änderung schreibt nichts – und lädt die Datei auch nicht noch einmal.
    const stamp = driveFileNamed('Sondra-Merkliste.sqlite').modifiedTime
    await new Promise((r) => setTimeout(r, 5))
    mock.driveReads.length = 0
    assert.equal((await ds.syncMerkliste()).uploaded, false)
    assert.equal(driveFileNamed('Sondra-Merkliste.sqlite').modifiedTime, stamp)
    assert.ok(!mock.driveReads.includes('Sondra-Merkliste.sqlite'), 'unveränderte Merkliste wird nicht neu geladen')

    // Beim Bearbeiten bleibt stehen, was nicht mitgeschickt wurde (Tonspur, Qualität, neue Status).
    await post('merkliste/upsert', { id: 's-1', mode: 'audio', videoPref: '720p', status: 'ongoing', checkImmediately: false })
    await post('merkliste/upsert', { id: 's-1', title: 'Dandadan', checkImmediately: false })
    const kept = readRemote().items.find((i) => i.id === 's-1')
    assert.deepEqual([kept.mode, kept.videoPref, kept.status, kept.rating, kept.airing], ['audio', '720p', 'ongoing', 5, sondraItem.airing])
    await post('merkliste/upsert', { id: 's-1', mode: 'video', videoPref: 'untouched', status: 'watching', checkImmediately: false })

    // In Sondra archiviert → keine Downloads, wartende Folgen fallen aus der Warteschlange.
    engine.store.saveConfig({ enabled: false, seriesOverrides: { 's-1': { enabled: true } } })
    engine.worker.enqueueJob({ url: 'https://example.invalid/dandadan/1', seriesId: 's-1', seriesTitle: 'Dandadan', season: 1, episode: 1 })
    const forced = engine.worker.enqueueJob({ url: 'https://example.invalid/dandadan/2', seriesId: 's-1', seriesTitle: 'Dandadan', season: 1, episode: 2 })
    engine.store.patchQueueItem(forced.job.id, { status: 'retrying', nextRetryAt: Date.now() + 1e7, manualForce: true })
    const now1 = readRemote()
    driveFileNamed('Sondra-Merkliste.sqlite').data = Buffer.from(
      sharedSqliteBytes(
        now1.items.map((i) => (i.id === 's-1' ? { ...i, archive: { state: 'in', at: Date.now() }, updatedAt: Date.now() + 5 } : i)),
        now1.removed, now1.appState, now1.otherTables,
      ),
    )
    await ds.syncMerkliste()
    const archivedJobs = engine.store.getQueue().filter((j) => j.seriesId === 's-1')
    assert.deepEqual(archivedJobs.map((j) => j.status), ['cancelled', 'retrying'])
    const archivedCheck = await engine.scheduler.runCheckCycle({ reason: 'manual', seriesId: 's-1' })
    assert.equal(archivedCheck.checkedSeries, 0)
    const back = await post('merkliste/archive', { id: 's-1', archived: false })
    assert.equal(back.merkItems.find((i) => i.id === 's-1').archive.state, 'out')

    // Kalender: Termine beider Seiten, Löschen wirkt überall, fremde Datei bleibt unangetastet.
    await post('calendar/event', { event: { id: 'ad-1', title: 'Von Sondra AD', date: '2026-12-01', repeat: 'none' } })
    await engine.sharedFiles.sync(['kalender'])
    const calFile = driveFileNamed('Sondra-Kalender.json')
    const calRemote = readCalendarFile(JSON.parse(calFile.data.toString('utf8')))
    assert.deepEqual(calRemote.events.map((e) => e.id), ['ad-1'])
    calRemote.events.push(normalizeCalEvent({ id: 'so-1', title: 'Von Sondra', date: '2026-12-02', repeat: 'weekly', updatedAt: Date.now() }))
    // Sondra 1.3.10/1.3.11 legt Wochenziel und eingebundene Kalender dazu, eine spätere Fassung vielleicht noch mehr.
    const sondraFeed = { id: 'feed-1', url: 'https://aniworld.to/animekalender', provider: 'aniworld', label: 'AniWorld', mode: 'merkliste', selectedSeries: [], languages: ['ger_dub'], fields: { time: true, episode: true, language: true, link: true }, enabled: false, updatedAt: Date.now() - 9000, lastFetchedAt: 5 }
    const fromPhone = { ...calRemote, goal: { episodes: 7, chapters: 3, at: 1000 }, feeds: [sondraFeed], feedsRemoved: { 'feed-0': Date.now() - 5000 }, neues: { x: 1 } }
    calFile.data = Buffer.from(JSON.stringify(fromPhone))
    await engine.sharedFiles.sync(['kalender'])
    assert.deepEqual(engine.calendarStore.snapshot().events.map((e) => e.id), ['ad-1', 'so-1'])
    assert.deepEqual(engine.calendarStore.feeds(), [sondraFeed])
    // Nur die Uhrzeit des letzten Abrufs ist anders: Dann gilt die spätere, und niemand schreibt.
    const phoneAgain = JSON.stringify({ ...fromPhone, feeds: [{ ...sondraFeed, lastFetchedAt: 9 }] })
    calFile.data = Buffer.from(phoneAgain)
    await engine.sharedFiles.sync(['kalender'])
    assert.equal(calFile.data.toString('utf8'), phoneAgain)
    await post('calendar/event/delete', { id: 'so-1' })
    await engine.sharedFiles.sync(['kalender'])
    const calAfter = JSON.parse(calFile.data.toString('utf8'))
    assert.deepEqual(calAfter.events.map((e) => e.id), ['ad-1'])
    assert.ok(calAfter.removed['so-1'])
    assert.deepEqual([calAfter.goal, calAfter.feeds, calAfter.neues], [fromPhone.goal, [{ ...sondraFeed, lastFetchedAt: 9 }], { x: 1 }])
    assert.ok(calAfter.feedsRemoved['feed-0'])
    calFile.data = Buffer.from('{"etwas":"anderes"}')
    await engine.sharedFiles.sync(['kalender'])
    assert.equal(calFile.data.toString('utf8'), '{"etwas":"anderes"}')
    assert.ok(engine.store.getLogs(20).some((l) => l.title === 'Kalender nicht abgeglichen'))

    // Tagebuch: eigene Downloads kommen dazu, Einträge anderer Geräte und „Löschen“ bleiben gültig.
    const actCount = engine.store.getDownloadActs().length
    assert.ok(actCount > 0)
    const wrappedId = await ds.ensureFolderPath(['Wrapped'])
    const year = String(new Date().getFullYear())
    await ds.putBytes([], 'Sondra-Tagebuch.json', Buffer.from(JSON.stringify({ v: 1, since: 1000, years: { [year]: [{ id: 'ep:x:1:1', t: Date.now(), k: 'ep' }] } })), { folderId: wrappedId })
    await engine.sharedFiles.sync(['tagebuch'])
    const journal = JSON.parse(driveFileNamed('Sondra-Tagebuch.json').data.toString('utf8'))
    assert.equal(journal.since, 1000)
    assert.equal(journal.years[year].filter((a) => a.k === 'dl').length, actCount)
    assert.ok(journal.years[year].some((a) => a.id === 'ep:x:1:1'))
    driveFileNamed('Sondra-Tagebuch.json').data = Buffer.from(JSON.stringify({ v: 1, since: Date.now() + 5, cleared: Date.now() + 5, years: {} }))
    await engine.sharedFiles.sync(['tagebuch'])
    assert.equal(engine.store.getDownloadActs().length, 0)

    // Papierkorb: nur Serienfolgen, nie Galerie-Bilder oder Kapitel.
    const galleryId = await ds.ensureFolderPath(['Galerie'])
    const bin = async (name, appProperties) => {
      const f = await ds.putBytes([], name, Buffer.alloc(4096), { folderId: galleryId, appProperties })
      await ds.setTrashed(f.id, true)
      return f.id
    }
    const pictureId = await bin('Bild.png')
    const chapterId = await bin('Kapitel 1.cbz', { sondraKapitel: 'x' })
    const episodeId = await bin('Alt - S01E01.mp4', { sondraSerie: 'alt', sondraStaffel: '1', sondraFolge: '1' })
    const inspected = await ds.inspectStorage()
    assert.ok(inspected.drive.trashed.some((f) => f.id === episodeId))
    assert.ok(!inspected.drive.trashed.some((f) => f.id === pictureId || f.id === chapterId))
    engine.store.saveConfig({ cleanupEnabled: true, maxSondraDriveGb: 1e-9, emptyDriveTrashFirst: true, deleteWatchedFirst: false, protectUnwatched: true })
    await engine.scheduler.runStorageCleanup({ dryRun: false })
    assert.equal(mock.driveFiles.has(episodeId), false)
    assert.equal(mock.driveFiles.has(pictureId), true)
    assert.equal(mock.driveFiles.has(chapterId), true)
    engine.store.saveConfig({ maxSondraDriveGb: 0 })

    // Abgleich: nur eigene Ordner, viele Ordner in wenigen Fragen.
    for (let i = 0; i < 60; i += 1) await ds.ensureFolderPath(['Serien', `Massentest ${i}`])
    const lesenFolderId = await ds.ensureFolderPath(['Lesen', 'One Piece'])
    mock.driveQueries.length = 0
    const bigTree = await ds.listSondraTree()
    assert.equal(bigTree.dirs.filter((d) => d.name.startsWith('Massentest')).length, 60)
    assert.ok(bigTree.dirs.every((d) => /^(?:Serien|Archiv)(?:\/|$)/.test(d.path)))
    assert.ok(!mock.driveQueries.some((q) => q.includes(galleryId) || q.includes(lesenFolderId)))
    assert.ok(mock.driveQueries.length < 25, `zu viele Anfragen: ${mock.driveQueries.length}`)

    // Lokale Übernahme: Sondra.sqlite, mit PIN ein klarer Hinweis.
    const localDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sondra-lokal-'))
    fs.writeFileSync(path.join(localDir, 'Sondra.sqlite'), sharedSqliteBytes([normalizeMerkItem({ id: 'lokal-1', title: 'Nur lokal', url: 'https://example.invalid/l' })], {}))
    const plainImport = await post('sondra/import', { customDir: localDir })
    assert.equal(plainImport.imported.merklisteImported, true)
    assert.ok(plainImport.merkItems.some((i) => i.id === 'lokal-1'))
    fs.writeFileSync(path.join(localDir, 'Sondra.sqlite'), Buffer.concat([Buffer.from('SondraSperre1\0\0\0', 'latin1'), Buffer.alloc(300, 7)]))
    const lockedImport = await post('sondra/import', { customDir: localDir })
    assert.equal(lockedImport.imported.merklisteLocked, true)
    assert.match(lockedImport.imported.merklisteHint, /Sperre/)
    // Seit Sondra 1.3.13 liegt sie auch ohne Sperre verschlüsselt da.
    fs.writeFileSync(path.join(localDir, 'Sondra.sqlite'), Buffer.concat([Buffer.from('SondraGeraet1\0\0\0', 'latin1'), Buffer.alloc(300, 7)]))
    const deviceImport = await post('sondra/import', { customDir: localDir })
    assert.match(deviceImport.imported.merklisteHint, /verschlüsselt ab.*Google Drive/)
    fs.rmSync(localDir, { recursive: true, force: true })

    console.log('16. Prüfe Release-Kalender, Nachsehen zur Erscheinungszeit, Pausen, gesperrte Hoster & Abbrechen …')
    await verifyReleases(workDir)

    console.log('17. Prüfe Windows-App: Logo, Verknüpfungen, Fenster, Fragen beim Beenden und vor Updates …')
    await verifyDesktop(workDir)

    console.log('18. Prüfe 1.1.2-Fixes: Netzwerkbindung, yt-dlp-Fallback, Staffel 0, Done-Schutz, maxEpisodes & Sofort-Prüfung …')
    {
      // Standard-Bindung erzwingt keine feste lokale IP (Multi-NIC/VPN/IPv6-kompatibel).
      assert.equal(resolveBindIpv4('default'), null)
      assert.equal(resolveBindIpv4(''), null)
      assert.equal(resolveBindIpv4('203.0.113.42'), null)
      assert.equal(
        normalizeInputUrl('aniworld.to/anime/frieren/staffel-1/episode-1'),
        'https://aniworld.to/anime/frieren/staffel-1/episode-1',
      )

      // 18a. downloaderWorker: Fällt der direkte Stream aus, greift der yt-dlp-Fallback über ensureYtdlp
      //      (kein Absturz mehr durch nicht existierendes mediaTools.findYtdlp).
      const subDir = path.join(workDir, 'fix-112')
      const ytdlpWorkStore = createStore(path.join(subDir, 'ytdlp-store'))
      ytdlpWorkStore.saveConfig({
        enabled: true,
        storageTarget: 'local_only',
        localDir: path.join(subDir, 'local-out'),
        tempDir: path.join(subDir, 'temp-out'),
      })
      const ytdlpMockSrv = http.createServer((req, res) => {
        const u = req.url || '/'
        if (u === '/anime/yt-fallback/staffel-1/episode-1') {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
          return res.end(`
            <h1 class="episode-title"><span class="episode-title__context">YT Fallback · Staffel 1 · Episode 1</span><span class="episode-title__main">Start</span></h1>
            <button class="hb-host-item" data-link-id="1" data-play-url="/r?t=v1" data-provider-name="Vidmoly" data-language-label="Deutsch · Untertitel" data-language-id="3"></button>
          `)
        }
        if (u === '/r?t=v1') {
          res.writeHead(302, { Location: `${ytBase}/vidmoly/embed-f1.html` })
          return res.end()
        }
        if (u === '/vidmoly/embed-f1.html') {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
          return res.end(`<script>sources: [{ file: "${ytBase}/broken-stream.m3u8" }]</script>`)
        }
        if (u === '/broken-stream.m3u8') {
          res.writeHead(503).end('stream down')
          return
        }
        res.writeHead(404).end('not found')
      })
      await new Promise<void>((r) => ytdlpMockSrv.listen(0, '127.0.0.1', r))
      const ytBase = `http://127.0.0.1:${(ytdlpMockSrv.address() as { port: number }).port}`
      let ytdlpCalledWith: string | null = null
      try {
        const mockTools = {
          ensureYtdlp: async () => ({ bin: 'mock-yt-dlp', version: '2026.12.01' }),
          locateYtdlp: async () => ({ bin: 'mock-yt-dlp', version: '2026.12.01' }),
          findFfmpeg: () => null,
          downloadViaYtdlp: async ({ url, outputPathNoExt }: { url: string; outputPathNoExt: string }) => {
            ytdlpCalledWith = url
            const outFile = `${outputPathNoExt}.mp4`
            fs.mkdirSync(path.dirname(outFile), { recursive: true })
            const mp4 = Buffer.alloc(1024, 0)
            mp4.write('\0\0\0\x18ftypisom', 0, 'latin1')
            fs.writeFileSync(outFile, mp4)
            return outFile
          },
        }
        const testWorker = createDownloaderWorker({
          store: ytdlpWorkStore,
          driveAuth: { isConnected: () => false },
          driveService: {},
          mediaTools: mockTools,
        })
        const { job } = testWorker.enqueueJob({
          url: `${ytBase}/anime/yt-fallback/staffel-1/episode-1`,
          title: 'YT Fallback - S01E01',
          seriesId: 'yt-fb',
          seriesTitle: 'YT Fallback',
          season: 1,
          episode: 1,
          manualForce: true,
        })
        const deadline = Date.now() + 8000
        while (Date.now() < deadline) {
          const cur = ytdlpWorkStore.getQueue().find((q: { id: string }) => q.id === job.id)
          if (cur && cur.status === 'completed') break
          if (cur && (cur.status === 'failed' || cur.status === 'retrying')) {
            throw new Error(`yt-dlp-Fallback schlug unerwartet fehl: ${cur.error}`)
          }
          await new Promise((r) => setTimeout(r, 40))
        }
        const doneJob = ytdlpWorkStore.getQueue().find((q: { id: string }) => q.id === job.id)
        assert.equal(doneJob?.status, 'completed')
        assert.equal(ytdlpCalledWith, `${ytBase}/vidmoly/embed-f1.html`)
        assert.ok(String(doneJob?.activeHoster || '').includes('yt-dlp'))
      } finally {
        ytdlpMockSrv.closeAllConnections?.()
        await new Promise((r) => ytdlpMockSrv.close(r))
      }

      // 18b. Auto-Download: Staffel 0 (Filme), Done ohne seasons, maxEpisodes ab aktuellem Stand & Sofort-Prüfung bei Regel-Änderung.
      let seriesPageHits = 0
      const autoSrv = http.createServer((req, res) => {
        const u = req.url || '/'
        if (u === '/anime/rule-show') {
          seriesPageHits += 1
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
          return res.end(`
            <h1 class="series-hero__title">Rule Show</h1>
            <a href="/anime/rule-show/staffel-0" data-season-pill="0">Filme</a>
            <a href="/anime/rule-show/staffel-1" data-season-pill="1">1</a>
            <a href="/anime/rule-show/staffel-2" data-season-pill="2">2</a>
            <table><tbody>
              <tr class="episode-row" onclick="window.location='/anime/rule-show/staffel-1/episode-1'"><th class="episode-number-cell">1</th></tr>
              <tr class="episode-row" onclick="window.location='/anime/rule-show/staffel-1/episode-2'"><th class="episode-number-cell">2</th></tr>
              <tr class="episode-row" onclick="window.location='/anime/rule-show/staffel-1/episode-3'"><th class="episode-number-cell">3</th></tr>
            </tbody></table>
          `)
        }
        if (u === '/anime/rule-show/staffel-0') {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
          return res.end(`
            <h1 class="series-hero__title">Rule Show</h1>
            <tr class="episode-row" onclick="window.location='/anime/rule-show/staffel-0/episode-1'"><th class="episode-number-cell">1</th></tr>
            <tr class="episode-row" onclick="window.location='/anime/rule-show/staffel-0/episode-2'"><th class="episode-number-cell">2</th></tr>
          `)
        }
        if (u === '/anime/rule-show/staffel-2') {
          // Neu angekündigte leere Staffel ohne Folgen darf kein E01 erfinden.
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
          return res.end(`<html><body><h1 class="series-hero__title">Rule Show</h1><p>Bald verfügbar</p></body></html>`)
        }
        res.writeHead(404).end('not found')
      })
      await new Promise<void>((r) => autoSrv.listen(0, '127.0.0.1', r))
      const autoBase = `http://127.0.0.1:${(autoSrv.address() as { port: number }).port}`
      const autoEngine = await createEngineServer({
        rootDir: path.join(subDir, 'no-site'),
        dataDir: path.join(subDir, 'auto-engine'),
        port: 0,
      })
      try {
        autoEngine.scheduler.stop()
        autoEngine.store.saveConfig({
          enabled: false,
          backlogMode: 'from_current',
          watchStatuses: ['watching', 'done'],
        })

        // Done-Serie ohne gespeichertes seasons-Array darf keine alten Folgen (S01E01-E03) nachladen.
        autoEngine.store.saveMerkliste([
          normalizeMerkItem({
            id: 'done-no-seasons',
            title: 'Rule Show',
            url: `${autoBase}/anime/rule-show`,
            status: 'done',
            season: 1,
            episode: 3,
          }),
        ])
        const doneRes = await autoEngine.scheduler.runCheckCycle({ reason: 'manual', seriesId: 'done-no-seasons' })
        assert.equal(doneRes.totalQueued, 0, 'Abgeschlossene Serie ohne seasons lädt keine alten Folgen nach')

        // Reines maxEpisodes=1 ohne fromEpisode/toEpisode zählt ab curEpisode=2 (nicht ab E01).
        autoEngine.store.saveMerkliste([
          normalizeMerkItem({
            id: 'max-only',
            title: 'Rule Show',
            url: `${autoBase}/anime/rule-show`,
            status: 'watching',
            season: 1,
            episode: 2,
          }),
        ])
        autoEngine.store.saveConfig({
          enabled: false,
          backlogMode: 'from_current',
          seriesOverrides: {
            'max-only': {
              enabled: true,
              seasonRules: { '1': { enabled: true, maxEpisodes: 1 } },
            },
          },
        })
        await autoEngine.scheduler.runCheckCycle({ reason: 'manual', seriesId: 'max-only' })
        const maxJobs = autoEngine.store.getQueue().filter((j: { seriesId: string }) => j.seriesId === 'max-only')
        assert.deepEqual(
          maxJobs.map((j: { season: number; episode: number }) => `${j.season}:${j.episode}`),
          ['1:2'],
          'maxEpisodes respektiert from_current (S01E02 statt S01E01)',
        )

        // Staffel 0 (Filme) wird automatisch eingereiht, wenn aktiviert.
        autoEngine.store.setQueue([], true)
        autoEngine.store.saveConfig({
          enabled: false,
          seriesOverrides: {
            'max-only': {
              enabled: true,
              seasonRules: { '0': { enabled: true }, '1': { enabled: false } },
            },
          },
        })
        await autoEngine.scheduler.runCheckCycle({ reason: 'manual', seriesId: 'max-only' })
        const filmJobs = autoEngine.store.getQueue().filter((j: { seriesId: string }) => j.seriesId === 'max-only')
        assert.deepEqual(
          filmJobs.map((j: { season: number; episode: number; title: string }) => `${j.season}:${j.episode}:${j.title}`),
          ['0:1:Rule Show - Film 1', '0:2:Rule Show - Film 2'],
          'Filme (Staffel 0) werden mit Film-Titel eingereiht',
        )

        // Sofortige Prüfung beim Speichern von series-override, ohne 30 Minuten auf den nächsten Takt zu warten.
        autoEngine.store.setQueue([], true)
        autoEngine.store.saveConfig({ enabled: true, seriesOverrides: {} })
        autoEngine.scheduler.start()
        const hitsBefore = seriesPageHits
        const ovResp = await fetch(`${autoEngine.url}/api/ad/merkliste/series-override`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            seriesId: 'max-only',
            override: { enabled: true, seasonRules: { '0': { enabled: true }, '1': { enabled: false } } },
          }),
        })
        assert.equal(ovResp.status, 200)
        const deadlineAuto = Date.now() + 5000
        while (Date.now() < deadlineAuto && seriesPageHits === hitsBefore) {
          await new Promise((r) => setTimeout(r, 40))
        }
        assert.ok(seriesPageHits > hitsBefore, 'series-override startet sofort eine Prüfung')

        // Regeln für mehrere Serien: Nur was im `patch` steht, ändert sich; `null` nimmt es heraus. Wer nicht überwacht wird,
        // lädt durch eine neue Regel auch nichts.
        await waitUntil(() => !autoEngine.scheduler.isChecking())
        autoEngine.store.setQueue([], true)
        autoEngine.store.saveConfig({ seriesOverrides: { 'max-only': { language: 'ger_dub', seasonRules: { '0': { enabled: false } } }, zwei: { maxStorageGb: 5 } } })
        autoEngine.store.saveMerkliste(autoEngine.store.getMerkItems().map((item: { status: string }) => ({ ...item, status: 'dropped' })))
        const bulk = async (body: object) =>
          (
            (await fetch(`${autoEngine.url}/api/ad/merkliste/series-override`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(body),
            }).then((r) => r.json())) as { config: { seriesOverrides: object } }
          ).config.seriesOverrides
        const hitsBulk = seriesPageHits
        assert.deepEqual(await bulk({ seriesIds: ['max-only', 'zwei', 'drei'], patch: { videoPref: '720p', maxStorageGb: null } }), {
          'max-only': { language: 'ger_dub', seasonRules: { '0': { enabled: false } }, videoPref: '720p' },
          zwei: { videoPref: '720p' },
          drei: { videoPref: '720p' },
        })
        assert.deepEqual(Object.keys(await bulk({ seriesIds: ['zwei', 'drei'], patch: { videoPref: null } })), ['max-only'], 'Eine leere Regel ist keine mehr')
        await new Promise((r) => setTimeout(r, 150))
        assert.equal(seriesPageHits, hitsBulk, 'Eine abgebrochene Serie wird durch neue Regeln nicht geladen')
        assert.deepEqual(await bulk({ seriesIds: ['max-only'], reset: true }), {})
      } finally {
        await autoEngine.close()
        autoSrv.closeAllConnections?.()
        await new Promise((r) => autoSrv.close(r))
      }
    }

    console.log('19. Prüfe Gründe statt „kein Stream“, stumme Seiten, ehrliche Prüfungen & Auswahl aus einem Serienlink …')
    await verifyReasons(workDir)
    await verifyMp4(workDir)

    console.log('20. Prüfe Aufräumen auf der Festplatte (nie fremde oder ungesehene Dateien), volle Ziele & gleiche Namen …')
    await verifySpace(workDir)
    await verifyNames(workDir)

    console.log('21. Prüfe Serien: was ungesehen ist, wie viel davon da ist & Filme in „Als Nächstes“ …')
    verifyMerkliste()

    console.log('22. Prüfe Verschlüsselung samt Update alter Daten, fremde Webseiten, Zugangsschlüssel, Zertifikate & Kopplung …')
    await verifySafety(workDir)

    console.log('23. Prüfe laufenden Abgleich, Prüftakt, Sperre aus Sondra, eine Meldung je Serie & ruhige Warteschlange …')
    await verifyAbgleich(workDir, startMockEcosystem)

    console.log('Alle Prüfungen erfolgreich bestanden.')
  } finally {
    await engine.close()
    await mock.close()
    fs.rmSync(workDir, { recursive: true, force: true })
  }
}

await main()
