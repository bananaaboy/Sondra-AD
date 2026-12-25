import type { QueueJob } from '../types'

const put = (queue: QueueJob[], job: QueueJob): QueueJob[] =>
  queue.some(({ id }) => id === job.id) ? queue.map((entry) => (entry.id === job.id ? job : entry)) : [...queue, job]

/**
 * Die Warteschlange kommt auf zwei Wegen an: als ganze Liste (Antwort oder Meldung) und in einzelnen Schritten eines
 * Downloads. Eines kann das andere überholen. Ohne den Vergleich der Stände stünde danach wieder da, was eben noch war,
 * und ein Auftrag „lädt“, der längst fertig ist. `rev` zählt der Motor bei jeder Änderung weiter.
 */
export function createLiveQueue() {
  let listRev = 0
  const steps = new Map<string, { job: QueueJob; rev: number }>()

  return {
    /** Der Stand, der zu sehen ist. */
    rev: () => Math.max(listRev, ...[...steps.values()].map((step) => step.rev)),

    /** Eine ganze Liste: Schritte, die neuer sind als sie, gelten weiter. Ist sie selbst überholt, bleibt `shown`. */
    whole(shown: QueueJob[], queue: QueueJob[], rev: number): QueueJob[] {
      if (rev < listRev) return shown
      listRev = rev
      for (const [id, step] of steps) if (step.rev <= rev) steps.delete(id)
      return [...steps.values()].reduce((list, step) => put(list, step.job), queue)
    },

    step(shown: QueueJob[], job: QueueJob, rev: number): QueueJob[] {
      if (rev <= listRev) return shown
      steps.set(job.id, { job, rev })
      return put(shown, job)
    },

    /** Nach einer Unterbrechung gilt, was als Nächstes kommt – auch von einem Motor, der neu zu zählen begann. */
    restart() {
      listRev = 0
      steps.clear()
    },
  }
}
