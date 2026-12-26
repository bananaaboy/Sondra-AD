/**
 * Warum etwas nicht geht: Der Download nennt den Grund, zählt ihn nicht als Fehlversuch und nimmt nie eine andere Folge;
 * antwortet eine Seite nicht, fragt nicht jede Folge einzeln; das Ergebnis einer Prüfung stimmt; und aus einem
 * Serienlink lassen sich Staffeln, Filme und Folgen auswählen – gegen eine kleine nachgebaute Seite.
 */
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { createEngineServer } from '../engine/httpServer.mjs'
import { normalizeMerkItem } from '../shared/merklisteMerge.mjs'
import { addedLine, canSwitchHoster, jobLine, orderJobs } from '../src/lib/jobs'
import { createLiveQueue } from '../src/lib/liveQueue'
import { conceal } from '../src/lib/locked'
import { checkWord } from '../src/lib/series'
import { amountOf, markQueued, picksOf, pickedIn, seasonTick, tickAll, tickEpisode, tickSeason } from '../src/lib/seriesOffer'
import type { QueueJob, SeasonOffer } from '../src/types'

const MINUTE = 60_000
const until = async (what: string, done: () => unknown, ms = 8000) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 20))) if (await done()) return
  assert.fail(`Zeit abgelaufen: ${what}`)
}

/**
 * „Orion“ hat zwei Staffeln und einen Film, „Vega“ eine Staffel. Die Seite ist noch die alte: Der Film steht nur unter
 * `/filme/`, und was sie nicht kennt, leitet sie auf die Serie um.
 */
function startSite() {
  const state = {
    answers: 'ok' as 'ok' | 'none' | 'blocked' | 'error',
    withoutStream: new Set<string>(),
    /** Diese Folgen gibt es auch auf Englisch, bei VOE. */
    english: new Set<string>(),
    /** Diese auch synchronisiert, aber der Hoster hat die Datei gelöscht. */
    dub: new Set<string>(),
    unknown: new Set<string>(),
    seasonDown: -1,
  }
  const media = crypto.randomBytes(60_000)
  media.write('\0\0\0\x18ftypisom', 0, 'latin1')
  const asked: string[] = []
  const series: Record<string, Record<number, number>> = { orion: { 1: 3, 2: 2, 0: 1 }, vega: { 1: 2 } }
  const address = (slug: string, season: number, episode?: number) =>
    season === 0 ? `/anime/${slug}/filme${episode ? `/film-${episode}` : ''}` : `/anime/${slug}/staffel-${season}${episode ? `/episode-${episode}` : ''}`

  const server = http.createServer((req, res) => {
    const { pathname } = new URL(String(req.url), 'http://site')
    const page = (html: string) => void res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(html)
    if (/^\/filemoon\/.*-1$/.test(pathname)) return void res.writeHead(404).end()
    if (pathname.startsWith('/filemoon/')) return page(`<script>file: "http://${req.headers.host}/media/${pathname.split('/').pop()}.mp4"</script>`)
    if (pathname.startsWith('/media/')) return void res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': media.length }).end(media)
    if (pathname.startsWith('/zu/')) return void res.writeHead(302, { Location: `/filemoon/${pathname.slice(4)}` }).end()

    asked.push(pathname)
    if (state.answers === 'none') return void req.socket.destroy()
    if (state.answers === 'blocked') return void res.writeHead(403).end('<title>DDoS-Guard</title>')
    if (state.answers === 'error') return void res.writeHead(502).end('Bad Gateway')
    const [, slug, rest = ''] = /^\/anime\/([a-z]+)(\/.*)?$/.exec(pathname) ?? []
    const seasons = series[slug]
    if (!seasons) return void res.writeHead(404).end()
    const season = rest === '' ? 1 : rest.startsWith('/filme') ? 0 : Number(/^\/staffel-(\d+)/.exec(rest)?.[1])
    const episode = Number(/\/(?:episode|film)-(\d+)$/.exec(rest)?.[1] ?? 0)
    if ((season === 0 && !rest.startsWith('/filme')) || !(season in seasons) || episode > seasons[season] || state.unknown.has(pathname)) {
      return void res.writeHead(302, { Location: `/anime/${slug}` }).end()
    }
    if (rest && !episode && state.seasonDown === season) return void res.writeHead(500).end()
    if (episode) {
      const stream = (language: number, hoster: string) => {
        const link = `/zu/${slug}-${season}-${episode}-${language}`
        return `<li class="episodeLink1" data-lang-key="${language}" data-link-target="${link}"><a href="${link}"><h4>${hoster}</h4></a></li>`
      }
      const streams = [...(state.english.has(pathname) ? [stream(2, 'VOE')] : []), ...(state.dub.has(pathname) ? [stream(1, 'VOE')] : []), ...(state.withoutStream.has(pathname) ? [] : [stream(3, 'Filemoon')])]
      return page(`<h1 itemprop="name"><span>${slug}</span></h1><ul>${streams.join('')}</ul>`)
    }
    const tabs = Object.keys(seasons).map((nr) => `<a href="${address(slug, Number(nr))}">${nr}</a>`)
    const rows = Array.from({ length: seasons[season] }, (_, i) => {
      const link = address(slug, season, i + 1)
      return `<tr data-episode-id="${i}"><td><a href="${link}">Folge ${i + 1}</a></td><td><a href="${link}"><strong>Titel ${i + 1}</strong></a></td></tr>`
    })
    return page(`<h1 itemprop="name"><span>${slug[0].toUpperCase()}${slug.slice(1)}</span></h1>${tabs.join('')}<table>${rows.join('')}</table>`)
  })
  return new Promise<{ base: string; state: typeof state; asked: string[]; close: () => Promise<void> }>((resolve) =>
    server.listen(0, '127.0.0.1', () =>
      resolve({
        base: `http://127.0.0.1:${(server.address() as { port: number }).port}/anime`,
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

/** Liest wie die Oberfläche mit, was der Motor meldet. */
function follow(url: string) {
  const live = createLiveQueue()
  let queue: QueueJob[] = []
  let rest = ''
  const line = http.get(`${url}api/ad/events`, (res) => {
    res.setEncoding('utf8').on('data', (chunk) => {
      const messages = (rest + chunk).split('\n\n')
      rest = messages.pop()!
      for (const message of messages) {
        const { id, event, data } = Object.fromEntries(message.split('\n').map((row) => [row.split(': ', 1)[0], row.slice(row.indexOf(': ') + 2)]))
        if (event === 'queue') queue = live.whole(queue, JSON.parse(data), Number(id))
        if (event === 'job') queue = live.step(queue, JSON.parse(data), Number(id))
      }
    })
  })
  line.on('error', () => undefined)
  return { queue: () => queue, rev: live.rev, close: () => line.destroy() }
}

/** Antworten und Meldungen überholen einander; am Ende steht trotzdem der neueste Stand da. */
function verifyLiveQueue() {
  const job = (id: string, progress = 0) => ({ id, progress }) as QueueJob
  const live = createLiveQueue()
  const shows = (queue: QueueJob[]) => queue.map(({ id, progress }) => `${id} ${progress}`).join(', ')
  let queue = live.whole([], [job('a')], 10)
  queue = live.step(queue, job('a', 50), 11)
  assert.equal(shows(live.whole(queue, [job('a', 40)], 10)), 'a 50', 'eine Antwort von vorher nimmt den neueren Schritt nicht zurück')
  queue = live.whole(queue, [job('a', 60), job('b')], 13)
  assert.equal(shows(live.step(queue, job('a', 55), 12)), 'a 60, b 0', 'ein verspäteter Schritt auch nicht')
  assert.equal(shows(live.whole(queue, [job('a', 50)], 11)), 'a 60, b 0', 'eine überholte Liste gilt nicht mehr')
  assert.equal(live.rev(), 13)
  // Nach einer Unterbrechung zählt ein neuer Motor vielleicht wieder von unten, und ein Schritt ist schneller als die Liste.
  live.restart()
  queue = live.step(queue, job('c', 90), 4)
  queue = live.whole(queue, [job('b', 100), job('c', 80)], 3)
  assert.deepEqual([shows(queue), live.rev()], ['b 100, c 90', 4])
}

/** Was die Oberfläche daraus macht, ohne sie zu öffnen. */
function verifyWords() {
  const job = (id: string, over: Partial<QueueJob>) => ({ id, url: 'https://aniworld.to/anime/orion/staffel-1/episode-1', attempts: 0, triedHosters: [] as string[], nextRetryAt: null, updatedAt: 0, ...over }) as QueueJob

  // Was die Seite nicht führt, ist kein Fehlversuch, und ein anderer Hoster hilft nur, wo es an den Hostern lag.
  assert.equal(jobLine(job('a', { status: 'failed', reason: 'not-there' }), 0), 'Nicht gefunden')
  assert.equal(jobLine(job('a', { status: 'failed', attempts: 1 }), 0), 'Dauerhaft fehlgeschlagen (1 Versuch)')
  assert.deepEqual(
    [{ triedHosters: ['VOE'] }, {}, { triedHosters: ['Direkt'], url: 'https://example.org/film.mp4' }].map((over) => canSwitchHoster(job('a', { status: 'retrying', ...over }))),
    [true, false, false],
  )
  // Eingereihtes steht in der Reihenfolge, in der es lädt; Wartendes nach dem nächsten Versuch; der Verlauf zuletzt.
  const mixed = [
    job('alt', { status: 'completed', updatedAt: 1 }),
    job('eins', { status: 'queued', updatedAt: 5 }),
    job('spät', { status: 'retrying', nextRetryAt: 90 }),
    job('zwei', { status: 'queued', updatedAt: 9 }),
    job('bald', { status: 'waiting_language', nextRetryAt: 10 }),
    job('neu', { status: 'cancelled', updatedAt: 2 }),
    job('läuft', { status: 'downloading' }),
    job('weg', { status: 'failed' }),
  ]
  assert.deepEqual(orderJobs(mixed).map(({ id }) => id), ['läuft', 'eins', 'zwei', 'bald', 'spät', 'weg', 'neu', 'alt'])

  assert.equal(addedLine({ count: 1 }), '1 Eintrag eingereiht.')
  assert.equal(addedLine({ count: 0 }), 'Steht schon in der Warteschlange.')
  assert.equal(addedLine({ count: 0, skipped: 12, already: 1 }), '12 sind schon geladen, 1 steht schon in der Warteschlange.')
  const down = 's.to antwortet gerade mit einem Fehler.'
  assert.equal(addedLine({ count: 3, unread: [{ season: 2, text: down }, { season: 0, text: down }] }), `3 Einträge eingereiht. Nicht eingereiht: Staffel 2 und Filme. ${down}`)
  assert.deepEqual(
    [[4, 2, 1], [4, 0, 0], [4, 0, 2], [0, 0, 1], [0, 0, 0]].map(([checkedSeries, totalQueued, missed]) =>
      checkWord({ checkedSeries, totalQueued, unread: Array.from({ length: missed }, () => ({ id: 'x', text: down })) }),
    ),
    ['2 neue Folgen', 'Alles aktuell', '2 nicht lesbar', 'Nicht lesbar', 'Nichts zu prüfen'],
  )

  // Ein Haken an der Staffel meint, was noch fehlt – fehlt nichts, noch einmal alles.
  const season = (states: (SeasonOffer['episodes'] & {})[number]['state'][] | null, number = 1): SeasonOffer => ({
    number,
    label: `Staffel ${number}`,
    count: states?.length ?? null,
    episodes: states && states.map((state, at) => ({ number: at + 1, name: `Titel ${at + 1}`, state })),
  })
  const first = season(['loaded', 'queued', null, 'watched', null])
  const whole = tickSeason(first, {})
  assert.deepEqual([pickedIn(first, whole), seasonTick(first, whole)], [[3, 4, 5], 'all'])
  assert.deepEqual(pickedIn(first, tickSeason(first, whole)), [])
  assert.deepEqual(pickedIn(season(['loaded', 'loaded']), { 1: 'all' }), [1, 2])
  const less = tickEpisode(first, whole, 4)
  assert.deepEqual([pickedIn(first, less), seasonTick(first, less)], [[3, 5], 'some'])
  // Mit der Umschalttaste alles dazwischen, in beide Richtungen, an wie ab.
  assert.deepEqual(pickedIn(first, tickEpisode(first, {}, 2, 4)), [2, 3, 4])
  assert.deepEqual(pickedIn(first, tickEpisode(first, whole, 5, 3)), [])
  // Eine Staffel, deren Folgen noch niemand gelesen hat, geht als Ganzes mit; wie viele es sind, weiß dann niemand.
  const unknown = season(null, 2)
  const picks = picksOf([first, unknown], { ...less, 2: 'all' })
  assert.deepEqual(picks, [{ season: 1, episodes: [{ number: 3, name: 'Titel 3' }, { number: 5, name: 'Titel 5' }] }, { season: 2, episodes: null }])
  assert.deepEqual([amountOf(picks), amountOf(picks.slice(0, 1))], [null, 2])
  // „Alles auswählen“ holt nicht noch einmal, was schon ganz da ist – außer es ist überall alles da.
  const done = season(['loaded', 'queued'], 3)
  assert.deepEqual([tickAll([first, unknown, done]), tickAll([done])], [{ 1: 'all', 2: 'all' }, { 3: 'all' }])
  // Ging nur ein Teil, steht der danach als eingereiht da.
  const after = markQueued([first, unknown], picks, [2])
  assert.deepEqual([after[0].episodes?.map(({ state }) => state), after[1]], [['loaded', 'queued', 'queued', 'watched', 'queued'], unknown])
  assert.deepEqual(markQueued([first], picks, [1]), [first])

  // Eine gesperrte Serie heißt auch in der Auswahl nicht beim Namen.
  // Auch dann nicht, wenn sie erst nach dem Aufklappen auf die Merkliste kam.
  const offer = { url: 'https://aniworld.to/anime/stream/orion', title: 'Orion', cover: 'x', seasons: [first] }
  for (const seriesId of ['orion', null]) {
    const locked = normalizeMerkItem({ id: 'orion', title: 'Orion', url: 'https://aniworld.to/anime/orion', extra: { locked: true } })
    const hidden = conceal({ merkItems: [locked], seriesOffer: { ...offer, seriesId } }, false)
    assert.equal(/Orion|Titel/.test(JSON.stringify({ ...hidden.seriesOffer, url: '' })), false)
  }
  conceal({ merkItems: [] }, false)
}

export async function verifyReasons(workDir: string) {
  verifyWords()
  verifyLiveQueue()
  const site = await startSite()
  const notes: string[] = []
  const localDir = path.join(workDir, 'gruende-geladen')
  const engine = await createEngineServer({
    dataDir: path.join(workDir, 'gruende'),
    port: 0,
    onNotify: ({ title, body }: { title: string; body: string }) => notes.push(`${title} | ${body}`),
  } as never)
  engine.scheduler.stop()
  const { store, scheduler, worker } = engine
  const screen = follow(engine.url)
  const call = async (route: string, body: unknown) => {
    const res = await fetch(`${engine.url}api/ad/${route}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    return { status: res.status, ...((await res.json()) as Record<string, any>) }
  }
  const jobAt = (address: string) => store.getQueue().find((job) => job.url === `${site.base}/${address}`)
  const settled = async (address: string) => {
    await until(`${address} ist entschieden`, () => !['queued', 'downloading', 'uploading'].includes(jobAt(address)?.status ?? 'queued'))
    return jobAt(address)!
  }
  /** Als wäre die Wartezeit um. */
  const again = async (address: string) => {
    store.patchQueueItem(jobAt(address)!.id, { nextRetryAt: 1 })
    await worker.pumpQueue()
    return settled(address)
  }
  const logged = (title: string) => store.getLogs(1000).filter((entry) => entry.title.startsWith(title)).length
  const files = () =>
    !fs.existsSync(localDir)
      ? []
      : fs
          .readdirSync(localDir, { recursive: true })
          .map((name) => String(name).split(path.sep).join('/'))
          .filter((name) => name.endsWith('.mp4'))
          .sort()
  const orion = (season: number, episode: number) => ({ title: 'Orion', seriesId: 'orion', seriesTitle: 'Orion', season, episode })

  try {
    store.saveConfig({ storageTarget: 'local_only', localDir, concurrency: 1, checkIntervalMinutes: 240, notifyOnFailure: true, notifyOnComplete: false })
    store.saveMerkliste([normalizeMerkItem({ id: 'orion', title: 'Orion', url: `${site.base}/orion`, season: 1, episode: 1 })])

    // Eine Folge, die es nicht gibt: Es kommt keine andere an ihrer Stelle, und Wiederholen hülfe nicht.
    await call('queue/add', { url: `${site.base}/orion/staffel-1/episode-9` })
    const missing = await settled('orion/staffel-1/episode-9')
    assert.deepEqual([missing.status, missing.reason, missing.attempts, files()], ['failed', 'not-there', 0, []])
    assert.match(String(missing.error), /kennt diese Folge unter dieser Nummer nicht/)
    assert.deepEqual([logged('Nicht gefunden: Orion'), notes.length, logged('Fehlversuch')], [1, 1, 0])
    assert.match(notes[0], /^Nicht gefunden: Orion S01E09 \| 127/)

    // Nennt die Seite selbst die Folge und streitet sie dann ab, gilt das erst beim dritten Mal; gemeldet wird einmal.
    site.state.unknown.add('/anime/orion/staffel-1/episode-3')
    worker.enqueueJob({ url: `${site.base}/orion/staffel-1/episode-3`, ...orion(1, 3) })
    assert.equal((await settled('orion/staffel-1/episode-3')).status, 'retrying')
    assert.equal((await again('orion/staffel-1/episode-3')).status, 'retrying')
    assert.equal((await again('orion/staffel-1/episode-3')).status, 'failed')
    assert.deepEqual([logged('Nicht gefunden: Orion'), notes.length], [3, 2])
    // Am nächsten Tag von selbst noch einmal, mit demselben Ergebnis: Das weiß man schon.
    store.setQueue(store.getQueue().map((job) => ({ ...job, updatedAt: job.updatedAt - 25 * 60 * MINUTE })), true)
    worker.enqueueJob({ url: `${site.base}/orion/staffel-1/episode-3`, ...orion(1, 3) })
    assert.equal((await settled('orion/staffel-1/episode-3')).status, 'failed')
    assert.deepEqual([logged('Nicht gefunden: Orion'), notes.length], [3, 2])
    site.state.unknown.clear()

    // Noch kein Stream: kein Fehlversuch, die Abstände wachsen, im Protokoll steht es einmal. Danach lädt sie.
    site.state.withoutStream.add('/anime/orion/staffel-2/episode-1')
    worker.enqueueJob({ url: `${site.base}/orion/staffel-2/episode-1`, ...orion(2, 1) })
    const waits = async (job: { nextRetryAt: number | null }) => Math.round((Number(job.nextRetryAt) - Date.now()) / MINUTE)
    const early = await settled('orion/staffel-2/episode-1')
    assert.deepEqual([early.status, early.reason, early.attempts, await waits(early)], ['retrying', 'no-hosters', 0, 30])
    assert.equal(await waits(await again('orion/staffel-2/episode-1')), 60)
    assert.deepEqual([logged('Noch kein Stream: Orion'), notes.length], [1, 2])
    site.state.withoutStream.clear()
    const loaded = await again('orion/staffel-2/episode-1')
    assert.deepEqual([loaded.status, loaded.reason, loaded.error], ['completed', null, null])
    assert.deepEqual(files(), ['Orion/Staffel 2/Orion - S02E01.mp4'])

    // Der Film steht auf der alten Seite unter einer anderen Adresse als auf der neuen.
    worker.enqueueJob({ url: `${site.base}/orion/staffel-0/episode-1`, ...orion(0, 1) })
    assert.equal((await settled('orion/staffel-0/episode-1')).status, 'completed')
    assert.ok(files().includes('Orion/Filme/Orion - Film 1.mp4'))

    // Fehlt die gewählte Sprache, entscheidet die eigene Reihenfolge und nicht, welcher Hoster zuerst käme.
    site.state.english.add('/anime/orion/staffel-2/episode-2')
    store.saveConfig({ language: 'ger_dub' })
    worker.enqueueJob({ url: `${site.base}/orion/staffel-2/episode-2`, ...orion(2, 2) })
    assert.equal((await settled('orion/staffel-2/episode-2')).status, 'completed')
    assert.equal(store.getEpisodeIndex().downloaded['orion::S2E2'].language, 'ger_sub')

    // Gibt kein Hoster die gewählte Fassung heraus, kommt ebenso die nächste.
    site.state.dub.add('/anime/vega/staffel-1/episode-1')
    worker.enqueueJob({ url: `${site.base}/vega/staffel-1/episode-1`, title: 'Vega', seriesId: 'vega', seriesTitle: 'Vega', season: 1, episode: 1 })
    assert.equal((await settled('vega/staffel-1/episode-1')).status, 'completed')
    assert.equal(store.getEpisodeIndex().downloaded['vega::S1E1'].language, 'ger_sub')

    // Warten ist eine Wahl. Wer sie trifft, kann eine Folge trotzdem gleich nehmen; wer sie zurücknimmt, wartet auf nichts mehr.
    store.saveConfig({ waitForPreferredLanguage: true, enabled: true })
    const vega = (episode: number) => ({ url: `${site.base}/vega/staffel-1/episode-${episode}`, title: 'Vega', seriesId: 'vega', seriesTitle: 'Vega', season: 1, episode })
    store.unmarkEpisode('vega', 1, 1)
    await call('history/clear', {})
    site.state.dub.clear()
    worker.enqueueJobs([vega(1), vega(2)])
    for (const nr of [1, 2]) assert.equal((await settled(`vega/staffel-1/episode-${nr}`)).status, 'waiting_language')
    await call('queue/retry', { id: jobAt('vega/staffel-1/episode-1')!.id })
    assert.equal((await settled('vega/staffel-1/episode-1')).status, 'waiting_language')
    await call('queue/retry', { id: jobAt('vega/staffel-1/episode-1')!.id, anyLanguage: true })
    assert.equal((await settled('vega/staffel-1/episode-1')).status, 'completed')
    assert.equal(jobAt('vega/staffel-1/episode-2')!.status, 'waiting_language')
    await call('config', { waitForPreferredLanguage: false })
    await until('die andere wartet nicht mehr', () => store.hasEpisode('vega', 1, 2))
    // Ein volles Speicherbudget hält auf, was von selbst kommt. Was jemand selbst ausgesucht hat, lädt.
    store.saveConfig({ language: 'auto', seriesOverrides: { vega: { maxStorageGb: 1e-5 } } })
    store.unmarkEpisode('vega', 1, 1)
    await call('history/clear', {})
    const { job: tight } = worker.enqueueJob(vega(1))
    await worker.pumpQueue()
    await new Promise((r) => setTimeout(r, 150))
    assert.equal(jobAt('vega/staffel-1/episode-1')!.status, 'queued')
    await call('queue/retry', { id: tight.id })
    assert.equal((await settled('vega/staffel-1/episode-1')).status, 'completed')
    store.saveConfig({ seriesOverrides: {} })

    // Die Seite antwortet nicht: Nach dem zweiten Mal fragt niemand mehr, und im Protokoll steht es einmal für alle.
    await call('history/clear', {})
    store.setQueue([], true)
    site.state.answers = 'none'
    site.asked.length = 0
    worker.enqueueJobs([1, 2, 3].map((episode) => ({ url: `${site.base}/orion/staffel-1/episode-${episode}`, ...orion(1, episode) })))
    for (const episode of [1, 2, 3]) assert.equal((await settled(`orion/staffel-1/episode-${episode}`)).reason, 'unreachable')
    const pages = new Set(site.asked)
    assert.deepEqual([...pages].filter((page) => page.includes('episode-3')), [])
    assert.deepEqual([logged('Seite nicht erreichbar: 127.0.0.1'), logged('Seite nicht erreichbar: Orion'), notes.length], [1, 0, 2])
    assert.ok(store.getQueue().every((job) => job.attempts === 0 && (Number(job.nextRetryAt) - Date.now()) / MINUTE <= 5))

    // Eine Prüfung sagt, dass sie nicht ging, statt „alles aktuell“; die nächste kommt bald und nicht erst in vier Stunden.
    store.updateMerkMeta({ lastCheckAt: 5 })
    const blind = await call('check-now', {})
    assert.deepEqual([blind.checkedSeries, blind.totalQueued, blind.unread.map((miss: any) => [miss.id, miss.reason])], [0, 0, [['orion', 'unreachable']]])
    assert.deepEqual([blind.merkMeta.lastCheckAt, blind.merkMeta.unread.orion.reason], [5, 'unreachable'])
    assert.ok(blind.merkMeta.nextCheckAt < Date.now() + 6 * MINUTE)
    assert.deepEqual([logged('Merkliste geprüft'), logged('Prüfung nicht möglich')], [0, 1])

    // Von selbst fragt eine Runde nicht jede Serie einer stummen Seite, und ins Protokoll kommt nichts Neues.
    const list = store.getMerkItems()
    store.saveMerkliste([...list, ...['vega', 'lyra', 'nova'].map((id) => normalizeMerkItem({ id, title: id, url: `${site.base}/${id}`, season: 1, episode: 1 }))])
    site.asked.length = 0
    const lines = store.getLogs(1000).length
    const round = await scheduler.runCheckCycle({ reason: 'scheduled' })
    assert.deepEqual([round.checkedSeries, round.unread.length, new Set(site.asked).size, store.getLogs(1000).length], [0, 4, 0, lines])
    assert.deepEqual([store.getMerkMeta().lastCheckAt, Object.keys(store.getMerkMeta().unread).length], [5, 4])
    store.saveMerkliste(list)

    // Ein Serienlink wartet dann in der Warteschlange – ohne als Staffel 1 Folge 1 zu zählen.
    await call('queue/cancel-all', {})
    await call('history/clear', {})
    const parked = await call('queue/add', { url: `${site.base}/orion/staffel-1` })
    assert.deepEqual([parked.count, parked.job.title], [1, 'Orion - Staffel 1'])
    assert.match(parked.note, /war nicht zu erreichen/)
    assert.deepEqual([(await settled('orion/staffel-1')).status, jobAt('orion/staffel-1')?.seriesId], ['retrying', null])

    // Sie antwortet wieder: Die Prüfung merkt es, weckt, was gewartet hat, und Folge 1 kommt wie alle anderen.
    site.state.answers = 'ok'
    const seeing = await call('check-now', { seriesId: 'orion' })
    assert.deepEqual([seeing.checkedSeries, seeing.unread, seeing.merkMeta.unread], [1, [], {}])
    await until('alle Folgen der ersten Staffel', () => [1, 2, 3].every((episode) => store.hasEpisode('orion', 1, episode)))
    await until('Auftrag für die Staffel aufgelöst', () => !jobAt('orion/staffel-1'))
    assert.equal(logged('Wieder da: 127.0.0.1'), 1)
    assert.equal(store.getQueue().filter((job) => job.season === 1 && job.episode === 1).length, 1)

    // Was die Seite nicht kennt, sagt sie sofort; darauf zu warten hätte keinen Sinn.
    const before = store.getQueue().length
    const wrong = await call('queue/add', { url: `${site.base}/orion/staffel-7` })
    assert.deepEqual([wrong.status, store.getQueue().length], [400, before])
    assert.match(wrong.error, /kennt diese Staffel nicht/)
    assert.match((await call('queue/look', { url: `${site.base}/orion/staffel-1/episode-1` })).error, /nicht die Adresse einer Serie/)

    // Ein Serienlink zum Auswählen: alle Staffeln und Filme, dazu, was davon schon da ist.
    await until('nichts lädt mehr', () => worker.getActiveCount() === 0 && !store.getQueue().some((job) => job.status === 'queued'))
    await call('history/clear', {})
    for (const rec of Object.values(store.getEpisodeIndex().downloaded) as { seriesId: string; season: number; episode: number }[]) store.unmarkEpisode(rec.seriesId, rec.season, rec.episode)
    store.markEpisodeDownloaded('orion', 1, 2, { fileName: 'da.mp4' })
    store.saveConfig({ enabled: false })
    const waiting = worker.enqueueJob({ url: `${site.base}/orion/staffel-1/episode-3`, ...orion(1, 3) })
    const { series, count: started } = await call('queue/add', { url: `${site.base}/orion`, choose: true })
    assert.equal(started, 0)
    assert.deepEqual([series.title, series.seriesId, series.season], ['Orion', 'orion', 1])
    assert.deepEqual(series.seasons.map((tab: any) => [tab.number, tab.label, tab.episodes?.length ?? null]), [[1, 'Staffel 1', 3], [2, 'Staffel 2', null], [0, 'Filme', null]])
    assert.deepEqual(series.seasons[0].episodes, [
      { number: 1, name: 'Titel 1', state: null },
      { number: 2, name: 'Titel 2', state: 'loaded' },
      { number: 3, name: 'Titel 3', state: 'queued' },
    ])
    assert.equal((await call('queue/look', { url: `${site.base}/vega` })).series.seriesId, null)
    const films = (await call('queue/look', { url: series.url, season: 0 })).series
    assert.deepEqual([films.season, films.seasons.find((tab: any) => tab.number === 0).episodes], [0, [{ number: 1, name: 'Titel 1', state: null }]])

    // Ganze Staffeln lassen liegen, was da ist; was schon wartet, startet jetzt. Eine unlesbare Staffel hält die anderen nicht auf.
    site.state.seasonDown = 2
    const picked = await call('queue/pick', { url: series.url, title: series.title, picks: [{ season: 1, episodes: null }, { season: 2, episodes: null }, { season: 0, episodes: null }] })
    assert.deepEqual([picked.count, picked.skipped, picked.already, picked.unread.map((miss: any) => miss.season)], [3, 1, 0, [2]])
    assert.equal(store.getQueue().find((job) => job.id === waiting.job.id)?.manualForce, true)
    await until('Auswahl geladen', () => [[1, 1], [1, 3], [0, 1]].every(([season, episode]) => store.hasEpisode('orion', season, episode)))
    assert.match((await call('queue/pick', { url: series.url, picks: [{ season: 2, episodes: null }] })).error, /antwortet gerade mit einem Fehler/)
    assert.match((await call('queue/pick', { url: series.url, picks: [] })).error, /mindestens eine Folge/)
    site.state.seasonDown = -1
    // Einzeln angekreuzt, lädt auch, was schon da ist.
    const second = { number: 2, name: 'Titel 2' }
    assert.equal((await call('queue/pick', { url: series.url, title: series.title, picks: [{ season: 1, episodes: [second, second] }] })).count, 1)
    assert.ok(store.getQueue().some((job) => job.title === 'Orion - S01E02 - Titel 2'))
    const whole = await call('queue/add', { url: `${site.base}/orion/staffel-1` })
    assert.deepEqual([whole.count + whole.already, whole.skipped >= 2], [3 - whole.skipped, true])
    // Eine Serie, die nicht auf der Merkliste steht, bekommt ihren Namen von der Seite.
    await call('queue/pick', { url: `${site.base}/vega`, title: 'Vega', picks: [{ season: 1, episodes: [{ number: 2 }] }] })
    await until('fremde Serie geladen', () => files().includes('Vega/Staffel 1/Vega - S01E02.mp4'))

    // Wer die ganze Zeit nur die Meldungen las, sieht am Ende dasselbe wie jemand, der gerade erst fragt.
    await until('alles fertig', () => !store.getQueue().some(({ status }) => ['queued', 'downloading', 'uploading'].includes(status)))
    const { queue, queueRev } = await (await fetch(`${engine.url}api/ad/bootstrap`)).json()
    await until('alle Meldungen da', () => screen.rev() === queueRev)
    assert.deepEqual(screen.queue(), queue)
  } finally {
    screen.close()
    await engine.close()
    await site.close()
  }
}
