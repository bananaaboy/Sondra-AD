/**
 * Einen Ordnerbaum in Google Drive lesen – dieselbe Methode wie in Sondra (`src/lib/driveWalk.ts`):
 * Drive beantwortet eine Frage nach einem Ordner in 100–300 ms, egal wie viel darin liegt. Eine
 * Frage darf aber mehrere Ordner nennen. Deshalb geht jede Ebene des Baums in wenigen,
 * gleichzeitig gestellten Fragen hinaus statt Ordner für Ordner nacheinander.
 */

/** Ordner pro Frage. Die Suchanfrage hat eine Längengrenze; 40 IDs bleiben weit darunter. */
export const WALK_TOGETHER = 40
/** Gleichzeitige Fragen. */
export const WALK_PARALLEL = 6

/** `… in parents` für einen oder mehrere Ordner. */
export const inParents = (ids, quote) =>
  ids.length === 1 ? `${quote(ids[0])} in parents` : `(${ids.map((id) => `${quote(id)} in parents`).join(' or ')})`

/**
 * @param start  Ordner, bei denen begonnen wird: `{ id, path }`
 * @param list   liefert eine Seite des Inhalts mehrerer Ordner: `(ids, pageToken) => { entries, next }`
 * @param parentsOf  Elternordner eines Eintrags, wie Drive sie nennt
 * @param take   nimmt einen Eintrag entgegen und gibt einen weiteren Ordner `{ id, path }` oder null zurück
 */
export async function walkDrive({ start, list, parentsOf, take }) {
  const everything = async (ids) => {
    const all = []
    let pageToken = ''
    do {
      const page = await list(ids, pageToken)
      all.push(...page.entries)
      pageToken = page.next ?? ''
    } while (pageToken)
    return all
  }

  const ask = async (ids) => {
    const byParent = new Map(ids.map((id) => [id, []]))
    if (ids.length === 1) return byParent.set(ids[0], await everything(ids))
    for (const entry of await everything(ids)) {
      const parent = parentsOf(entry)?.find((id) => byParent.has(id))
      if (!parent) {
        // Drive nennt bei geteilten Ordnern manchmal keinen Elternordner: dann einzeln fragen.
        const single = new Map()
        for (const id of ids) single.set(id, await everything([id]))
        return single
      }
      byParent.get(parent).push(entry)
    }
    return byParent
  }

  const seen = new Set()
  let level = start
  while (level.length > 0) {
    const fresh = level.filter(({ id }) => !seen.has(id) && seen.add(id))
    const size = Math.min(WALK_TOGETHER, Math.max(1, Math.ceil(fresh.length / WALK_PARALLEL)))
    const groups = []
    for (let i = 0; i < fresh.length; i += size) groups.push(fresh.slice(i, i + size))
    const answers = new Array(groups.length)
    let at = 0
    await Promise.all(
      Array.from({ length: Math.min(WALK_PARALLEL, groups.length) }, async () => {
        while (at < groups.length) {
          const mine = at
          at += 1
          answers[mine] = await ask(groups[mine].map(({ id }) => id))
        }
      }),
    )
    const next = []
    for (const [index, group] of groups.entries()) {
      for (const folder of group) {
        for (const entry of answers[index].get(folder.id) ?? []) {
          const into = take(entry, folder.path)
          if (into) next.push(into)
        }
      }
    }
    level = next
  }
}
