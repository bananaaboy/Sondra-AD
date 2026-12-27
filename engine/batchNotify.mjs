/**
 * Eine Nachricht je Serie statt einer je Folge: Gesammelt wird, bis von der Serie nichts mehr lädt oder ansteht. Dann
 * steht in einer einzigen Meldung, was geladen ist, was nicht ging und was noch wartet. Bis dahin liegt es, wie alles
 * andere, verschlüsselt im Datenordner und übersteht so auch einen Neustart.
 */
const STATE_FILE = 'meldungen.json'
const MINUTE = 60_000
/** Kommt bald noch ein Versuch, gehört sein Ergebnis dazu – aber nicht länger als eine Stunde nach dem letzten. */
const RETRY_SOON = 30 * MINUTE
const RETRY_PATIENCE = 60 * MINUTE
/** Eine sehr lange Staffel, oder Downloads sind angehalten: Spätestens dann steht da, was bisher ist. */
const LONGEST = 12 * 60 * MINUTE

const keyOf = (job) => job.seriesId || job.seriesTitle || null
const isOpen = (job) => job.status === 'queued' || job.status === 'downloading' || job.status === 'uploading'
const isWaiting = (job) => job.status === 'retrying' || job.status === 'waiting_language'
const folgen = (count) => `${count} ${count === 1 ? 'Folge' : 'Folgen'}`
const pad = (number) => String(number).padStart(2, '0')

/** „S01E01–E12, E14 · S02E01 · Film 2“ */
export function episodeRanges(episodes) {
  const seasons = new Map()
  for (const { season, episode } of episodes) seasons.set(season, [...(seasons.get(season) ?? []), episode])
  return [...seasons]
    .sort(([a], [b]) => (a || Infinity) - (b || Infinity))
    .map(([season, numbers]) => {
      const runs = []
      for (const number of [...new Set(numbers)].sort((a, b) => a - b)) {
        const run = runs.at(-1)
        if (run && run[1] === number - 1) run[1] = number
        else runs.push([number, number])
      }
      if (season === 0) return `Film ${runs.map(([a, b]) => (a === b ? a : `${a}–${b}`)).join(', ')}`
      const shown = runs.slice(0, 6).map(([a, b]) => (a === b ? `E${pad(a)}` : `E${pad(a)}–E${pad(b)}`))
      return `S${pad(season)}${shown.join(', ')}${runs.length > 6 ? ' …' : ''}`
    })
    .join(' · ')
}

const sizeOf = (bytes) => {
  const gb = bytes / 1024 ** 3
  return gb >= 1 ? `${gb.toFixed(1).replace('.', ',')} GB` : `${Math.max(1, Math.round(bytes / 1024 ** 2))} MB`
}

/** Was in der Meldung steht. `jobs`: die Aufträge der Serie, die noch in der Warteschlange stehen. */
export function summarize({ title, since, results }, jobs, { notifyOnComplete, notifyOnFailure }) {
  const all = Object.values(results)
  const of = (kind) => all.filter((entry) => entry.kind === kind)
  const done = of('done')
  const better = of('better')
  const failed = of('failed')
  if (!((done.length + better.length > 0 && notifyOnComplete) || (failed.length > 0 && notifyOnFailure))) return null

  const waiting = jobs.filter(isWaiting)
  const open = jobs.filter(isOpen)
  const cancelled = jobs.filter((job) => job.status === 'cancelled' && job.updatedAt >= since)
  const level = failed.length === 0 ? 'info' : done.length + better.length > 0 ? 'warn' : 'error'
  const place = [...new Set([...done, ...better].map((entry) => entry.place))].join(' und ')

  if (all.length === 1 && waiting.length + open.length + cancelled.length === 0) {
    const [one] = all
    if (one.kind === 'done') return { title: `Folge bereit: ${title}`, body: `${one.tag} wurde automatisch in ${place} geladen.`, level }
    if (one.kind === 'better') return { title: `Bessere Sprache: ${title}`, body: `${one.tag} liegt jetzt in ${place} in der Sprache, die bei Ihnen weiter vorn steht.`, level }
    return { title: `${one.gone ? 'Nicht gefunden' : 'Download fehlgeschlagen'}: ${title} ${one.tag}`, body: one.why, level }
  }

  const total = all.length + waiting.length + open.length
  const loaded = done.length + better.length
  const head =
    loaded === 0
      ? `${folgen(failed.length)} fehlgeschlagen`
      : loaded === total
        ? done.length > 0
          ? `${folgen(loaded)} bereit`
          : `${folgen(loaded)} in besserer Sprache`
        : `${loaded} von ${folgen(total)} geladen`
  const whys = new Map()
  for (const entry of failed) whys.set(entry.why, [...(whys.get(entry.why) ?? []), entry])
  const bytes = done.reduce((sum, entry) => sum + (entry.bytes || 0), 0)
  const lines = [
    done.length > 0 && `Geladen: ${done.length} (${episodeRanges(done)})${bytes > 0 ? `, ${sizeOf(bytes)}` : ''} in ${place}`,
    better.length > 0 && `Jetzt in besserer Sprache: ${better.length} (${episodeRanges(better)})`,
    failed.length > 0 && `Fehlgeschlagen: ${failed.length} (${episodeRanges(failed)})`,
    ...[...whys].slice(0, 3).map(([why, entries]) => `${whys.size > 1 ? `${episodeRanges(entries)}: ` : ''}${why}`),
    waiting.length > 0 && `Wartet auf einen neuen Versuch: ${waiting.length} (${episodeRanges(waiting)})`,
    open.length > 0 && `Steht noch an: ${open.length}`,
    cancelled.length > 0 && `Abgebrochen: ${cancelled.length}`,
  ]
  return { title: `${title}: ${head}`, body: lines.filter(Boolean).join('\n'), level }
}

export function createBatchNotify({ store, send, tagOf }) {
  const groups = new Map(Object.entries(store.vault.readJson(STATE_FILE, null) ?? {}))
  const save = () => store.vault.writeJson(STATE_FILE, Object.fromEntries(groups))

  /** Ist von dieser Serie alles durch? */
  function isThrough(group, jobs, now) {
    // Eine zurückgestellte Uhr darf nichts ewig festhalten.
    if (group.since > now || now - group.since >= LONGEST) return true
    if (jobs.some(isOpen)) return false
    const soon = jobs.some((job) => job.status === 'retrying' && job.nextRetryAt && job.nextRetryAt - now <= RETRY_SOON)
    return !(soon && now - group.at < RETRY_PATIENCE)
  }

  return {
    /** Merkt sich, wie es einer Folge erging. `kind`: `done`, `better` (Sprache getauscht) oder `failed`. */
    note(job, result, now = Date.now()) {
      const key = keyOf(job)
      const season = job.season ?? 1
      const episode = job.episode ?? 1
      const group = groups.get(key) ?? { since: now, results: {} }
      group.title = job.seriesTitle || job.title
      group.at = now
      // Klappt es später doch noch, zählt nur das.
      group.results[`${season}:${episode}`] = { season, episode, tag: tagOf(season, episode), ...result }
      groups.set(key, group)
      save()
    },

    /** Verschickt, was durch ist; `all` auch den Rest, etwa bevor der PC ausgeht. */
    async settle({ all = false, now = Date.now() } = {}) {
      if (groups.size === 0) return
      const queue = store.getQueue()
      const ready = []
      for (const [key, group] of groups) {
        const jobs = queue.filter((job) => keyOf(job) === key)
        if (!all && !isThrough(group, jobs, now)) continue
        // Zuerst streichen: Zwei Downloads, die im selben Moment enden, sollen nicht zweimal melden.
        groups.delete(key)
        ready.push(summarize(group, jobs, store.getConfig()))
      }
      if (ready.length === 0) return
      save()
      for (const message of ready) if (message) await send(message.title, message.body, message.level)
    },
  }
}
