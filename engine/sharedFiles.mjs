/**
 * Kleine JSON-Dateien im Drive-Ordner „Sondra“, die alle Geräte desselben Kontos lesen,
 * zusammenführen und zurückschreiben – dieselben Dateien und Regeln wie in Sondra
 * (`src/lib/sharedRound.ts`):
 *
 *   Sondra/Kalender/Sondra-Kalender.json   eigene Termine des Kalenders
 *   Sondra/Wrapped/Sondra-Tagebuch.json    Tagebuch für den Jahresrückblick
 *
 * Eine Runde: lesen, zusammenführen, hier übernehmen, nur bei Unterschied zurückschreiben.
 * Liegt unter dem Namen etwas, das keine Sondra-Datei ist, wird es nie überschrieben.
 */

export class SharedUnreadable extends Error {
  constructor(file) {
    super(`In Google Drive liegt unter dem Namen „${file}“ eine Datei, die Sondra AD nicht lesen kann. Sie wird nicht überschrieben.`)
    this.name = 'SharedUnreadable'
  }
}

const canonical = (doc, value) => JSON.stringify(doc.merge(value, value))

export async function sharedRound(doc, io) {
  for (let attempt = 0; ; attempt += 1) {
    const found = await io.read(doc.path, doc.file)
    let remote = null
    if (found) {
      try {
        remote = doc.check(JSON.parse(found.text))
      } catch {
        remote = null
      }
      if (remote === null) throw new SharedUnreadable(doc.file)
    }
    const local = doc.local()
    const merged = remote === null ? doc.merge(local, local) : doc.merge(local, remote)
    const mergedKey = JSON.stringify(merged)
    const received = remote !== null && mergedKey !== canonical(doc, local)
    if (received) doc.apply(merged)
    const write = remote === null ? !doc.empty(merged) : mergedKey !== canonical(doc, remote) || ((await io.liesWrong?.(found.by)) ?? false)
    if (!write) return { received, wrote: false }
    // Hat ein anderes Gerät die Datei inzwischen geändert, beginnt die Runde von vorn.
    if (await io.write(doc.path, doc.file, mergedKey, found)) return { received, wrote: true }
    if (attempt >= 2) return { received, wrote: false }
  }
}

/* -- Tagebuch für Sondra Wrapped ------------------------------------------------------------ */

const KINDS = ['ep', 'ch', 'dl', 'pic']
const YEARS_KEPT = 3

function checkAct(raw) {
  if (!raw || typeof raw !== 'object') return null
  if (typeof raw.id !== 'string' || !raw.id || raw.id.length > 400) return null
  if (typeof raw.t !== 'number' || !Number.isFinite(raw.t) || !KINDS.includes(raw.k)) return null
  return {
    id: raw.id,
    t: raw.t,
    k: raw.k,
    ...(typeof raw.ref === 'string' ? { ref: raw.ref.slice(0, 400) } : {}),
    ...(typeof raw.s === 'string' ? { s: raw.s.replace(/[\x00-\x1f]/g, ' ').slice(0, 200) } : {}),
    ...(typeof raw.n === 'number' && Number.isFinite(raw.n) ? { n: raw.n } : {}),
  }
}

export function readJournalFile(raw) {
  if (!raw || typeof raw !== 'object') return null
  if (raw.v !== 1 || (raw.kind !== undefined && raw.kind !== 'sondra-tagebuch') || !raw.years || typeof raw.years !== 'object') return null
  const years = {}
  for (const [year, list] of Object.entries(raw.years)) {
    if (!/^\d{4}$/.test(year) || !Array.isArray(list)) continue
    years[year] = list.map(checkAct).filter(Boolean)
  }
  return {
    v: 1,
    since: typeof raw.since === 'number' && Number.isFinite(raw.since) ? raw.since : Date.now(),
    ...(typeof raw.cleared === 'number' && Number.isFinite(raw.cleared) ? { cleared: raw.cleared } : {}),
    years,
  }
}

/** Zwei Tagebücher als eines: jeder Eintrag einmal, nichts von vor dem letzten „Löschen“, die neuesten drei Jahre. */
export function mergeJournals(a, b) {
  const cleared = Math.max(a.cleared ?? 0, b.cleared ?? 0)
  const years = {}
  for (const year of new Set([...Object.keys(a.years), ...Object.keys(b.years)])) {
    const byId = new Map()
    for (const act of [...(a.years[year] ?? []), ...(b.years[year] ?? [])]) {
      if (cleared && act.t <= cleared) continue
      const had = byId.get(act.id)
      if (!had || act.t < had.t) byId.set(act.id, act)
    }
    if (byId.size) years[year] = [...byId.values()].sort((x, y) => x.t - y.t || (x.id < y.id ? -1 : 1))
  }
  for (const year of Object.keys(years).sort().slice(0, -YEARS_KEPT)) delete years[year]
  const since = cleared ? Math.max(cleared, Math.min(a.since, b.since)) : Math.min(a.since, b.since)
  return { v: 1, since, ...(cleared ? { cleared } : {}), years }
}

/**
 * Sondra AD schreibt nur eigene Downloads ins Tagebuch (`dl:ad:<Auftrag>`) und behält vom
 * gemeinsamen Tagebuch nichts zurück: Was die anderen Geräte notiert haben, bleibt in Drive.
 */
export function createDownloadJournal({ store }) {
  const own = () => {
    const years = {}
    for (const act of store.getDownloadActs()) (years[String(new Date(act.t).getFullYear())] ??= []).push(act)
    return { v: 1, since: Date.now(), years }
  }
  return {
    path: ['Wrapped'],
    file: 'Sondra-Tagebuch.json',
    local: own,
    check: readJournalFile,
    merge: mergeJournals,
    apply: (journal) => store.dropDownloadActsBefore(journal.cleared ?? 0),
    empty: (journal) => Object.values(journal.years).every((acts) => acts.length === 0),
  }
}

/* -- Runden --------------------------------------------------------------------------------- */

export function createSharedFiles({ store, driveAuth, driveService, calendarStore }) {
  const docs = {
    kalender: { doc: calendarStore.sharedDoc, title: 'Kalender', allowed: () => true },
    tagebuch: {
      doc: createDownloadJournal({ store }),
      title: 'Jahresrückblick',
      allowed: () => store.getConfig().countInWrapped !== false && store.getDownloadActs().length > 0,
    },
  }
  const io = { read: driveService.readSharedFile, write: driveService.writeSharedFile, liesWrong: driveService.accountLock?.liesWrong }
  const problems = {}
  const wanted = new Set()
  const timers = {}
  let running = null

  async function drain() {
    while (wanted.size > 0) {
      const id = wanted.values().next().value
      wanted.delete(id)
      const { doc, title, allowed } = docs[id]
      if (!driveAuth.isConnected() || !allowed()) continue
      try {
        await sharedRound(doc, io)
        problems[id] = null
      } catch (err) {
        const text = String(err?.message ?? err)
        // Dieselbe Störung nur einmal melden, nicht alle fünf Minuten.
        if (problems[id] !== text && err?.code !== 'offline' && err?.code !== 'sealed') {
          store.addLog({ category: 'sync', level: 'warn', title: `${title} nicht abgeglichen`, message: text })
        }
        problems[id] = text
      }
    }
  }

  function sync(ids = Object.keys(docs)) {
    for (const id of ids) {
      clearTimeout(timers[id])
      wanted.add(id)
    }
    if (!running) running = drain().finally(() => (running = null))
    return running
  }

  function soon(id, wait = 2500) {
    if (!driveAuth.isConnected()) return
    clearTimeout(timers[id])
    timers[id] = setTimeout(() => void sync([id]), wait)
    timers[id].unref?.()
  }

  const onChange = (change) => {
    if (change?.type === 'calendar' && change.own) soon('kalender')
    if (change?.type === 'download-act') soon('tagebuch', 20_000)
  }
  store.events.on('change', onChange)

  return {
    sync,
    stop: () => {
      store.events.off('change', onChange)
      for (const timer of Object.values(timers)) clearTimeout(timer)
    },
  }
}
