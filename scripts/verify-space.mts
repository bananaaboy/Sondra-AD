/**
 * Platz schaffen und Platz brauchen: Auf der Festplatte geht nur weg, was Sondra AD selbst geladen hat und nach den
 * Regeln weg darf. Und ist ein Ziel voll, warten die Downloads mit dem Grund, statt jede Folge umsonst zu laden.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { createEngineServer } from '../engine/httpServer.mjs'
import { noRoomReason } from '../engine/reasons.mjs'
import { normalizeMerkItem } from '../shared/merklisteMerge.mjs'
import { cleanupHead, cleanupNote } from '../src/lib/cleanup'
import { canSwitchHoster, jobLine } from '../src/lib/jobs'
import type { QueueJob } from '../src/types'

const MB = 1024 ** 2
const GB = 1024 ** 3
const MINUTE = 60_000

/** Videos zum Laden, dazu ein Google Drive und ein WebDAV-Server, denen der Platz ausgehen kann. */
function startServer() {
  const state = { driveFree: 100 * GB, driveRefuses: false, davFull: false, loads: 0, asks: 0 }
  const media = Buffer.alloc(60_000, 7)
  media.write('\0\0\0\x18ftypisom', 0, 'latin1')
  let nextId = 1
  const server = http.createServer(async (req, res) => {
    const { pathname } = new URL(String(req.url), 'http://server')
    const body: Buffer[] = []
    for await (const chunk of req) body.push(chunk)
    const json = (value: unknown, status = 200) => void res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value))
    if (pathname.startsWith('/media/')) {
      state.loads += 1
      return void res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': media.length }).end(media)
    }
    if (pathname.startsWith('/dav/')) return void res.writeHead(req.method === 'PUT' && state.davFull ? 507 : 201).end()
    if (pathname === '/drive/about') {
      state.asks += 1
      return json({ user: {}, storageQuota: { limit: String(1000 * GB), usage: String(1000 * GB - state.driveFree) } })
    }
    if (pathname.startsWith('/upload/')) {
      if (state.driveRefuses) return json({ error: { code: 403, errors: [{ reason: 'storageQuotaExceeded', message: "The user's Drive storage quota has been exceeded." }] } }, 403)
      return json({ id: `datei-${nextId++}`, name: 'Folge.mp4', size: String(media.length) })
    }
    return json(req.method === 'POST' ? { id: `ordner-${nextId++}` } : { files: [] })
  })
  return new Promise<{ base: string; state: typeof state; close: () => Promise<void> }>((resolve) =>
    server.listen(0, '127.0.0.1', () =>
      resolve({
        base: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
        state,
        close: async () => {
          server.closeAllConnections()
          await new Promise((r) => server.close(r))
        },
      }),
    ),
  )
}

/** Was „Speicher & Archiv“ dazu sagt. */
function verifyWords() {
  const plan = (drive: number, local: number, ...sizes: number[]) => ({
    neededDriveBytes: drive,
    neededLocalBytes: local,
    reclaimableBytes: sizes.reduce((sum, bytes) => sum + bytes, 0),
    candidates: sizes.map((sizeBytes, at) => ({ target: 'local' as const, reason: '', id: `${at}`, name: `${at}`, path: '', sizeBytes })),
  })
  const says = (...args: Parameters<typeof plan>) => `${cleanupHead(plan(...args))} | ${cleanupNote(plan(...args))}`
  assert.equal(says(0, 0), 'Es wird nichts gelöscht | Es ist genug Platz.')
  assert.equal(says(0, 3 * MB, 2 * MB, 2 * MB), 'Wird gelöscht: 2 Dateien, 4,0 MB | Damit ist wieder genug Platz.')
  assert.equal(says(0, 3 * GB, GB), 'Wird gelöscht: 1 Datei, 1,00 GB | Auf der Festplatte fehlen noch 2,00 GB. Mehr darf nach diesen Regeln nicht gelöscht werden.')
  assert.equal(says(GB, 3 * GB), 'Es wird nichts gelöscht | In Google Drive fehlen 1,00 GB, auf der Festplatte fehlen 3,00 GB. Nach diesen Regeln darf aber nichts gelöscht werden.')
  assert.equal(cleanupHead({ ...plan(0, MB, 2 * MB), deletedCount: 1, deletedBytes: 2 * MB }), 'Gelöscht: 1 Datei, 2,0 MB')
  assert.equal(cleanupHead({ ...plan(0, 0), deletedCount: 0 }), 'Nichts gelöscht')
  assert.equal(cleanupNote({ ...plan(0, MB, 2 * MB), deletedCount: 1, failedCount: 1 }), '1 Datei ließ sich nicht löschen. Warum, steht im Protokoll.')
}

export async function verifySpace(workDir: string) {
  verifyWords()
  assert.deepEqual(
    [
      Object.assign(new Error('write'), { code: 'ENOSPC' }),
      new Error('unable to write data: [Errno 28] No space left on device'),
      Object.assign(new Error('Google Drive Fehler (403)'), { code: 'quota' }),
      new Error('HTTP 503'),
    ].map(noRoomReason),
    ['disk-full', 'disk-full', 'drive-full', null],
  )

  const server = await startServer()
  const bases = { SONDRA_DRIVE_API_BASE: process.env.SONDRA_DRIVE_API_BASE, SONDRA_DRIVE_UPLOAD_BASE: process.env.SONDRA_DRIVE_UPLOAD_BASE }
  process.env.SONDRA_DRIVE_API_BASE = `${server.base}/drive`
  process.env.SONDRA_DRIVE_UPLOAD_BASE = `${server.base}/upload`

  // Die Festplatte ist so voll, wie die Prüfung es sagt, und die Uhr geht vor, statt dass jemand wartet.
  const [realStatfs, realNow] = [fs.promises.statfs, Date.now]
  let diskFree = [100 * GB]
  let later = 0
  fs.promises.statfs = (async () => ({ blocks: 1e12, bsize: 1, bavail: diskFree.length > 1 ? diskFree.shift() : diskFree[0] })) as never
  Date.now = () => realNow() + later

  const notes: string[] = []
  const videos = path.join(workDir, 'Eigene Videos')
  const engine = await createEngineServer({ dataDir: path.join(workDir, 'platz'), port: 0, onNotify: ({ title }: { title: string }) => notes.push(title) } as never)
  engine.scheduler.stop()
  const { store, scheduler, worker } = engine

  const files = () =>
    fs
      .readdirSync(videos, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name)
      .sort()
  const logged = (title: string) => store.getLogs(1000).filter((entry) => entry.title.startsWith(title))
  /** Legt eine Datei an, die so viele Tage alt ist. */
  const put = (name: string, days: number, dir = videos) => {
    const file = path.join(dir, name)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, Buffer.alloc(2 * MB))
    fs.utimesSync(file, realNow() / 1000 - days * 86_400, realNow() / 1000 - days * 86_400)
    return file
  }
  const episodeFile = (episode: number) => `Orion - S01E0${episode}.mp4`
  const jobOf = (episode: number) => store.getQueue().find((job) => job.episode === episode) as QueueJob
  const load = (...episodes: number[]) => {
    for (const episode of episodes) {
      worker.enqueueJob({ url: `${server.base}/media/${episode}.mp4`, title: `Orion S01E0${episode}`, seriesId: 'orion', seriesTitle: 'Orion', season: 1, episode })
    }
  }
  const settled = async (...episodes: number[]) => {
    for (const end = realNow() + 8000; realNow() < end; await new Promise((r) => setTimeout(r, 20))) {
      if (episodes.every((episode) => !['queued', 'downloading', 'uploading'].includes(jobOf(episode).status))) return episodes.map(jobOf)
    }
    return assert.fail(`Zeit abgelaufen: ${episodes.map((episode) => jobOf(episode).status)}`)
  }
  /** Eine Stunde später sind alle Wartezeiten um. */
  const anHourLater = async (...episodes: number[]) => {
    later += 60 * MINUTE
    await worker.pumpQueue()
    return settled(...episodes)
  }

  try {
    // Der Zielordner ist der eigene Videos-Ordner, und es ist nie genug Platz.
    store.saveConfig({ storageTarget: 'local_only', localDir: videos, minFreeLocalGb: 10_000_000, concurrency: 1, notifyOnComplete: false })
    store.saveMerkliste([normalizeMerkItem({ id: 'orion', title: 'Orion', url: 'https://example.org/orion', seasons: [{ number: 1, episodes: 9, watched: [1, 2, 3, 4] }] })])
    put('Hochzeit.mp4', 900)
    put('Orion/Staffel 1/Notizen.txt', 800)
    const old = path.join(workDir, 'Alter Zielordner')
    for (const episode of [1, 2, 3, 4, 5]) {
      const file = put(`Orion/Staffel 1/${episodeFile(episode)}`, 60 - episode)
      store.markEpisodeDownloaded('orion', 1, episode, { fileName: episodeFile(episode), sizeBytes: 2 * MB, localPath: file, ...(episode === 3 ? { driveFileId: 'in-drive' } : {}) })
    }
    store.markEpisodeDownloaded('orion', 1, 6, { sizeBytes: 2 * MB, localPath: put(episodeFile(6), 90, old) })
    // Folge 2 liegt inzwischen in einer eigenen Fassung da.
    fs.appendFileSync(path.join(videos, 'Orion/Staffel 1', episodeFile(2)), 'eigene Fassung')

    // Weg geht nur Gesehenes, das Sondra AD geladen hat; die letzte gesehene Folge bleibt liegen.
    const before = files()
    const wanted = [episodeFile(1), episodeFile(3)]
    const preview = await scheduler.runStorageCleanup({ dryRun: true })
    assert.deepEqual([preview.candidates.map((c) => c.name), preview.reclaimableBytes, files()], [wanted, 4 * MB, before])
    // Ist eine Datei gerade offen, bleibt sie liegen, und das steht auch da.
    const realRm = fs.rmSync
    fs.rmSync = () => assert.fail('EBUSY')
    const stuck = await scheduler.runStorageCleanup().finally(() => (fs.rmSync = realRm))
    assert.deepEqual([stuck.deletedCount, stuck.failedCount, stuck.candidates, logged('Löschen fehlgeschlagen').length, files()], [0, 2, [], 2, before])
    assert.ok(store.hasEpisode('orion', 1, 1))
    const first = await scheduler.runStorageCleanup()
    assert.deepEqual([first.deletedCount, first.failedCount, files()], [2, 0, before.filter((name) => !wanted.includes(name))])
    // Folge 3 gibt es noch in Drive, sie gilt weiter als geladen.
    assert.deepEqual([1, 2, 3, 4, 5].map((episode) => store.hasEpisode('orion', 1, episode)), [false, true, true, true, true])
    assert.equal(store.getEpisodeIndex().downloaded['orion::S1E3'].localPath, null)
    const [done] = logged('Speicher bereinigt')
    assert.deepEqual([done.title, done.message], ['Speicher bereinigt: 4,0 MB freigegeben', `Gelöscht: ${wanted.join(', ')}.`])
    // Dass es nicht reicht, steht einmal da und nicht alle Viertelstunde.
    await scheduler.runStorageCleanup()
    assert.equal(logged('Speicher knapp auf der Festplatte').length, 1)
    assert.match(logged('Speicher knapp')[0].message, /mindestens 10000000 GB.*Eigene Dateien und ungesehene Folgen bleiben liegen/)

    // Ohne Schutz gehen auch ungesehene – und kommen nicht gleich wieder. Fremdes bleibt immer, und auch, was ein Download
    // währenddessen an die Stelle einer alten Datei legt.
    const late = put('Orion/Staffel 2/Orion - S02E01.mp4', 1)
    store.markEpisodeDownloaded('orion', 2, 1, { sizeBytes: 2 * MB, localPath: late })
    store.saveConfig({ protectUnwatched: false })
    store.events.once('change', () => fs.writeFileSync(late, 'neuer Download'))
    await scheduler.runStorageCleanup()
    assert.deepEqual([files(), fs.readdirSync(old)], [['Hochzeit.mp4', 'Notizen.txt', episodeFile(2), 'Orion - S02E01.mp4'], [episodeFile(6)]])
    assert.ok(store.hasEpisode('orion', 2, 1))
    assert.deepEqual([4, 5].map((episode) => [store.hasEpisode('orion', 1, episode), store.isSkipped('orion', 1, episode)]), [[false, false], [false, true]])
    assert.match(logged('Speicher bereinigt')[0].message, /„Jetzt prüfen“/)

    // Volle Festplatte: Nichts wird geladen, jeder Download wartet mit dem Grund, gemeldet wird einmal.
    diskFree = [100 * MB]
    load(7, 8)
    for (const job of await settled(7, 8)) {
      assert.deepEqual([job.status, job.reason, job.attempts, canSwitchHoster(job)], ['retrying', 'disk-full', 0, false])
      assert.match(String(job.error), /^Auf der Festplatte ist nicht genug Platz\./)
      assert.match(jobLine(job, Date.now()), /^Neuer Versuch in \d Min\.$/)
    }
    assert.deepEqual([server.state.loads, logged('Kein Platz auf der Festplatte').length, notes], [0, 1, ['Kein Platz auf der Festplatte']])
    // Ist wieder Platz, geht es von selbst weiter.
    diskFree = [100 * GB]
    worker.roomMade()
    assert.deepEqual((await settled(7, 8)).map((job) => job.status), ['completed', 'completed'])
    // Geht er erst beim Laden aus, ist es derselbe Grund und kein Fehlversuch. (Gemessen wird für zwei Ordner.)
    diskFree = [100 * GB, 100 * GB, 10 * MB]
    store.setQueue([], true)
    worker.enqueueJob({ url: `${server.base}/kein-video.mp4`, title: 'Orion S01E09', seriesId: 'orion', seriesTitle: 'Orion', season: 1, episode: 9 })
    const [halfway] = await settled(9)
    assert.ok(halfway.startedAt)
    assert.deepEqual([halfway.reason, halfway.attempts, logged('Kein Platz auf der Festplatte').length], ['disk-full', 0, 2])
    diskFree = [100 * GB]
    // Bricht jemand einen Download ab oder beendet Sondra AD, während der Platz gemessen wird, beginnt er nicht trotzdem.
    store.saveConfig({ pauseOnLowSpace: true, minFreeLocalGb: 1 })
    const measure = fs.promises.statfs
    const loadsBefore = server.state.loads
    const after = []
    for (const act of [() => worker.cancelJob(jobOf(9).id), () => worker.finishActive()]) {
      store.setQueue([], true)
      fs.promises.statfs = ((dir: string) => {
        fs.promises.statfs = measure
        void act()
        return measure(dir)
      }) as never
      load(9)
      await new Promise((r) => setTimeout(r, 100))
      after.push(jobOf(9).status)
    }
    assert.deepEqual([after, server.state.loads], [['cancelled', 'queued'], loadsBefore])
    store.setQueue([], true)
    store.saveConfig({ pauseOnLowSpace: false })
    worker.resume()

    // Volles Google Drive: gefragt wird vor dem Laden, und nicht für jede Folge einzeln.
    await engine.driveAuth.setDirectRefreshToken({ refreshToken: 'r', accessToken: 'a', expiresIn: 86_400 })
    store.saveConfig({ storageTarget: 'drive_only', enabled: true })
    store.setQueue([], true)
    Object.assign(server.state, { loads: 0, asks: 0, driveFree: 50 * MB })
    load(1, 4, 5, 9)
    assert.deepEqual((await settled(1, 4, 5, 9)).map((job) => job.reason), Array(4).fill('drive-full'))
    assert.deepEqual([server.state.loads, server.state.asks, logged('Kein Platz in Google Drive').length], [0, 1, 1])
    // Passt die eine Datei nicht hinein, lädt sie erst wieder, wenn es für sie reicht.
    Object.assign(server.state, { driveFree: GB, driveRefuses: true })
    store.setQueue(store.getQueue().slice(0, 1), true)
    const [refused] = await anHourLater(1)
    assert.deepEqual([refused.reason, refused.totalBytes, server.state.loads], ['drive-full', 60_000, 1])
    assert.doesNotMatch(String(refused.error), /quota|403/)
    store.patchQueueItem(refused.id, { totalBytes: 2 * GB })
    assert.deepEqual([(await anHourLater(1))[0].reason, server.state.loads], ['drive-full', 1])
    Object.assign(server.state, { driveFree: 3 * GB, driveRefuses: false })
    assert.deepEqual([(await anHourLater(1))[0].status, server.state.loads], ['completed', 2])

    // Ein WebDAV-Server sagt es erst beim Ablegen.
    server.state.davFull = true
    store.saveConfig({ storageTarget: 'webdav_only', webdavUrl: `${server.base}/dav` })
    load(4)
    const [dav] = await settled(4)
    assert.deepEqual([dav.reason, dav.attempts], ['webdav-full', 0])
  } finally {
    fs.promises.statfs = realStatfs
    Date.now = realNow
    for (const [name, value] of Object.entries(bases)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    await engine.close()
    await server.close()
  }
}
