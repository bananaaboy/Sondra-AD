/**
 * Der laufende Abgleich mit Sondra und der Prüftakt: Eine neue Serie kommt von selbst an und ist gleich dran, auch
 * mitten in einer Runde; nichts, was hängt, hält den Rest auf; die Sperre aus Sondra schützt die Listen auch hier; je
 * Serie kommt eine Meldung; und die Warteschlange steht still, während sie lädt.
 */
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { createAccountLock, isDriveSealed, listKey, sealList } from '../engine/accountLock.mjs'
import { createBatchNotify, episodeRanges, summarize } from '../engine/batchNotify.mjs'
import { formatEpisodeTag } from '../engine/downloaderWorker.mjs'
import { createEngineServer } from '../engine/httpServer.mjs'
import { normalizeMerkItem, readSharedMerkliste, sharedSqliteBytes } from '../shared/merklisteMerge.mjs'
import { orderJobs } from '../src/lib/jobs'
import type { QueueJob } from '../src/types'

const MINUTE = 60_000
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const until = async (what: string, done: () => unknown, ms = 8000) => {
  for (const end = Date.now() + ms; Date.now() < end; await pause(20)) if (await done()) return
  assert.fail(`Zeit abgelaufen: ${what}`)
}

/** Mit Sondra 1.3.15 selbst verschlossen (`toDrive`), je einmal mit PIN, Passwort und Muster. */
const FROM_SONDRA = [
  { secret: '2468', sealed: 'U29uZHJhRHJpdmUxAAAAAPTw9vabhkqysXnQy6B1TP5NqIVb2Oxc/8aa17h7jj025GZg+m7I7TNKgh42JbDtTp0TnS9jiuFdL2S2l2zy3esIxT8XcA==', lock: { v: 1, rounds: 600000, salt: 'afHaaiOUOuSm/O+fz+0MBQ==', wrapped: 'qxLUA+6X9NAns5T7D0b/ZcjX5KcRVhlam7YxrTuQiIlDsPCNhVgOzXmzj2L11d+x3jp9KaX5pqj01F9a', method: 'pin', digits: true, length: 4, kid: 'f4f0f6f69b864ab2' } },
  { secret: 'Grüße 12!', sealed: 'U29uZHJhRHJpdmUxAAAAANeINu5dop4TPW5IGYmM2UgE9jepWTXg06Tp7oVHbyB3BMJASgT37Oemqexz+Oe+VK3lqfXcyoq1dd/vp0fI24SIeGv85WIqED4E', lock: { v: 1, rounds: 600000, salt: 'GhMQBtzk3k5SfxUPGmjAXw==', wrapped: 'CjQCk/P8veTzEiK/NdUuCrkWYEGEqWHBjJ/9//Tub1/P2IFV6IdEk8qOUOgK6hzBYSWJ89nwLdgP3ZJY', method: 'password', kid: 'd78836ee5da29e13' } },
  { secret: '14789', sealed: 'U29uZHJhRHJpdmUxAAAAAOfOuIVHY9gZOpWOP2Jfe88ya4EYNLwKSp0jXn8YHY+GbU4pQ0NNFqkl86qiHgsJ4ZRPneEirYNGSsxBnMnUNPSuGO+kavx2HwQ=', lock: { v: 1, rounds: 600000, salt: '0ivVORH6tJIqZH/aQTp6pg==', wrapped: '77CmZw7xdNo6rjO3rxar0fbKR6ozCLnNFTeQbQlTi12pLO9fFDyqkVL4aLmQ0Qr07QDnJhEQ+o0THeQ9', method: 'pattern', digits: true, kid: 'e7ceb8854763d819' } },
]

async function verifyLock() {
  for (const { secret, sealed, lock } of FROM_SONDRA) {
    const files: Record<string, unknown> = {}
    const store = { vault: { readJson: (name: string) => files[name] ?? null, writeJson: (name: string, value: unknown) => void (files[name] = structuredClone(value)) }, events: { emit: () => undefined } }
    let record: unknown = { v: 1, at: 1, mode: 'pin', lock }
    const open = () => createAccountLock({ store, readRecord: async () => JSON.stringify(record) } as never)
    const account = open()
    const bytes = Buffer.from(sealed, 'base64')
    await assert.rejects(() => account.open(bytes), { code: 'sealed' })
    assert.deepEqual([await account.unlock('99999'), account.status()], [false, { shut: true, method: lock.method }])
    assert.equal(await account.unlock(secret), true)
    const { plain, by } = await account.open(bytes)
    assert.deepEqual([Buffer.from(plain).toString(), by, account.status().shut], [`Hallo aus Sondra: ${lock.method}`, lock.kid, false])
    // Gemerkt wird nur der Schlüssel der Listen, und der überlebt einen Neustart.
    assert.equal(JSON.stringify(files).includes(secret), false)
    const later = open()
    const again = await later.seal(Buffer.from('zurück'), by)
    assert.ok(isDriveSealed(again.bytes) && !again.bytes.includes('zurück'))
    assert.equal(Buffer.from((await later.open(again.bytes)).plain).toString(), 'zurück')
    // Verändert unterwegs: Das geht nicht auf.
    const broken = Buffer.from(again.bytes)
    broken[broken.length - 1] ^= 1
    await assert.rejects(() => later.open(broken), { code: 'sealed' })
    // Fällt die Sperre in Sondra weg, gehört es wieder lesbar nach Drive – und nur dann.
    assert.equal(await later.liesWrong(by), false)
    record = { v: 1, at: 2, mode: 'removed' }
    const without = open()
    assert.equal(await without.liesWrong(by), true)
    assert.equal((await without.seal(Buffer.from('offen'), by)).by, null)
  }
}

function verifyNotices() {
  assert.equal(episodeRanges([1, 2, 3, 5, 7, 8].map((episode) => ({ season: 1, episode })).concat([{ season: 0, episode: 1 }, { season: 2, episode: 1 }])), 'S01E01–E03, E05, E07–E08 · S02E01 · Film 1')

  const on = { notifyOnComplete: true, notifyOnFailure: true }
  const entry = (kind: string, episode: number, more = {}) => ({ kind, season: 1, episode, tag: formatEpisodeTag(1, episode), place: 'Google Drive', bytes: 300 * 1024 ** 2, ...more })
  const group = (...entries: ReturnType<typeof entry>[]) => ({ title: 'Frieren', since: 100, at: 100, results: Object.fromEntries(entries.map((one) => [one.episode, one])) })
  const job = (status: string, episode: number, more = {}) => ({ status, season: 1, episode, seriesId: 'f', updatedAt: 200, nextRetryAt: null, ...more })
  assert.deepEqual(summarize(group(entry('done', 5)), [], on), { title: 'Folge bereit: Frieren', body: 'S01E05 wurde automatisch in Google Drive geladen.', level: 'info' })
  assert.equal(summarize(group(entry('done', 1), entry('done', 2)), [job('completed', 1)], on)?.title, 'Frieren: 2 Folgen bereit')
  const mixed = summarize(
    group(...[1, 2, 3, 4].map((nr) => entry('done', nr)), entry('failed', 5, { why: 'Kein Hoster liefert.' }), entry('failed', 6, { why: 'Kein Hoster liefert.' })),
    [job('retrying', 7), job('cancelled', 8), job('cancelled', 9, { updatedAt: 50 })],
    on,
  )
  assert.deepEqual(mixed, {
    title: 'Frieren: 4 von 7 Folgen geladen',
    body: ['Geladen: 4 (S01E01–E04), 1,2 GB in Google Drive', 'Fehlgeschlagen: 2 (S01E05–E06)', 'Kein Hoster liefert.', 'Wartet auf einen neuen Versuch: 1 (S01E07)', 'Abgebrochen: 1'].join('\n'),
    level: 'warn',
  })
  // Was abgeschaltet ist, meldet sich nicht – steht aber dabei, wenn ohnehin eine Meldung kommt.
  assert.equal(summarize(group(entry('done', 1)), [], { ...on, notifyOnComplete: false }), null)
  assert.equal(summarize(group(entry('failed', 1, { why: 'x' })), [], { ...on, notifyOnFailure: false }), null)

  const files: Record<string, unknown> = {}
  let queue: unknown[] = []
  const sent: string[] = []
  const store = { vault: { readJson: (name: string) => files[name] ?? null, writeJson: (name: string, value: unknown) => void (files[name] = structuredClone(value)) }, getQueue: () => queue, getConfig: () => on }
  const make = () => createBatchNotify({ store, send: async (title: string) => void sent.push(title), tagOf: formatEpisodeTag } as never)
  return (async () => {
    const done = { kind: 'done', place: 'Google Drive', bytes: 1 }
    const of = (episode: number) => ({ seriesId: 'f', seriesTitle: 'Frieren', season: 1, episode, title: '' })
    let notices = make()
    queue = [job('downloading', 2)]
    notices.note(of(1), done, 0)
    await notices.settle({ now: MINUTE })
    assert.deepEqual(sent, [])
    // Ein baldiger Versuch gehört noch dazu, einer in Stunden nicht. Und ein Neustart verliert nichts.
    notices = make()
    queue = [job('retrying', 2, { nextRetryAt: 20 * MINUTE })]
    await notices.settle({ now: 2 * MINUTE })
    assert.deepEqual(sent, [])
    queue = [job('retrying', 2, { nextRetryAt: 600 * MINUTE })]
    await Promise.all([notices.settle({ now: 3 * MINUTE }), notices.settle({ now: 3 * MINUTE })])
    assert.deepEqual(sent, ['Frieren: 1 von 2 Folgen geladen'])
    assert.deepEqual(files['meldungen.json'], {})
    // Erst nicht, dann doch: Es zählt, wie es ausging. Und nach zwölf Stunden kommt der Zwischenstand.
    notices.note(of(3), { kind: 'failed', why: 'x' }, 0)
    notices.note(of(3), done, 1)
    queue = [job('downloading', 4)]
    await notices.settle({ now: 11 * 60 * MINUTE })
    assert.equal(sent.length, 1)
    await notices.settle({ now: 13 * 60 * MINUTE })
    assert.equal(sent[1], 'Frieren: 1 von 2 Folgen geladen')
  })()
}

/** Wer lädt, behält seinen Platz, egal wer eben Fortschritt gemeldet hat. */
function verifyOrder() {
  const jobs = ['a', 'b', 'c'].map((id, at) => ({ id, status: 'downloading', startedAt: 100 + at, updatedAt: 0 }) as unknown as QueueJob)
  const history = [{ id: 'x', status: 'completed', completedAt: 5, updatedAt: 99 }, { id: 'y', status: 'completed', completedAt: 9, updatedAt: 1 }] as unknown as QueueJob[]
  for (let step = 0; step < 12; step += 1) {
    const now = [...jobs, ...history].map((job, at) => (at === step % 3 ? { ...job, updatedAt: 1000 + step, status: step % 2 ? 'uploading' : 'downloading' } : job)) as QueueJob[]
    assert.equal(orderJobs(now).map(({ id }) => id).join(''), 'abcyx')
  }
}

/** Jede Serie hat eine Staffel; `slow` antwortet erst auf Zuruf. */
function startSite(seasons: Record<string, number>) {
  const asked: string[] = []
  const held: (() => void)[] = []
  const state = { slow: '', down: false }
  const media = crypto.randomBytes(60_000)
  media.write('\0\0\0\x18ftypisom', 0, 'latin1')
  const server = http.createServer((req, res) => {
    const { pathname } = new URL(String(req.url), 'http://site')
    const page = (html: string) => void res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(html)
    if (pathname.startsWith('/filemoon/')) return page(`<script>file: "http://${req.headers.host}/media/${pathname.split('/').pop()}.mp4"</script>`)
    if (pathname.startsWith('/media/')) return void res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': media.length }).end(media)
    if (pathname.startsWith('/zu/')) return void res.writeHead(302, { Location: `/filemoon/${pathname.slice(4)}` }).end()
    const [, slug, episode] = /^\/anime\/([a-z]+)(?:\/staffel-1(?:\/episode-(\d+))?)?$/.exec(pathname) ?? []
    asked.push(slug)
    if (state.down) return void req.socket.destroy()
    if (!(slug in seasons)) return void res.writeHead(404).end()
    const answer = () => {
      if (episode) return page(`<h1 itemprop="name"><span>${slug}</span></h1><ul><li class="episodeLink1" data-lang-key="3" data-link-target="/zu/${slug}-${episode}"><a href="/zu/${slug}-${episode}"><h4>Filemoon</h4></a></li></ul>`)
      const rows = Array.from({ length: seasons[slug] }, (_, i) => `<tr data-episode-id="${i}"><td><a href="/anime/${slug}/staffel-1/episode-${i + 1}">Folge ${i + 1}</a></td></tr>`)
      return page(`<h1 itemprop="name"><span>${slug}</span></h1><a href="/anime/${slug}/staffel-1">1</a><table>${rows.join('')}</table>`)
    }
    if (state.slow === slug) held.push(answer)
    else answer()
  })
  return new Promise<{ base: string; asked: string[]; state: typeof state; release: () => void; close: () => Promise<void> }>((resolve) =>
    server.listen(0, '127.0.0.1', () =>
      resolve({
        base: `http://127.0.0.1:${(server.address() as { port: number }).port}/anime`,
        asked,
        state,
        release: () => {
          state.slow = ''
          for (const answer of held.splice(0)) answer()
        },
        close: async () => {
          server.closeAllConnections()
          await new Promise((r) => server.close(r))
        },
      }),
    ),
  )
}

export async function verifyAbgleich(workDir: string, startDrive: () => Promise<any>) {
  await verifyLock()
  await verifyNotices()
  verifyOrder()

  const site = await startSite({ alpha: 2, beta: 3, gamma: 2, delta: 1, epsilon: 1 })
  const drive = await startDrive()
  const before = { api: process.env.SONDRA_DRIVE_API_BASE, upload: process.env.SONDRA_DRIVE_UPLOAD_BASE }
  process.env.SONDRA_DRIVE_API_BASE = `${drive.baseUrl}/drive/v3`
  process.env.SONDRA_DRIVE_UPLOAD_BASE = `${drive.baseUrl}/upload/drive/v3`
  const notes: string[] = []
  const dataDir = path.join(workDir, 'abgleich')
  const engine = await createEngineServer({ dataDir, port: 0, onNotify: ({ title, body }: { title: string; body: string }) => notes.push(`${title}\n${body}`) } as never)
  engine.scheduler.stop()
  const { store, scheduler, driveService, driveAuth } = engine
  const call = async (route: string, body: unknown) => {
    const res = await fetch(`${engine.url}api/ad/${route}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    return { status: res.status, ...((await res.json()) as Record<string, any>) }
  }
  const remote = () => [...drive.driveFiles.values()].find((file: any) => file.name === 'Sondra-Merkliste.sqlite' && !file.trashed)
  const series = (id: string, more = {}) => normalizeMerkItem({ id, title: id[0].toUpperCase() + id.slice(1), url: `${site.base}/${id}`, season: 1, episode: 1, updatedAt: Date.now(), ...more })
  /** Was Sondra auf einem anderen Gerät tut. */
  const inSondra = (change: (items: any[]) => any[], wrap = (bytes: Uint8Array) => bytes, unwrap = (bytes: Uint8Array) => bytes) => {
    const now = readSharedMerkliste(unwrap(new Uint8Array(remote().data)))!
    remote().data = Buffer.from(wrap(sharedSqliteBytes(change(now.items), now.removed, now.appState, now.otherTables)))
  }
  const logged = (title: string) => store.getLogs(1000).filter((entry) => entry.title.startsWith(title)).length
  const calm = () => until('nichts läuft', () => !scheduler.isChecking() && engine.worker.getActiveCount() === 0)

  try {
    store.saveConfig({ storageTarget: 'drive_only', tempDir: path.join(workDir, 'abgleich-temp'), concurrency: 2, checkIntervalMinutes: 240, notifyOnComplete: true, notifyOnFailure: true, registerInSondraDevices: false })
    await driveAuth.setDirectRefreshToken({ refreshToken: 'r', accessToken: 'a', expiresIn: 3600 } as never)
    store.saveMerkliste([series('alpha')])
    scheduler.start()
    await scheduler.tick()
    await until('Alpha geladen', () => store.hasEpisode('alpha', 1, 2))
    await until('eine Meldung für die Serie', () => notes.length === 1)
    assert.match(notes[0], /^Alpha: 2 Folgen bereit\nGeladen: 2 \(S01E01–E02\), 1 MB in Google Drive$/)
    await calm()

    // Ändert sich nichts, kostet der Blick nach Drive eine kleine Anfrage und schreibt nichts.
    drive.driveQueries.length = drive.driveReads.length = 0
    const stamp = remote().modifiedTime
    assert.deepEqual(await driveService.lookAtMerkliste(), { ok: true, same: true })
    assert.deepEqual([drive.driveQueries.length, drive.driveReads.length, remote().modifiedTime], [0, 0, stamp])

    // In Sondra kommt eine Serie dazu: Der nächste Takt holt sie, und nur sie wird geprüft.
    site.asked.length = 0
    inSondra((items) => [...items, series('beta')])
    await scheduler.tick()
    await until('Beta geladen', () => [1, 2, 3].every((nr) => store.hasEpisode('beta', 1, nr)))
    await calm()
    assert.deepEqual([site.asked.includes('alpha'), logged('Neue Serie aus Sondra: Beta')], [false, 1])
    await until('ihre Meldung', () => notes.length === 2)
    assert.match(notes[1], /^Beta: 3 Folgen bereit/)

    // Ein neues Titelbild ist kein Grund zu prüfen, ein anderer Stand schon.
    site.asked.length = 0
    inSondra((items) => items.map((item) => (item.id === 'beta' ? { ...item, cover: 'https://example.invalid/b.jpg', updatedAt: Date.now() + 10 } : item)))
    await driveService.lookAtMerkliste()
    await pause(80)
    assert.deepEqual(site.asked, [])
    inSondra((items) => items.map((item) => (item.id === 'beta' ? { ...item, seasons: [{ number: 1, episodes: 3, watched: [1, 2] }], updatedAt: Date.now() + 20 } : item)))
    await driveService.lookAtMerkliste()
    await until('Beta noch einmal geprüft', () => site.asked.includes('beta'))
    await calm()

    // Mitten in einer Runde: Die neue Serie ist als Nächste dran, nicht erst ganz am Ende.
    store.saveMerkliste([...store.getMerkItems(), series('gamma'), series('delta')])
    await driveService.pushMerkliste()
    site.asked.length = 0
    site.state.slow = 'alpha'
    const round = scheduler.runCheckCycle({ reason: 'manual' })
    await until('Runde hängt bei Alpha', () => site.asked.includes('alpha'))
    inSondra((items) => [...items, series('epsilon')])
    await driveService.lookAtMerkliste()
    site.release()
    assert.equal((await round).checkedSeries, 5)
    const first = (slug: string) => site.asked.indexOf(slug)
    assert.ok(first('epsilon') > 0 && first('epsilon') < first('gamma') && first('epsilon') < first('delta'), site.asked.join(' '))
    await until('alle geladen', () => store.hasEpisode('epsilon', 1, 1) && store.hasEpisode('gamma', 1, 2) && store.hasEpisode('delta', 1, 1))
    await calm()

    // Drive antwortet nicht: Nach ein paar Aussetzern steht der Grund da, geprüft wird trotzdem. Danach ist er wieder weg.
    process.env.SONDRA_DRIVE_API_BASE = 'http://127.0.0.1:9/drive/v3'
    for (let i = 0; i < 2; i += 1) await assert.rejects(() => driveService.lookAtMerkliste(), { code: 'offline' })
    assert.equal(store.getMerkMeta().syncProblem ?? null, null)
    for (let i = 0; i < 2; i += 1) await assert.rejects(() => driveService.lookAtMerkliste(), { code: 'offline' })
    assert.equal(store.getMerkMeta().syncProblem?.code, 'offline')
    assert.equal(logged('Serien nicht mit Google Drive abgeglichen'), 1)
    process.env.SONDRA_DRIVE_API_BASE = `${drive.baseUrl}/drive/v3`
    await driveService.lookAtMerkliste()
    assert.equal(store.getMerkMeta().syncProblem, null)

    // Antwortet eine Seite nicht, bleibt ihr neuer Versuch stehen, auch wenn dazwischen eine andere Serie gelingt.
    store.updateMerkMeta({ unread: { gamma: { reason: 'unreachable', text: 'x', at: Date.now() } }, nextCheckAt: 12_345 })
    inSondra((items) => items.map((item) => (item.id === 'beta' ? { ...item, episode: 3, updatedAt: Date.now() + 40 } : item)))
    await driveService.lookAtMerkliste()
    await calm()
    assert.equal(store.getMerkMeta().nextCheckAt, 12_345)
    // Eine zurückgestellte Uhr hält keine Runde auf.
    store.updateMerkMeta({ lastRoundAt: Date.now() + 90 * 24 * 60 * MINUTE, unread: {} })
    site.asked.length = 0
    await scheduler.tick()
    await until('Runde trotz falscher Uhr', () => site.asked.includes('gamma'))
    await calm()

    // Sperre in Sondra: Ab jetzt liegt alles verschlüsselt in Drive. Ohne sie liest und überschreibt Sondra AD nichts.
    const dataKey = crypto.randomBytes(32)
    const salt = crypto.randomBytes(16)
    const iv = crypto.randomBytes(12)
    const key = listKey(dataKey)
    const cipher = crypto.createCipheriv('aes-256-gcm', crypto.pbkdf2Sync('4711', salt, 100_000, 32, 'sha256'), iv)
    const wrapped = Buffer.concat([iv, cipher.update(dataKey), cipher.final(), cipher.getAuthTag()]).toString('base64')
    const record = (mode: string) => Buffer.from(JSON.stringify({ v: 1, at: Date.now(), mode, ...(mode === 'pin' ? { lock: { v: 1, rounds: 100_000, salt: salt.toString('base64'), wrapped, digits: true, method: 'pin', kid: key.id } } : {}) }))
    const lockFile = await driveService.putBytes(['Sperre'], 'Sondra-Sperre.json', record('pin'), { mime: 'application/json' })
    inSondra((items) => items.map((item) => (item.id === 'alpha' ? { ...item, rating: 4, updatedAt: Date.now() + 60 } : item)), (bytes) => sealList(key, bytes))
    const sealedBytes = Buffer.from(remote().data)
    await assert.rejects(() => driveService.lookAtMerkliste(), { code: 'sealed' })
    await call('merkliste/upsert', { id: 'delta', rating: 3, checkImmediately: false })
    assert.ok(remote().data.equals(sealedBytes), 'Was nicht aufgeht, wird nicht überschrieben')
    const { drive: shut } = (await (await fetch(`${engine.url}api/ad/bootstrap`)).json()) as any
    assert.deepEqual([shut?.accountLock, store.getMerkMeta().syncProblem?.code], [{ shut: true, method: 'pin' }, 'sealed'])

    assert.equal((await call('drive/unlock', { secret: '0000' })).status, 400)
    const opened = await call('drive/unlock', { secret: '4711' })
    assert.deepEqual([opened.status, opened.drive.accountLock.shut, opened.merkMeta.syncProblem], [200, false, null])
    assert.equal(store.getMerkItems().find((item) => item.id === 'alpha')?.rating, 4)
    assert.ok(isDriveSealed(remote().data), 'auch Sondra AD schreibt verschlüsselt zurück')
    await call('calendar/event', { event: { id: 'geheim', title: 'Geheimer Termin', date: '2026-12-01', repeat: 'none' } })
    await engine.sharedFiles.sync(['kalender'])
    const calendar = [...drive.driveFiles.values()].find((file: any) => file.name === 'Sondra-Kalender.json') as any
    assert.ok(isDriveSealed(calendar.data) && !calendar.data.includes('Geheimer'))
    // Auf der Festplatte steht davon nichts offen: weder die Eingabe noch ein Schlüssel noch eine Meldung.
    for (const name of fs.readdirSync(dataDir)) {
      const file = path.join(dataDir, name)
      if (!fs.statSync(file).isFile()) continue
      const bytes = fs.readFileSync(file)
      for (const secret of [key.key.toString('base64'), dataKey.toString('base64'), key.id, 'Geheimer Termin', 'Epsilon']) assert.ok(!bytes.includes(secret), `${name} liegt offen`)
    }

    // Ohne Sperre legt Sondra AD die Dateien wieder lesbar hin.
    drive.driveFiles.get(lockFile.id).data = record('removed')
    engine.driveService.accountLock.status()
    await engine.driveService.accountLock.liesWrong(null)
    inSondra((items) => items.map((item) => (item.id === 'alpha' ? { ...item, rating: 5, updatedAt: Date.now() + 80 } : item)), (bytes) => sealList(key, bytes), () => new Uint8Array(sharedSqliteBytes(store.getMerkItems(), store.getMerkRemoved(), store.getMerkAppState())))
    await driveService.lookAtMerkliste()
    assert.equal(isDriveSealed(remote().data), false)
    assert.equal(readSharedMerkliste(new Uint8Array(remote().data))?.items.find((item) => item.id === 'alpha')?.rating, 5)
  } finally {
    scheduler.stop()
    await engine.close()
    await drive.close()
    await site.close()
    process.env.SONDRA_DRIVE_API_BASE = before.api
    process.env.SONDRA_DRIVE_UPLOAD_BASE = before.upload
  }
}
