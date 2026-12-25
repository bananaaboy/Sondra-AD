/**
 * Was sich das Fenster von einem Mal zum nächsten merkt: Größe und Platz, und ob die Hinweise zum Weiterlaufen neben der
 * Uhr und zu einer neuen Fassung schon kamen. Es steht in einer eigenen Datei, weil es zu diesem Bildschirm gehört und nicht zu den Einstellungen.
 */
import fs from 'node:fs'

export function createWindowMemory(file) {
  let kept = {}
  try {
    const read = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (read && typeof read === 'object') kept = read
  } catch {}
  return {
    get: () => kept,
    save(change) {
      kept = { ...kept, ...change }
      try {
        fs.writeFileSync(file, JSON.stringify(kept))
      } catch {}
    },
  }
}

const clamp = (value, low, high) => Math.min(Math.max(value, low), Math.max(low, high))

/**
 * Wo das Fenster aufgeht: da, wo es zuletzt war, solange es dort noch zu greifen ist – ein abgesteckter zweiter
 * Bildschirm soll es nicht verschlucken. Größer als der Bildschirm wird es nie. Ohne Platz (`x`, `y`) mittig.
 *
 * @param {any} saved
 * @param {{ x: number, y: number, width: number, height: number }[]} areas  freie Flächen, der Hauptbildschirm zuerst
 */
export function placeWindow(saved, areas, { width, height, minWidth, minHeight }) {
  const known = ['x', 'y', 'width', 'height'].every((key) => Number.isFinite(saved?.[key])) ? saved : null
  // Zu greifen ist es an der Titelleiste.
  const area =
    known &&
    areas.find(
      (a) => known.x + known.width > a.x + 80 && known.x < a.x + a.width - 80 && known.y > a.y - 20 && known.y < a.y + a.height - 40,
    )
  const room = area || areas[0]
  const size = {
    width: Math.round(clamp(known?.width ?? width, minWidth, room.width)),
    height: Math.round(clamp(known?.height ?? height, minHeight, room.height)),
  }
  return area ? { x: Math.round(known.x), y: Math.round(Math.max(known.y, area.y)), ...size } : size
}
