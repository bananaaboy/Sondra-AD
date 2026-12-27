/**
 * Automatik rund um neue Folgen: Staffeln aus dem Netz einsortieren, veraltete Links, Pausen,
 * eingebundene Release-Kalender, Nachsehen zur Erscheinungszeit, gesperrte Hoster, Abbrechen und
 * freie Plätze in der Warteschlange – gegen eine kleine nachgebaute AniWorld-Seite.
 */
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { createEngineServer } from '../engine/httpServer.mjs'
import { reachedCheck } from '../engine/releaseCalendar.mjs'
import { restAfterCheck } from '../engine/scheduler.mjs'
import { createStore } from '../engine/store.mjs'
import { todayYmd } from '../shared/calendarRules.mjs'
import { isEpisodeWatched, mergeOnlineSeasons, normalizeMerkItem } from '../shared/merklisteMerge.mjs'

const MINUTE = 60_000
const until = async (what: string, done: () => unknown, ms = 8000) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 25))) if (await done()) return
  assert.fail(`Zeit abgelaufen: ${what}`)
}

function verifyRules(workDir: string) {
  // Neue Staffeln kommen an ihren Platz, Filme bleiben zuletzt, und weniger Folgen werden es nie.
  const own = { season: 1, episode: 3, seasons: [{ number: 1, episodes: 12, watched: [1, 2], title: 'Anfang' }, { number: 0, episodes: 1, watched: [1] }] }
  const grown = mergeOnlineSeasons(own, [{ number: 1, episodes: 10 }, { number: 2, episodes: 4 }, { number: 3, episodes: null }, { number: 0, episodes: 2 }])
  assert.deepEqual(grown, {
    changed: true,
    seasons: [own.seasons[0], { number: 2, episodes: 4, watched: [] }, { number: 0, episodes: 2, watched: [1] }],
  })
  assert.equal(mergeOnlineSeasons({ ...own, seasons: grown.seasons }, [{ number: 1, episodes: 12 }, { number: 2, episodes: 4 }]).changed, false)
  // In Teile geteilt: Der letzte wächst, Titel und Bilder bleiben.
  const parts = { number: 1, episodes: 24, watched: [], parts: [{ episodes: 12, title: 'Cour 1' }, { episodes: 12, title: 'Cour 2', cover: 'sondra:lokal' }] }
  assert.deepEqual(mergeOnlineSeasons({ seasons: [parts] }, [{ number: 1, episodes: 26 }]).seasons, [
    { number: 1, episodes: 26, watched: [], parts: [{ episodes: 12, title: 'Cour 1' }, { episodes: 14, title: 'Cour 2', cover: 'sondra:lokal' }] },
  ])
  // Nur ein Stand und keine Staffeln: Was davor liegt, gilt weiter als gesehen.
  assert.deepEqual(mergeOnlineSeasons({ season: 2, episode: 4 }, [{ number: 1, episodes: 12 }, { number: 2, episodes: 8 }]).seasons, [
    { number: 1, episodes: 12, watched: [] },
    { number: 2, episodes: 8, watched: [1, 2, 3] },
  ])

  const at = Date.UTC(2026, 0, 5, 17, 0)
  assert.deepEqual([0.5, 1, 5, 6, 40, 119, 121, 181].map((min) => {
    const reached = reachedCheck(at, at + min * MINUTE)
    return reached === null ? null : (reached - at) / MINUTE
  }), [null, 1, 1, 6, 30, 60, 120, null])

  const day = new Date(2026, 5, 15, 12).getTime()
  const rests = (status: string, airing?: object) => restAfterCheck({ status, airing } as never, day) / (60 * MINUTE)
  assert.deepEqual([rests('watching'), rests('done'), rests('hiatus'), rests('upcoming', { from: '2026-07-01' })], [0, 6, 24, 24])
  assert.deepEqual([rests('hiatus', { returnDate: '2026-06-15' }), rests('watching', { until: '2026-06-01', returnDate: '2026-07-01' })], [0, 24])

  // Wer „Am Schauen“ überwacht, überwacht nach dem Update auch die drei neuen Status – einmalig.
  const dir = path.join(workDir, 'umzug')
  const statuses = (watchStatuses: string[], configVersion?: number) => {
    fs.rmSync(dir, { recursive: true, force: true })
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ watchStatuses, configVersion, tempDir: path.join(dir, 't') }))
    return createStore(dir).getConfig().watchStatuses
  }
  assert.deepEqual(statuses(['watching', 'later']), ['watching', 'later', 'ongoing', 'hiatus', 'upcoming'])
  assert.deepEqual(statuses(['later']), ['later'])
  assert.deepEqual(statuses(['watching'], 2), ['watching'])

  // Endlos auf die Wunschsprache zu warten war die Vorgabe und nicht jedermanns Wahl. Danach gilt, was jemand einstellt.
  const waits = (saved: object) => {
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ tempDir: path.join(dir, 't'), waitForPreferredLanguage: true, ...saved }))
    return createStore(dir).getConfig().waitForPreferredLanguage
  }
  assert.deepEqual([waits({}), waits({ configVersion: 2 }), waits({ configVersion: 3 })], [false, false, true])
}

/** Zwei Staffeln „Lyra“, dazu „Nova“ in der Pause. Die Seite kennt nur noch Adressen ohne `/stream/`. */
function startSite() {
  const state = { episodes: 2, guarded: false, slow: true, dub: false, calendar: {} as Record<string, unknown[]>, down: false }
  const media = crypto.randomBytes(200_000)
  media.write('\0\0\0\x18ftypisom', 0, 'latin1')
  const asked: string[] = []
  const server = http.createServer((req, res) => {
    const url = new URL(String(req.url), 'http://site')
    asked.push(url.pathname)
    const page = (html: string) => res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(html)
    if (state.down) return void res.writeHead(503).end()
    if (url.pathname === '/api/calendar') return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(state.calendar))
    if (url.pathname.startsWith('/anime/stream/')) return void res.writeHead(301, { Location: url.pathname.replace('/stream/', '/') }).end()
    const series = /^\/anime\/(lyra|nova)(?:\/staffel-(\d+)(?:\/episode-(\d+))?)?$/.exec(url.pathname)
    if (series) {
      const [, slug, season, episode] = series
      if (episode) {
        const link = state.guarded ? 'sperre' : `datei-${slug}-${season}-${episode}`
        return void page(`<h2 class="series-info-card__title"><a href="/anime/${slug}">${slug}</a></h2>
          <button class="link-box" data-link-id="1" data-play-url="/r?t=${link}" data-provider-name="Filemoon" data-track-key="ja+de" data-language-id="3"></button>
          ${state.dub ? `<button class="link-box" data-link-id="2" data-play-url="/r?t=${link}" data-provider-name="Filemoon" data-track-key="de" data-language-id="1"></button>` : ''}`)
      }
      const nr = Number(season ?? 1)
      const count = slug === 'lyra' && nr === 2 ? state.episodes : 3
      const rows = Array.from({ length: count }, (_, i) => `<a href="/anime/${slug}/staffel-${nr}/episode-${i + 1}">${i + 1}</a>`).join('')
      return void page(`<h1 class="series-hero__title">${slug}</h1><a href="/anime/${slug}/staffel-1">1</a>${slug === 'lyra' ? '<a href="/anime/lyra/staffel-2">2</a>' : ''}${rows}`)
    }
    if (url.pathname === '/r') {
      const token = String(url.searchParams.get('t'))
      if (token === 'sperre') return void page('<form id="player-prepare-form"><div class="cf-turnstile"></div></form>')
      return void res.writeHead(302, { Location: `/filemoon/${token}` }).end()
    }
    if (url.pathname.startsWith('/filemoon/')) return void page(`<script>file: "http://${req.headers.host}/media/${url.pathname.split('/').pop()}.mp4"</script>`)
    if (url.pathname.startsWith('/media/')) {
      res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': media.length })
      if (!state.slow || !url.pathname.includes('-2-1.')) return void res.end(media)
      // Eine Folge, die ewig lädt.
      return void res.write(media.subarray(0, 50_000))
    }
    res.writeHead(404).end()
  })
  return new Promise<{ base: string; state: typeof state; asked: string[]; close: () => Promise<void> }>((resolve) =>
    server.listen(0, '127.0.0.1', () =>
      resolve({
        base: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
        state,
        asked,
        close: async () => {
          server.closeAllConnections()
          await new Promise((r) => server.close(r))
        },
      }),
    ),
  )
}

export async function verifyReleases(workDir: string) {
  verifyRules(workDir)
  const site = await startSite()
  const dataDir = path.join(workDir, 'erscheint')
  const notes: string[] = []
  const engine = await createEngineServer({ dataDir, port: 0, onNotify: ({ title, body }: { title: string; body: string }) => notes.push(`${title} | ${body}`) } as never)
  engine.scheduler.stop()
  const { store, scheduler, worker } = engine
  const call = async (route: string, body?: unknown) => {
    const res = await fetch(`${engine.url}api/ad/${route}`, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {})
    return { status: res.status, ...((await res.json()) as Record<string, any>) }
  }
  const jobOf = (episode: number) => store.getQueue().find((j) => j.seriesId === 'lyra' && j.season === 2 && j.episode === episode)

  try {
    store.saveConfig({ storageTarget: 'local_only', localDir: path.join(workDir, 'geladen'), concurrency: 2, watchStatuses: ['watching', 'hiatus'] })
    store.saveMerkliste([
      normalizeMerkItem({ id: 'lyra', title: 'Lyra', url: `${site.base}/anime/stream/lyra`, season: 2, episode: 1, seasons: [{ number: 1, episodes: 3, watched: [1, 2, 3] }], extra: { locked: true } }),
      normalizeMerkItem({ id: 'nova', title: 'Nova', url: `${site.base}/anime/nova`, season: 1, episode: 1, status: 'hiatus', seasons: [{ number: 1, episodes: 3, watched: [1, 2, 3] }] }),
    ])

    // Erste Runde: Link umgezogen, neue Staffel einsortiert, beide Folgen eingereiht.
    const first = await scheduler.runCheckCycle({ reason: 'scheduled' })
    assert.deepEqual([first.checkedSeries, first.totalQueued], [2, 2])
    const lyra = () => store.getMerkItems().find((item) => item.id === 'lyra')
    assert.equal(lyra()?.url, `${site.base}/anime/lyra`)
    assert.deepEqual(lyra()?.seasons?.map((s) => [s.number, s.episodes]), [[1, 3], [2, 2]])
    assert.equal(jobOf(1)?.url, `${site.base}/anime/lyra/staffel-2/episode-1`)

    // Folge 1 lädt ewig, Folge 2 ist fertig: Der freie Platz geht sofort an die nächste.
    await until('Folge 2 fertig', () => jobOf(2)?.status === 'completed')
    worker.enqueueJob({ url: `${site.base}/anime/lyra/staffel-1/episode-1`, title: 'Lyra S01E01', seriesId: 'lyra', seriesTitle: 'Lyra', season: 1, episode: 1 })
    await until('dritte Folge neben der hängenden', () => store.hasEpisode('lyra', 1, 1))
    assert.equal(jobOf(1)?.status, 'downloading')
    // Solange noch eine Folge lädt, kommt keine Meldung.
    assert.deepEqual(notes, [])

    // Von Hand abgebrochen heißt abgebrochen, auch bei der nächsten Runde. „Jetzt prüfen“ holt sie zurück.
    worker.cancelJob(jobOf(1)!.id)
    await until('Abbruch', () => worker.getActiveCount() === 0)
    assert.equal(jobOf(1)?.status, 'cancelled')
    // Jetzt ist alles durch: eine Meldung für alle, und gesperrte Serien stehen darin nicht mit Namen.
    await until('eine Meldung', () => notes.length === 1)
    assert.match(notes[0], /^Gesperrte Serie: 2 Folgen bereit \| Geladen: 2 \(S01E01 · S02E02\), 1 MB in den Zielordner\nAbgebrochen: 1$/)
    site.asked.length = 0
    const second = await scheduler.runCheckCycle({ reason: 'scheduled' })
    // Nova macht Pause und kommt erst morgen wieder dran; von Lyra genügt die neueste Staffel.
    assert.deepEqual([second.checkedSeries, second.totalQueued], [1, 0])
    assert.deepEqual(site.asked, ['/anime/lyra', '/anime/lyra/staffel-2'])
    site.state.slow = false
    assert.equal((await call('check-now', { seriesId: 'lyra' })).totalQueued, 1)
    await until('Folge 1 doch noch', () => store.hasEpisode('lyra', 2, 1))
    assert.equal(store.getQueue().filter((j) => j.season === 2 && j.episode === 1).length, 1)

    // Kalender einbinden: ansehen, hinzufügen, Termine nach Merkliste gefiltert.
    const release = new Date(Date.now() - 2 * MINUTE)
    const time = release.toTimeString().slice(0, 5)
    const entry = (title: string, slug: string, episode: number) => ({ title, url: `/anime/${slug}/staffel-2/episode-${episode}`, season: 2, episode, time, language_id: 3, released: false })
    site.state.calendar = { [todayYmd(release)]: [entry('Lyra', 'lyra', 3), { ...entry('Lyra', 'lyra', 3), language_id: 2 }, entry('Fremd', 'fremd', 1)] }
    const { preview } = await call('releases/preview', { url: `${site.base}/animekalender` })
    assert.deepEqual([preview.label, preview.count], ['AniWorld', 3])
    assert.deepEqual(preview.series.map((s: any) => [s.title, s.onMerkliste]), [['Fremd', false], ['Lyra', true]])
    const saved = await call('releases/save', { feed: { url: preview.url, provider: preview.provider, label: preview.label, mode: 'merkliste' } })
    // Dieselbe Folge in zwei Sprachen ist ein Eintrag.
    assert.deepEqual(saved.releases.entries.map((e: any) => [e.seriesId, e.title, e.sub, e.time]), [['lyra', 'Lyra', 'S02E03 · Deutsch Sub, Englisch Sub', time]])
    assert.equal((await call('bootstrap')).releases.feeds.length, 1)
    assert.match((await call('releases/preview', { url: 'kein link' })).error, /Adresse/)

    // Eben erst geprüft: nichts zu tun. Danach je Stufe einmal, nicht bei jedem Takt.
    assert.deepEqual(await scheduler.runReleaseChecks(), [])
    assert.deepEqual(await scheduler.runReleaseChecks(Date.now() + 5 * MINUTE), ['lyra'])
    assert.deepEqual(await scheduler.runReleaseChecks(Date.now() + 5 * MINUTE), [])
    assert.equal(jobOf(3), undefined)
    site.state.episodes = 3
    site.state.guarded = true
    assert.deepEqual(await scheduler.runReleaseChecks(Date.now() + 15 * MINUTE), ['lyra'])

    // Alle Hoster verlangen eine Prüfung von Hand: klarer Grund, später von selbst weiter, kein Fehlversuch.
    await until('Grund steht da', () => jobOf(3)?.status === 'retrying')
    assert.match(String(jobOf(3)?.error), /Filemoon weist automatische Abrufe ab/)
    assert.equal(jobOf(3)?.attempts ?? 0, 0)
    assert.ok(Number(jobOf(3)?.nextRetryAt) > Date.now() + 25 * MINUTE)
    site.state.guarded = false
    // Die Folge ist gefunden: keine Prüfung mehr, dafür ein neuer Versuch für den wartenden Auftrag.
    const planned = jobOf(3)?.nextRetryAt
    assert.deepEqual(await scheduler.runReleaseChecks(Date.now() + 31 * MINUTE), [])
    assert.notEqual(jobOf(3)?.nextRetryAt, planned)
    store.patchQueueItem(jobOf(3)!.id, { nextRetryAt: Date.now() - 1 })
    await worker.pumpQueue()
    await until('Folge 3 geladen', () => store.hasEpisode('lyra', 2, 3))

    // Bessere Sprachfassung: Gemerkt ist die geladene, gefragt wird nur die Seite der Folge und jede einmal am Tag.
    const loaded = () => Object.values(store.getEpisodeIndex().downloaded as Record<string, any>).filter((rec) => rec.seriesId === 'lyra')
    assert.ok(loaded().every((rec) => rec.language === 'ger_sub'))
    store.saveConfig({ autoUpgradeLanguage: true, languagePriority: ['ger_dub', 'ger_sub'] })
    site.asked.length = 0
    assert.deepEqual(await scheduler.runLanguageUpgradeCheck(), { upgraded: 0 })
    const unseen = loaded().filter((rec) => !isEpisodeWatched(lyra(), rec.season, rec.episode)).length
    assert.equal(site.asked.length, unseen)
    assert.ok(site.asked.every((page) => /\/episode-\d+$/.test(page)))
    site.state.dub = true
    assert.deepEqual(await scheduler.runLanguageUpgradeCheck(), { upgraded: 0 })
    assert.equal(site.asked.length, unseen)
    // Nennt der Kalender den Termin der Fassung, kommt genau diese Folge sofort dran.
    site.state.calendar = { [todayYmd(release)]: [{ ...entry('Lyra', 'lyra', 3), language_id: 1 }] }
    await call('releases/refresh', {})
    await scheduler.runReleaseChecks(Date.now() + 65 * MINUTE)
    await until('Folge 3 auf Deutsch', () => loaded().some((rec) => rec.episode === 3 && rec.language === 'ger_dub'))
    assert.equal(loaded().filter((rec) => rec.language === 'ger_dub').length, 1)

    // Die gewünschte Sprache steht vorn, ob für alle, in der Merkliste oder als Regel: Was so geladen ist, ersetzt keine andere.
    const upgradeOf = async (episode: number) => {
      await scheduler.runLanguageUpgradeCheck({ only: new Set([store.episodeKey('lyra', 2, episode)]) })
      return store.getQueue().find((job) => job.isUpgrade && job.episode === episode && job.status === 'queued')?.language ?? null
    }
    const wish = (all: string, onList: string, rule?: string) => {
      store.saveConfig({ enabled: false, language: all, seriesOverrides: rule ? { lyra: { language: rule } } : {} })
      store.saveMerkliste(store.getMerkItems().map((item) => (item.id === 'lyra' ? { ...item, language: onList } : item)))
    }
    for (const places of [['ger_sub', 'auto'], ['auto', 'ger_sub'], ['ger_dub', 'ger_dub', 'ger_sub']] as const) {
      wish(...places)
      assert.equal(await upgradeOf(2), null)
    }
    assert.equal(await upgradeOf(3), 'ger_sub')
    wish('auto', 'auto')
    // Nicht getauscht wird, was gesehen ist, was jemand so ausgesucht hat, und was auf der Festplatte fehlt.
    const key2 = store.episodeKey('lyra', 2, 2)
    const { localPath } = store.getEpisodeIndex().downloaded[key2]
    const seasons = lyra().seasons
    store.saveMerkliste(store.getMerkItems().map((item) => (item.id === 'lyra' ? { ...item, seasons: [{ number: 2, watched: [2] }] } : item)))
    assert.equal(await upgradeOf(2), null)
    store.saveMerkliste(store.getMerkItems().map((item) => (item.id === 'lyra' ? { ...item, seasons } : item)))
    for (const [more, back] of [[{ languageChosen: true }, { languageChosen: false }], [{ localPath: `${localPath}.weg` }, { localPath }]]) {
      Object.assign(store.getEpisodeIndex().downloaded[key2], more)
      assert.equal(await upgradeOf(2), null)
      Object.assign(store.getEpisodeIndex().downloaded[key2], back)
    }
    assert.equal(await upgradeOf(2), 'ger_dub')
    // Wer am längsten nicht gefragt wurde, ist zuerst dran, auch nach einem Neustart.
    assert.ok(store.vault.readJson('sprachen.json', {})[key2] > 0)
    await call('queue/cancel-all', {})
    store.saveConfig({ enabled: true })

    // Eine von Hand eingereihte Folge einer Serie der Merkliste zählt dort mit; die Adresse der Serie allein nicht.
    const byHand = async (path: string) => (await call('queue/add', { url: `${site.base}/anime/${path}` })).job
    const added = await byHand('lyra/staffel-2/episode-9')
    assert.deepEqual([added.seriesId, added.title, added.season, added.episode], ['lyra', 'Lyra - S02E09', 2, 9])
    assert.equal((await byHand('fremd/staffel-1/episode-1')).seriesId, null)
    await call('queue/cancel-all', {})

    // Fällt die Quelle aus, bleiben die Termine stehen und der Grund wird genannt.
    site.state.down = true
    const broken = await call('releases/refresh', {})
    assert.match(broken.releases.feeds[0].error, /HTTP 503/)
    assert.equal(broken.releases.entries.length, 1)
    const gone = await call('releases/delete', { id: saved.feed.id })
    assert.deepEqual([gone.releases.feeds, gone.releases.entries], [[], []])
    assert.deepEqual(store.vault.readJson('release-kalender.json', null), {})
  } finally {
    await engine.close()
    await site.close()
  }
}
