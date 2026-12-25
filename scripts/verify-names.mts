/**
 * Gleiche Namen: Liegt am Ziel schon eine andere Datei, die so heißt, bleibt sie, wie sie ist, und der Download bekommt
 * „ (2)“. Ersetzt wird nur, was Sondra AD selbst dort abgelegt hat.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { freeName } from '../engine/downloaderWorker.mjs'
import { createEngineServer } from '../engine/httpServer.mjs'
import { uploadFileToWebdav } from '../engine/webdavClient.mjs'
import { normalizeMerkItem } from '../shared/merklisteMerge.mjs'
import { placeOf } from '../src/lib/jobs'
import type { QueueJob } from '../src/types'

const OWN = 'eigene Datei'

/** Videos in jeder Größe (`/media/70000/urlaub.mp4`), ein WebDAV-Server und ein Google Drive, die sich ihre Dateien merken. */
function startServer() {
  const dav = new Map<string, number>()
  const drive = new Map<string, number>()
  const state = { cutUpload: false, lengths: [] as (string | undefined)[], loggedIn: [] as boolean[] }
  const server = http.createServer(async (req, res) => {
    const url = new URL(String(req.url), 'http://server')
    const pathname = decodeURIComponent(url.pathname)
    const json = (value: unknown) => void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(value))
    if (pathname.startsWith('/media/')) {
      const media = Buffer.alloc(Number(pathname.split('/')[2]), 7)
      media.write('\0\0\0\x18ftypisom', 0, 'latin1')
      return void res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': media.length }).end(media)
    }
    if (pathname.startsWith('/umgezogen/')) {
      req.resume()
      return void res.writeHead(308, { location: String(req.url).replace('/umgezogen/', '/dav/') }).end()
    }
    if (pathname.startsWith('/dav/')) {
      const file = pathname.slice('/dav/'.length)
      // Lässt sich Zeit, damit zwei gleichzeitig nach demselben Namen fragen.
      if (req.method === 'HEAD' && /doppelt/i.test(file)) await new Promise((r) => setTimeout(r, 200))
      if (req.method === 'HEAD') return void res.writeHead(dav.has(file) ? 200 : 404, { 'content-length': dav.get(file) ?? 0 }).end()
      if (req.method === 'DELETE') return void res.writeHead(dav.delete(file) ? 204 : 404).end()
      if (req.method !== 'PUT') return void res.writeHead(201).end()
      state.lengths.push(req.headers['content-length'])
      state.loggedIn.push(req.headers.authorization !== undefined)
      let size = 0
      for await (const chunk of req) {
        size += chunk.length
        if (!state.cutUpload) continue
        // Die Verbindung bricht ab, und die halbe Datei bleibt liegen.
        state.cutUpload = false
        dav.set(file, size)
        return void req.destroy()
      }
      dav.set(file, size)
      return void res.writeHead(201).end()
    }
    const body: Buffer[] = []
    for await (const chunk of req) body.push(chunk)
    const name = /name = '([^']+)'/.exec(url.searchParams.get('q') ?? '')?.[1] ?? ''
    if (pathname.startsWith('/upload/')) {
      const sent = Buffer.concat(body)
      const known = /"name":"([^"]+)"/.exec(sent.toString('latin1'))?.[1]
      const target = known ? Buffer.from(known, 'latin1').toString() : decodeURIComponent(pathname.split('/').pop() ?? '')
      drive.set(target, known ? Number(/ftypisom(\x07+)/.exec(sent.toString('latin1'))?.[1].length) + 12 : sent.length)
      return json({ id: target, name: target, size: String(drive.get(target)) })
    }
    if (pathname === '/drive/about') return json({ user: {}, storageQuota: {} })
    return json(req.method === 'POST' ? { id: 'ordner' } : { files: drive.has(name) ? [{ id: name, name, size: String(drive.get(name)) }] : [] })
  })
  return new Promise<{ base: string; dav: typeof dav; drive: typeof drive; state: typeof state; close: () => Promise<void> }>((resolve) =>
    server.listen(0, '127.0.0.1', () =>
      resolve({
        base: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
        dav,
        drive,
        state,
        close: async () => {
          server.closeAllConnections()
          await new Promise((r) => server.close(r))
        },
      }),
    ),
  )
}

export async function verifyNames(workDir: string) {
  // Ein Server, der zu jedem Namen „gibt es“ sagt, hält niemanden auf.
  assert.match(await freeName('Film.mp4', 5, async () => 1), /^Film \(\d{13}\)\.mp4$/)

  const server = await startServer()
  const { dav, drive, state } = server
  const bases = { SONDRA_DRIVE_API_BASE: process.env.SONDRA_DRIVE_API_BASE, SONDRA_DRIVE_UPLOAD_BASE: process.env.SONDRA_DRIVE_UPLOAD_BASE }
  process.env.SONDRA_DRIVE_API_BASE = `${server.base}/drive`
  process.env.SONDRA_DRIVE_UPLOAD_BASE = `${server.base}/upload`
  const videos = path.join(workDir, 'Namen')
  const engine = await createEngineServer({ dataDir: path.join(workDir, 'namen-daten'), port: 0 } as never)
  engine.scheduler.stop()
  const { store, worker } = engine

  const put = (name: string) => {
    fs.mkdirSync(path.dirname(path.join(videos, name)), { recursive: true })
    fs.writeFileSync(path.join(videos, name), OWN)
  }
  const sizeOf = (name: string) => fs.statSync(path.join(videos, name)).size
  const local = () =>
    Object.fromEntries(
      fs
        .readdirSync(videos, { recursive: true, encoding: 'utf8' })
        .filter((name) => fs.statSync(path.join(videos, name)).isFile())
        .sort()
        .map((name) => [name.replaceAll('\\', '/'), sizeOf(name)]),
    )
  /** Lädt alles auf einmal und wartet, bis nichts mehr läuft. */
  const load = async (...inputs: Record<string, unknown>[]) => {
    store.setQueue([], true)
    for (const input of inputs) worker.enqueueJob({ manualForce: true, ...input } as never)
    return settled()
  }
  const settled = async (): Promise<QueueJob[]> => {
    for (const end = Date.now() + 8000; Date.now() < end; await new Promise((r) => setTimeout(r, 20))) {
      if (store.getQueue().every((job) => !['queued', 'downloading', 'uploading'].includes(job.status))) return store.getQueue()
    }
    return assert.fail(`Zeit abgelaufen: ${store.getQueue().map((job) => job.status)}`)
  }
  const link = (size: number, title = 'urlaub') => ({ url: `${server.base}/media/${size}/${title}.mp4`, title })
  const episode = (size: number, more = {}) => ({ ...link(size, 'x'), title: 'Orion S01E01', seriesId: 'orion', seriesTitle: 'Orion', season: 1, episode: 1, ...more })
  const S1E1 = 'Orion/Staffel 1/Orion - S01E01.mp4'

  try {
    store.saveMerkliste([normalizeMerkItem({ id: 'orion', title: 'Orion', url: 'https://example.org/orion' })])
    store.saveConfig({ storageTarget: 'local_only', localDir: videos, minFreeLocalGb: 0, concurrency: 2, notifyOnComplete: false, notifyOnFailure: false })

    // Festplatte: zwei gleich benannte Downloads zur selben Zeit, und beide Namen gab es schon.
    put('urlaub.mp4')
    put(S1E1)
    await load(link(60_000), link(70_000))
    assert.equal(sizeOf('urlaub.mp4'), OWN.length)
    assert.deepEqual([sizeOf('urlaub (2).mp4'), sizeOf('urlaub (3).mp4')].sort(), [60_000, 70_000])
    // Derselbe Download noch einmal legt keine dritte Kopie an.
    await load(link(60_000))
    assert.equal(Object.keys(local()).length, 4)
    const [first] = await load(episode(60_000))
    assert.deepEqual([sizeOf(S1E1), first.localPath], [OWN.length, path.join(videos, 'Orion/Staffel 1/Orion - S01E01 (2).mp4')])
    // In besserer Sprache wird die geladene Folge ersetzt, die eigene Fassung bleibt.
    fs.rmSync(path.join(videos, S1E1))
    const upgrade = () => ({ isUpgrade: true, upgradeFromLocalPath: store.getEpisodeIndex().downloaded['orion::S1E1'].localPath })
    await load(episode(80_000, upgrade()))
    assert.deepEqual(Object.entries(local()).filter(([name]) => name.startsWith('Orion')), [[S1E1, 80_000]])
    await load(episode(90_000, upgrade()))
    assert.deepEqual(Object.entries(local()).filter(([name]) => name.startsWith('Orion')), [[S1E1, 90_000]])
    put(S1E1)
    await load(episode(80_000, upgrade()))
    assert.deepEqual(Object.entries(local()).filter(([name]) => name.startsWith('Orion')), [['Orion/Staffel 1/Orion - S01E01 (2).mp4', 80_000], [S1E1, OWN.length]])

    // Liegt der Zielordner auf einem anderen Laufwerk, wird kopiert; Halbes steht nie unter dem Namen.
    const realRename = fs.promises.rename
    const moves: string[] = []
    fs.promises.rename = async (from, to) => {
      moves.push(path.extname(String(from)))
      if (moves.length === 1) throw Object.assign(new Error('EXDEV: cross-device link not permitted'), { code: 'EXDEV' })
      return realRename(from, to)
    }
    await load(link(65_000, 'fern'))
    fs.promises.rename = realRename
    assert.deepEqual([moves, sizeOf('fern.mp4'), Object.keys(local()).filter((name) => name.endsWith('.part'))], [['.mp4', '.part'], 65_000, []])

    // WebDAV: dasselbe, und die halbe Datei eines abgebrochenen Uploads wird beim nächsten Mal ersetzt.
    store.saveConfig({ storageTarget: 'webdav_only', webdavUrl: `${server.base}/umgezogen`, webdavUsername: 'ich', webdavPassword: 'geheim' })
    dav.set('Sondra/Heruntergeladen/urlaub.mp4', OWN.length)
    const [far] = await load(link(60_000))
    assert.deepEqual([...dav], [['Sondra/Heruntergeladen/urlaub.mp4', OWN.length], ['Sondra/Heruntergeladen/urlaub (2).mp4', 60_000]])
    assert.deepEqual([state.lengths, state.loggedIn, placeOf(far)], [['60000'], [true], 'WebDAV/Sondra/Heruntergeladen/urlaub (2).mp4'])
    // Groß oder klein geschrieben ist unter Windows derselbe Name.
    await load(link(60_000, 'doppelt'), link(70_000, 'Doppelt'))
    const twice = [...dav].filter(([name]) => /doppelt/i.test(name))
    assert.deepEqual(twice.map(([name]) => path.posix.basename(name).toLowerCase()).sort(), ['doppelt (2).mp4', 'doppelt.mp4'])
    assert.deepEqual(twice.map(([, size]) => size).sort(), [60_000, 70_000])
    state.cutUpload = true
    const [cut] = await load(link(3_000_000, 'film'))
    assert.deepEqual([cut.status, placeOf(cut), dav.get('Sondra/Heruntergeladen/film.mp4')! < 3_000_000], ['retrying', null, true])
    assert.match(String(cut.error), /^Die Verbindung zum WebDAV-Server ist abgebrochen \(\w+\)\.$/)
    worker.retryJob(cut.id)
    await settled()
    assert.deepEqual([dav.get('Sondra/Heruntergeladen/film.mp4'), dav.has('Sondra/Heruntergeladen/film (2).mp4')], [3_000_000, false])
    // Ein großer Film geht Stück für Stück hinaus und liegt nie ganz im Arbeitsspeicher.
    const big = path.join(workDir, 'gross.mp4')
    fs.writeFileSync(big, '')
    fs.truncateSync(big, 200_000_000)
    let most = 0
    const onProgress = () => {
      most = Math.max(most, process.memoryUsage().arrayBuffers)
    }
    await uploadFileToWebdav({ url: `${server.base}/dav`, fileName: 'gross.mp4', localFilePath: big, onProgress })
    fs.rmSync(big)
    assert.equal(dav.get('Sondra/gross.mp4'), 200_000_000)
    assert.ok(most < 150_000_000, `${Math.round(most / 1e6)} MB im Arbeitsspeicher`)

    // Google Drive.
    await engine.driveAuth.setDirectRefreshToken({ refreshToken: 'r', accessToken: 'a', expiresIn: 86_400 })
    store.saveConfig({ storageTarget: 'drive_only' })
    drive.set('urlaub.mp4', 12_345)
    await load(link(60_000), link(70_000))
    assert.equal(drive.get('urlaub.mp4'), 12_345)
    assert.deepEqual([drive.get('urlaub (2).mp4'), drive.get('urlaub (3).mp4')].sort(), [60_000, 70_000])
    // Kommt eine Datei aus Drive nicht ganz an, zählt sie nicht als ausgelagert: Danach würde sie dort gelöscht.
    const half = path.join(videos, 'halb.mp4')
    await assert.rejects(engine.driveService.downloadFileToLocal({ id: 'halb', size: 99_999 }, half), /nicht vollständig/)
    assert.deepEqual(Object.keys(local()).filter((name) => name.startsWith('halb')), [])
  } finally {
    for (const [name, value] of Object.entries(bases)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    await engine.close()
    await server.close()
  }
}
