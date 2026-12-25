/**
 * Sondra AD ohne Fenster: eine Zeile dazu, was gerade läuft – neben der Uhr, im Menü und in Fragen –, und was beim
 * Schließen, beim Beenden und vor einem Update passiert. Läuft gerade ein Download, bricht ihn niemand aus Versehen ab.
 *
 * Electrons Teile kommen von außen; darum prüft `scripts/verify-desktop.mts` alles ohne Desktop.
 */
import { formatEpisodeTag } from '../engine/downloaderWorker.mjs'
import { LOCKED_NAME, isLocked, maskLocked } from '../shared/merklisteMerge.mjs'

const short = (text, length) => (text.length > length ? `${text.slice(0, length - 1).trimEnd()}…` : text)

/** Neben der Uhr und in Fragen sieht jeder mit: Gesperrte Serien bleiben ungenannt. */
function nameOf(job, items) {
  const locked = items.some((item) => item.id === job.seriesId && isLocked(item))
  const series = locked ? LOCKED_NAME : maskLocked(job.seriesTitle || '', items)
  return series ? `${short(series, 40)} ${formatEpisodeTag(job.season ?? 1, job.episode ?? 1)}` : short(maskLocked(job.title || 'Eine Folge', items), 48)
}

/** Was sich im Motor meldet, wenn sich die Zeile ändern kann; jeder Schritt eines Downloads ist ein `job`. */
export const WORK_EVENTS = ['job', 'queue', 'status', 'change']

/** Was gerade läuft. `percent` ist der gemeinsame Stand aller laufenden Downloads, -1 ohne einen. */
export function workOf(queue, items, enabled = true) {
  const jobs = queue.filter((job) => job.status === 'downloading' || job.status === 'uploading')
  const waiting = queue.filter((job) => job.status === 'queued').length
  const percent = jobs.length
    ? Math.round(jobs.reduce((sum, job) => sum + Math.max(0, Math.min(100, Number(job.progress) || 0)), 0) / jobs.length)
    : -1
  let line = enabled ? 'Bereit' : 'Pausiert'
  if (jobs.length === 1) line = `${jobs[0].status === 'uploading' ? 'Lädt hoch' : 'Lädt'}: ${nameOf(jobs[0], items)} · ${percent} %`
  else if (jobs.length > 1) line = `Lädt ${jobs.length} Folgen · ${percent} %`
  else if (enabled && waiting > 0) line = waiting === 1 ? 'Eine Folge wartet' : `${waiting} Folgen warten`
  return { loading: jobs.length, waiting, percent, line }
}

/** Wer das Fenster nie öffnet, bliebe sonst ewig auf der alten Fassung: Eine neue meldet sich, je Fassung einmal. */
export function tellAboutUpdate({ status, next }, memory, notify) {
  if (!next || (status !== 'ready' && status !== 'available') || memory.get().toldAboutUpdate === next) return
  memory.save({ toldAboutUpdate: next })
  notify(`Sondra AD ${next} ist da`, `Klicken Sie hier, um die neue Version ${status === 'ready' ? 'zu installieren' : 'herunterzuladen'}.`)
}

/**
 * @param {object} parts
 * @param {() => ReturnType<typeof workOf>} parts.work
 * @param {() => boolean} parts.staysOpen  ob das Schließen des Fensters nur ins Symbol neben der Uhr führt
 * @param {() => boolean} parts.canHide  ob es dieses Symbol gibt – ohne käme niemand zurück ins Fenster
 * @param {() => any} parts.window
 * @param {any} parts.dialog
 * @param {{ get: () => any, save: (change: any) => void }} parts.memory
 * @param {(title: string, body: string) => void} parts.notify
 * @param {() => void} parts.quit
 */
export function createLeaving({ work, staysOpen, canHide, window, dialog, memory, notify, quit }) {
  let leaving = false
  let asking = false

  async function ask(question) {
    if (asking) return -1
    asking = true
    try {
      const box = { type: 'question', noLink: true, defaultId: 0, ...question }
      const own = window()
      const { response } = await (own?.isVisible() ? dialog.showMessageBox(own, box) : dialog.showMessageBox(box))
      return response
    } finally {
      asking = false
    }
  }

  const still = ({ loading }) => (loading === 1 ? 'Es lädt noch eine Folge.' : `Es laden noch ${loading} Folgen.`)
  const lost = ({ loading, line }) =>
    `${line}\n\nBeim Beenden bricht ${loading === 1 ? 'dieser Download' : 'das'} ab und beginnt beim nächsten Start von vorn.`

  function hide() {
    window()?.hide()
    if (memory.get().toldAboutTray) return
    memory.save({ toldAboutTray: true })
    notify('Sondra AD läuft weiter', 'Das Symbol steht neben der Uhr. Ein Klick öffnet Sondra AD, mit der rechten Maustaste beenden Sie es.')
  }

  function end() {
    leaving = true
    quit()
  }

  return {
    hide,
    /** Windows fährt herunter, ein Update startet neu: Ab jetzt fragt niemand mehr. */
    now() {
      leaving = true
    },
    /** Das Fenster wird geschlossen. */
    onClose(event) {
      if (leaving) return
      if (staysOpen() && canHide()) {
        event.preventDefault()
        hide()
        return
      }
      const busy = work()
      if (busy.loading === 0) return
      event.preventDefault()
      const hideable = canHide()
      void ask({
        title: 'Sondra AD schließen',
        message: still(busy),
        detail: lost(busy),
        buttons: [hideable ? 'Im Hintergrund weiter laden' : 'Weiter laden', 'Beenden', ...(hideable ? ['Abbrechen'] : [])],
        cancelId: hideable ? 2 : 0,
      }).then((answer) => {
        if (answer === 1) end()
        else if (answer === 0 && hideable) hide()
      })
    },
    /** „Beenden“ im Menü neben der Uhr. */
    async leave() {
      const busy = work()
      if (busy.loading > 0) {
        const answer = await ask({ title: 'Sondra AD beenden', message: still(busy), detail: lost(busy), buttons: ['Weiter laden', 'Beenden'], cancelId: 0 })
        if (answer !== 1) return
      }
      end()
    },
    /**
     * Vor einem Update: `now`, `later` (erst fertig laden), `never` (doch nicht darauf warten) oder `null` (alles bleibt,
     * wie es ist). `waiting`: Es wartet schon auf einen Download.
     */
    async beforeUpdate(version, waiting = false) {
      const busy = work()
      const kept = 'Einstellungen, Merkliste und Warteschlange bleiben erhalten.'
      const message = `Sondra AD startet neu und installiert ${version}.`
      if (waiting) {
        const answer = await ask({
          title: 'Sondra AD aktualisieren',
          message: `${version} wird installiert, sobald fertig ist, was gerade lädt.`,
          detail: busy.line,
          buttons: ['Weiter warten', 'Jetzt sofort', 'Doch nicht installieren'],
          cancelId: 0,
        })
        return answer === 1 ? 'now' : answer === 2 ? 'never' : null
      }
      if (busy.loading === 0) {
        const answer = await ask({ title: 'Sondra AD aktualisieren', message, detail: kept, buttons: ['Jetzt aktualisieren', 'Abbrechen'], cancelId: 1 })
        return answer === 0 ? 'now' : null
      }
      const answer = await ask({
        title: 'Sondra AD aktualisieren',
        message,
        detail: `${busy.line}\n\nJetzt sofort bricht das ab und beginnt danach von vorn. ${kept}`,
        buttons: [busy.loading === 1 ? 'Nach dieser Folge' : 'Nach diesen Folgen', 'Jetzt sofort', 'Abbrechen'],
        cancelId: 2,
      })
      return answer === 0 ? 'later' : answer === 1 ? 'now' : null
    },
  }
}
