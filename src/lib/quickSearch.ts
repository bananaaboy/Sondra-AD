/**
 * Die Schnellsuche (Strg+K) ohne Oberfläche: aus dem Getippten und dem Stand der App werden geordnete Treffer.
 * Rein, damit `npm run verify` sie prüfen kann.
 *
 * Sondra durchsucht Leser, Galerie und Werkzeuge; Sondra AD sucht, was es selbst hat: Serien der Merkliste, die
 * Warteschlange, den Kalender, die Einstellungen – und die paar Handgriffe, für die man das Fenster überhaupt öffnet.
 */

export type QuickCategory = 'aktion' | 'serie' | 'download' | 'kalender' | 'bereich' | 'einstellung'

export interface QuickEntry {
  id: string
  category: QuickCategory
  title: string
  subtitle: string
  /** Weitere Wörter, unter denen der Eintrag gefunden wird. */
  words?: string
  /** Steht ohne Eingabe in der Schnellauswahl. */
  quick?: boolean
}

export interface QuickGroup<T extends QuickEntry> {
  category: QuickCategory
  label: string
  items: T[]
}

const LABELS: Record<QuickCategory, string> = {
  aktion: 'Aktionen',
  serie: 'Merkliste',
  download: 'Warteschlange',
  kalender: 'Kalender',
  bereich: 'Bereiche',
  einstellung: 'Einstellungen',
}
const LIMIT: Record<QuickCategory, number> = { aktion: 6, serie: 8, download: 5, kalender: 5, bereich: 7, einstellung: 6 }

/** Klein, ohne Akzente: „Übersicht“ findet man auch mit „uber“, „weiß“ mit „weiss“. */
export const foldText = (text: string): string =>
  text.toLocaleLowerCase('de').replace(/ß/g, 'ss').normalize('NFD').replace(/[\u0300-\u036f]/g, '')

function scoreOf(entry: QuickEntry, words: string[]): number {
  const title = foldText(entry.title)
  const rest = foldText(`${entry.subtitle} ${entry.words ?? ''}`)
  let score = 0
  for (const word of words) {
    if (title === word) score += 120
    else if (title.startsWith(word)) score += 100
    else if (title.split(/[^\p{L}\p{N}]+/u).some((part) => part.startsWith(word))) score += 80
    else if (title.includes(word)) score += 50
    else if (rest.split(/[^\p{L}\p{N}]+/u).some((part) => part.startsWith(word))) score += 30
    else if (rest.includes(word)) score += 15
    else return 0
  }
  return score / words.length
}

/** Die Treffer in Gruppen, die beste Gruppe zuerst; ohne Eingabe die Schnellauswahl. */
export function quickSearch<T extends QuickEntry>(query: string, entries: T[]): QuickGroup<T>[] {
  const words = foldText(query.trim()).split(/\s+/).filter(Boolean)
  const groups = new Map<QuickCategory, { best: number; hits: { entry: T; score: number }[] }>()
  for (const entry of entries) {
    const score = words.length ? scoreOf(entry, words) : entry.quick ? 1 : 0
    if (score <= 0) continue
    const group = groups.get(entry.category) ?? { best: 0, hits: [] }
    group.hits.push({ entry, score })
    group.best = Math.max(group.best, score)
    groups.set(entry.category, group)
  }
  // Sortieren ist stabil: bei gleicher Güte bleibt die Reihenfolge, in der die Einträge kamen.
  return [...groups.entries()]
    .sort((a, b) => b[1].best - a[1].best)
    .map(([category, group]) => ({
      category,
      label: LABELS[category],
      items: group.hits
        .sort((a, b) => b.score - a.score)
        .slice(0, LIMIT[category])
        .map((hit) => hit.entry),
    }))
}

/** Eine eingefügte Adresse, die sich direkt laden lässt. */
export function pastedUrl(query: string): string | null {
  const text = query.trim()
  if (!/^https?:\/\/\S+$/i.test(text)) return null
  try {
    return new URL(text).href
  } catch {
    return null
  }
}
