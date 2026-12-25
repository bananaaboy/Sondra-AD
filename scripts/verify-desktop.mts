/**
 * Die Windows-App ohne Windows: das Logo als eigene Datei, Verknüpfungen, der Platz des Fensters, die Zeile neben der
 * Uhr, Fragen beim Beenden und vor Updates – und dass beim Beenden wirklich alles aufhört.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { createLeaving, tellAboutUpdate, WORK_EVENTS, workOf } from '../desktop/background.mjs'
import { renewShortcuts, shortcutFolders } from '../desktop/shortcuts.mjs'
import { setupUpdates } from '../desktop/updater.mjs'
import { createWindowMemory, placeWindow } from '../desktop/window.mjs'
import { createEngineServer } from '../engine/httpServer.mjs'
import { killTree } from '../engine/mediaTools.mjs'
import { normalizeMerkItem } from '../shared/merklisteMerge.mjs'
import { makeLogo } from './logo-ico.mjs'

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms))
const until = async (what: string, done: () => unknown, ms = 8000) => {
  for (const end = Date.now() + ms; Date.now() < end; await pause(25)) if (await done()) return
  assert.fail(`Zeit abgelaufen: ${what}`)
}

function verifyLogo() {
  const { name, bytes } = makeLogo()
  assert.match(name, /^sondra-ad-[0-9a-f]{8}\.ico$/)
  assert.equal(makeLogo().name, name, 'gleiches Bild, gleicher Name')
  const count = bytes.readUInt16LE(4)
  let end = 6 + count * 16
  const starts = new Map<number, number>()
  for (let i = 0; i < count; i += 1) {
    const at = 6 + i * 16
    assert.equal(bytes.readUInt32LE(at + 12), end)
    starts.set(bytes[at] || 256, end)
    end += bytes.readUInt32LE(at + 8)
  }
  assert.equal(end, bytes.length)
  for (const size of [16, 20, 24, 32, 40, 48, 64, 256]) assert.ok(starts.has(size), `Größe ${size} fehlt`)
  assert.equal(bytes.toString('latin1', starts.get(256)! + 1, starts.get(256)! + 4), 'PNG')
  // Auch in der kleinsten Größe sind Weiß und Bernstein klar zu sehen, nicht zu Grau verwischt.
  const small = Array.from({ length: 256 }, (_, i) => bytes.readUInt32LE(starts.get(16)! + 40 + i * 4))
  assert.ok(small.filter((colour) => colour === 0xffffffff).length > 15)
  assert.ok(small.filter((colour) => colour === 0xfff0a13c).length > 10)
}

async function verifyShortcuts(dir: string) {
  const env = { PUBLIC: 'C:\\Users\\Public', APPDATA: 'C:\\Users\\a\\AppData\\Roaming', ProgramData: 'C:\\ProgramData', ProgramFiles: 'C:\\Program Files' }
  assert.deepEqual(shortcutFolders('D:\\Schreibtisch', env).map((f) => f.folder), [
    'D:\\Schreibtisch',
    'C:\\Users\\Public\\Desktop',
    'C:\\Users\\a\\AppData\\Roaming\\Microsoft\\Internet Explorer\\Quick Launch',
    'C:\\Users\\a\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu',
    'C:\\ProgramData\\Microsoft\\Windows\\Start Menu',
  ])
  assert.deepEqual(shortcutFolders('D:\\Schreibtisch', {}), [{ folder: 'D:\\Schreibtisch', depth: 0 }])

  const exe = 'C:\\Program Files\\Sondra AD\\Sondra AD.exe'
  const logo = 'C:\\Program Files\\Sondra AD\\sondra-ad-1a2b3c4d.ico'
  const old = (icon: string, target = exe) => ({ target, icon, iconIndex: 0, appUserModelId: 'ch.lizge.sondra.ad' })
  const links = new Map<string, any>()
  const put = (file: string, link: unknown) => {
    const full = path.join(dir, file)
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, '')
    links.set(full, link)
    return full
  }
  const renewed = [
    put('desktop/Sondra AD.lnk', old(exe)),
    put('desktop/Meine Serien.LNK', old('%ProgramFiles%\\Sondra AD\\Sondra AD.exe', exe.toUpperCase())),
    put('leiste/User Pinned/TaskBar/Sondra AD.lnk', old('')),
    put('start/Programs/Sondra AD.lnk', old('C:\\Program Files\\Sondra AD\\sondra-ad-00000000.ico')),
  ]
  const untouched = [
    put('desktop/Eigenes Bild.lnk', old('C:\\Bilder\\meins.ico')),
    put('desktop/Schon neu.lnk', old(logo)),
    put('desktop/Sondra.lnk', old('', 'C:\\Program Files\\Sondra\\Sondra.exe')),
    put('desktop/Ordner/Tiefer.lnk', old(exe)),
    put('start/Kaputt.lnk', null),
    put('desktop/notizen.txt', old(exe)),
  ]
  const readOnly = put('start/Ohne Recht.lnk', old(exe))
  const before = new Map([...links].map(([file, link]) => [file, JSON.stringify(link)]))
  const shell = {
    readShortcutLink(file: string) {
      if (!links.get(file)) throw new Error('kaputt')
      return links.get(file)
    },
    writeShortcutLink(file: string, operation: string, change: object) {
      assert.equal(operation, 'update')
      if (file === readOnly) return false
      links.set(file, { ...links.get(file), ...change })
      return true
    },
  }
  const folders = [
    { folder: path.join(dir, 'desktop'), depth: 0 },
    { folder: path.join(dir, 'gibt es nicht'), depth: 4 },
    { folder: path.join(dir, 'leiste'), depth: 4 },
    { folder: path.join(dir, 'start'), depth: 4 },
  ]
  assert.deepEqual(await renewShortcuts({ folders, exe, logo, shell, env }), { renewed: 4, kept: 1 })
  for (const file of renewed) assert.equal(links.get(file).icon, logo, file)
  for (const file of renewed) assert.equal(links.get(file).appUserModelId, 'ch.lizge.sondra.ad')
  for (const file of untouched) assert.equal(JSON.stringify(links.get(file)), before.get(file), file)
  assert.deepEqual(await renewShortcuts({ folders, exe, logo, shell, env }), { renewed: 0, kept: 1 }, 'einmal genügt')
}

function verifyWindow(dir: string) {
  const main = { x: 0, y: 0, width: 1920, height: 1040 }
  const second = { x: 1920, y: 0, width: 1280, height: 984 }
  const size = { width: 1280, height: 860, minWidth: 360, minHeight: 520 }
  const last = { x: 2000, y: 40, width: 1000, height: 700 }
  assert.deepEqual(placeWindow({}, [main], size), { width: 1280, height: 860 })
  assert.deepEqual(placeWindow({ ...last, maximized: true }, [main, second], size), last)
  assert.deepEqual(placeWindow(last, [main], size), { width: 1000, height: 700 }, 'Bildschirm abgesteckt: mittig')
  assert.deepEqual(placeWindow({ x: 10, y: -12, width: 4000, height: 3000 }, [main], size), { x: 10, y: 0, width: 1920, height: 1040 })
  assert.deepEqual(placeWindow({ x: 10, y: 10, width: 'breit' }, [{ ...main, width: 1024, height: 560 }], size), { width: 1024, height: 560 })

  const file = path.join(dir, 'fenster.json')
  createWindowMemory(file).save({ x: 5 })
  const memory = createWindowMemory(file)
  memory.save({ toldAboutTray: true })
  assert.deepEqual(createWindowMemory(file).get(), { x: 5, toldAboutTray: true })
  for (const broken of ['{"x":', 'null', '7']) {
    fs.writeFileSync(file, broken)
    assert.deepEqual(createWindowMemory(file).get(), {})
  }
}

function verifyWork() {
  const items = [
    normalizeMerkItem({ id: 'a', title: 'Frieren', url: 'https://aniworld.to/anime/frieren' }),
    normalizeMerkItem({ id: 'b', title: 'Geheim', url: 'https://aniworld.to/anime/geheim', extra: { locked: true } }),
  ]
  const job = (seriesId: string | null, seriesTitle: string | null, progress: number, status = 'downloading') => ({
    seriesId, seriesTitle, title: seriesTitle ? `${seriesTitle} – Folge 5` : 'Mein Film', season: 2, episode: 5, progress, status,
  })
  const line = (...jobs: unknown[]) => workOf(jobs as never, items).line
  assert.deepEqual(workOf([], items), { loading: 0, waiting: 0, percent: -1, line: 'Bereit' })
  assert.equal(workOf([job('a', 'Frieren', 0, 'queued')] as never, items, false).line, 'Pausiert')
  assert.equal(line(job('a', 'Frieren', 41.6)), 'Lädt: Frieren S02E05 · 42 %')
  assert.equal(line(job('a', 'Frieren', 90, 'uploading')), 'Lädt hoch: Frieren S02E05 · 90 %')
  assert.equal(line(job(null, null, 5)), 'Lädt: Mein Film · 5 %')
  // Neben der Uhr sieht jeder mit: Gesperrte Serien bleiben ungenannt, auch wenn die Folge von Hand dazukam.
  assert.equal(line(job('b', 'Geheim', 10)), 'Lädt: Gesperrte Serie S02E05 · 10 %')
  assert.equal(line(job(null, 'Geheim', 10)), 'Lädt: Gesperrte Serie S02E05 · 10 %')
  assert.equal(line(job('a', 'Frieren', 20), job('b', 'Geheim', 54), job('a', 'Frieren', 0, 'queued')), 'Lädt 2 Folgen · 37 %')
  assert.equal(line(job('a', 'Frieren', 0, 'queued')), 'Eine Folge wartet')
  assert.equal(line(job('a', 'Frieren', 0, 'queued'), job('a', 'Frieren', 0, 'queued')), '2 Folgen warten')
}

/** Läuft Sondra AD nur neben der Uhr, meldet sich eine neue Fassung – aber jede nur einmal, auch nach einem Neustart. */
function verifyUpdateNews(dir: string) {
  const file = path.join(dir, 'neue-fassung.json')
  const told: string[] = []
  const say = (state: { status: string; next?: string }) =>
    tellAboutUpdate(state as never, createWindowMemory(file), (title: string, body: string) => told.push(`${title}: ${body}`))
  for (const status of ['checking', 'current', 'downloading', 'error']) say({ status, next: '1.2.0' })
  say({ status: 'ready' })
  assert.deepEqual(told, [])
  say({ status: 'ready', next: '1.2.0' })
  say({ status: 'ready', next: '1.2.0' })
  say({ status: 'available', next: '1.2.1' })
  assert.deepEqual(told, [
    'Sondra AD 1.2.0 ist da: Klicken Sie hier, um die neue Version zu installieren.',
    'Sondra AD 1.2.1 ist da: Klicken Sie hier, um die neue Version herunterzuladen.',
  ])
}

async function verifyLeaving() {
  const setup = ({ loading = 0, staysOpen = false, tray = true, answers = [] as number[] } = {}) => {
    const log: string[] = []
    const boxes: any[] = []
    let kept = {}
    const leaving = createLeaving({
      work: () => ({ loading, waiting: 0, percent: loading ? 40 : -1, line: loading ? 'Lädt: Frieren S02E05 · 40 %' : 'Bereit' }),
      staysOpen: () => staysOpen,
      canHide: () => tray,
      window: () => ({ isVisible: () => true, hide: () => log.push('versteckt') }),
      dialog: {
        showMessageBox: async (_window: unknown, box: unknown) => {
          boxes.push(box)
          await pause(1)
          return { response: answers.shift() }
        },
      },
      memory: { get: () => kept, save: (change: object) => (kept = { ...kept, ...change }) },
      notify: (title: string) => log.push(title),
      quit: () => log.push('beendet'),
    })
    const close = async () => {
      let stopped = false
      leaving.onClose({ preventDefault: () => (stopped = true) })
      await pause(5)
      return stopped
    }
    return { leaving, log, boxes, close }
  }

  // Schließen heißt „läuft weiter“; das sagt Sondra AD genau einmal.
  const stays = setup({ staysOpen: true, loading: 1 })
  assert.deepEqual([await stays.close(), await stays.close(), stays.boxes.length], [true, true, 0])
  assert.deepEqual(stays.log, ['versteckt', 'Sondra AD läuft weiter', 'versteckt'])
  // Ohne laufenden Download fragt niemand.
  const idle = setup()
  assert.deepEqual([await idle.close(), idle.boxes.length], [false, 0])
  await idle.leaving.leave()
  assert.deepEqual([idle.log, idle.boxes.length], [['beendet'], 0])
  assert.equal(await idle.close(), false)

  const busy = setup({ loading: 1, answers: [2, 0, 0, 1] })
  assert.deepEqual([await busy.close(), busy.log], [true, []])
  assert.deepEqual(busy.boxes[0].buttons, ['Im Hintergrund weiter laden', 'Beenden', 'Abbrechen'])
  assert.match(busy.boxes[0].detail, /Frieren S02E05 · 40 %[^]*beginnt beim nächsten Start von vorn/)
  await busy.close()
  assert.equal(busy.log.shift(), 'versteckt')
  await busy.leaving.leave()
  assert.ok(!busy.log.includes('beendet'))
  await Promise.all([busy.leaving.leave(), busy.leaving.leave()])
  assert.deepEqual([busy.log.at(-1), busy.boxes.length], ['beendet', 4], 'eine Frage auf einmal')
  assert.equal(await busy.close(), false, 'nach dem Beenden fragt niemand mehr')
  // Ohne Symbol neben der Uhr käme niemand zurück ins Fenster.
  const bare = setup({ loading: 2, staysOpen: true, tray: false, answers: [0, 1] })
  await bare.close()
  assert.deepEqual([bare.boxes[0].buttons, bare.boxes[0].message, bare.log], [['Weiter laden', 'Beenden'], 'Es laden noch 2 Folgen.', []])
  await bare.close()
  assert.deepEqual(bare.log, ['beendet'])

  const update = async (options: object, waiting = false) => {
    const answers: unknown[] = []
    for (const answer of [0, 1, 2]) answers.push(await setup({ ...options, answers: [answer] }).leaving.beforeUpdate('1.2.0', waiting))
    return answers
  }
  assert.deepEqual(await update({}), ['now', null, null])
  assert.deepEqual(await update({ loading: 1 }), ['later', 'now', null])
  assert.deepEqual(await update({ loading: 1 }, true), [null, 'now', 'never'])
}

async function verifyUpdates() {
  const log: string[] = []
  const handlers = new Map<string, () => any>()
  const answers: ('now' | 'later' | 'never' | null)[] = []
  const asked: boolean[] = []
  let finish = () => {}
  let fails = false
  const autoUpdater = Object.assign(new EventEmitter(), {
    quitAndInstall: () => {
      if (fails) throw new Error('kein Setup')
      log.push('installiert')
    },
    checkForUpdates: async () => {},
  })
  const updates = setupUpdates({
    autoUpdater,
    fetchImpl: fetch,
    log: () => {},
    ipcMain: { handle: (name: string, run: () => any) => handlers.set(name, run) },
    window: () => null,
    version: '1.1.1',
    enabled: true,
    beforeInstall: async (next: string, waiting: boolean) => {
      assert.equal(next, '1.2.0')
      asked.push(waiting)
      return answers.shift() ?? null
    },
    endWork: (when: string) => {
      log.push(when)
      return when === 'later' ? new Promise<void>((done) => (finish = done)) : Promise.resolve()
    },
    goOn: () => log.push('weiter'),
  } as never)
  const install = () => handlers.get('sondra-ad:update-install')!()
  const state = () => handlers.get('sondra-ad:update-state')!()

  assert.equal(await install(), false, 'noch nichts da')
  autoUpdater.emit('update-downloaded', { version: '1.2.0' })
  assert.equal(await install(), false)
  assert.deepEqual([asked, log, state().waiting], [[false], [], undefined])

  // Erst fertig laden – und dann doch nicht.
  answers.push('later', null, 'never')
  const first = install()
  await until('wartet auf den Download', () => state().waiting)
  await install()
  assert.equal(state().waiting, true, '„Weiter warten“ ändert nichts')
  await install()
  finish()
  assert.equal(await first, false)
  assert.deepEqual([asked.slice(1), log.splice(0), state().waiting], [[false, true, true], ['later', 'weiter'], false])

  // Erst fertig laden, dann doch sofort: Das Setup startet nur einmal.
  answers.push('later', 'now')
  const second = install()
  await until('wartet wieder', () => state().waiting)
  assert.equal(await install(), true)
  finish()
  assert.equal(await second, false)
  assert.deepEqual(log.splice(0), ['later', 'now', 'installiert'])

  // Klappt es nicht, lädt Sondra AD weiter und sagt, warum.
  answers.push('now')
  fails = true
  assert.equal(await install(), false)
  assert.deepEqual([log.splice(0), state().status, state().message], [['now', 'weiter'], 'error', 'kein Setup'])
  assert.equal(updates.getState().version, '1.1.1')
}

/** Beendet wird mitsamt allem, was ein Hilfsprogramm selbst gestartet hat. Unter Windows ist `yt-dlp.exe` nur ein Starter. */
async function verifyKill() {
  const alive = (pid: number) => {
    try {
      return process.kill(pid, 0)
    } catch {
      return false
    }
  }
  const sleeper = 'setInterval(() => {}, 1000)'
  const starter = `const inner = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(sleeper)}], { stdio: 'ignore' }); console.log(inner.pid); ${sleeper}`
  const child = spawn(process.execPath, ['-e', starter], { stdio: ['ignore', 'pipe', 'inherit'] })
  const inner = await new Promise<number>((resolve) => child.stdout.once('data', (line) => resolve(Number(line))))
  assert.ok(inner > 0 && alive(inner))
  killTree(child)
  await until('Starter beendet', () => child.exitCode !== null || child.signalCode !== null)
  if (process.platform === 'win32') await until('eigentliches Programm beendet', () => !alive(inner))
  else process.kill(inner)
}

async function verifyStop(dir: string) {
  const open = new Set<http.ServerResponse>()
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': 400_000 })
    res.write(Buffer.concat([Buffer.from('\0\0\0\x18ftypisom', 'latin1'), Buffer.alloc(100_000, 7)]))
    open.add(res)
    res.on('close', () => open.delete(res))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  const finishAll = () => open.forEach((res) => res.end(Buffer.alloc(400_000 - 100_012, 7)))

  const dataDir = path.join(dir, 'beenden')
  const tempDir = path.join(dataDir, 'staging')
  const leftovers = ['job-1766640000000-ab12', 'reparatur-1AbCdEfGhIjKlMnOpQrStUvWxYz', 'arch-1766640000000']
  const own = ['Urlaub', 'reparatur-Auto']
  for (const name of [...leftovers, ...own]) fs.mkdirSync(path.join(tempDir, name), { recursive: true })
  const start = () => createEngineServer({ dataDir, port: 0 } as never)
  let engine = await start()
  assert.deepEqual(fs.readdirSync(tempDir).sort(), own, 'nur die eigenen Reste sind weg')
  try {
    engine.scheduler.stop()
    engine.store.saveConfig({ storageTarget: 'local_only', localDir: path.join(dir, 'fertig'), concurrency: 1, activeHoursEnabled: false } as never)
    const add = async (episode: number) =>
      engine.worker.enqueueJob({ url: `${base}/film-${episode}.mp4`, title: `Film ${episode}`, seriesTitle: 'Film', season: 1, episode, manualForce: true } as never)
    const status = () => engine.store.getQueue().map((job: { status: string }) => job.status).sort().join(' ')

    // Vor einem Update: Die laufende Folge wird fertig, die nächste fängt erst nach `resume` an.
    await add(1)
    await until('erste Folge lädt', () => open.size > 0)
    await add(2)
    let done = false
    const finished = engine.worker.finishActive().then(() => (done = true))
    await pause(80)
    assert.deepEqual([done, status()], [false, 'downloading queued'])
    finishAll()
    await finished
    await pause(80)
    assert.deepEqual([status(), open.size], ['completed queued', 0])
    engine.worker.resume()
    await until('zweite Folge lädt', () => open.size > 0)

    // Beenden: hört sofort auf, bleibt aber in der Warteschlange und gilt nicht als abgebrochen.
    await engine.close()
    assert.equal(open.size, 0)
    const kept = JSON.parse(fs.readFileSync(path.join(dataDir, 'queue.json'), 'utf8')).find((job: { episode: number }) => job.episode === 2)
    assert.deepEqual([kept.status, kept.progress, kept.error ?? null], ['queued', 0, null])
    engine = await start()
    engine.scheduler.stop()
    // Die Zeile neben der Uhr und der Balken in der Taskleiste gehen jeden Schritt mit, auch den letzten.
    const lines = new Set<string>()
    let line = ''
    for (const event of WORK_EVENTS) engine.store.events.on(event, () => lines.add((line = workOf(engine.store.getQueue(), []).line)))
    void engine.worker.pumpQueue()
    await until('lädt nach dem Neustart weiter', () => open.size > 0)
    finishAll()
    await until('fertig', () => status() === 'completed completed')
    assert.deepEqual([[...lines][0], line], ['Lädt: Film S01E02 · 0 %', 'Bereit'])
  } finally {
    await engine.close()
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  }
}

export async function verifyDesktop(workDir: string) {
  const dir = path.join(workDir, 'desktop')
  fs.mkdirSync(dir, { recursive: true })
  verifyLogo()
  await verifyShortcuts(dir)
  verifyWindow(dir)
  verifyWork()
  verifyUpdateNews(dir)
  await verifyLeaving()
  await verifyUpdates()
  await verifyKill()
  await verifyStop(dir)
}
