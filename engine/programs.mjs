import fs from 'node:fs'
import path from 'node:path'

/**
 * Windows sucht ein Programm, von dem nur der Name bekannt ist, zuerst im aktuellen Ordner. Eine untergeschobene
 * `ffmpeg.exe` liefe dann mit. Sondra AD startet deshalb alles mit vollem Pfad.
 */
export const windowsTool = (name) => path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', name)

export function findInPath(name) {
  for (const entry of String(process.env.PATH || '').split(path.delimiter)) {
    const dir = entry.trim().replace(/^"|"$/g, '')
    if (!dir || !path.isAbsolute(dir)) continue
    const file = path.join(dir, name)
    try {
      if (fs.statSync(file).isFile()) return file
    } catch {}
  }
  return null
}

/** Auch was ein Hilfsprogramm selbst startet, sucht es nicht im aktuellen Ordner. */
export const childEnv = () => ({ ...process.env, NoDefaultCurrentDirectoryInExePath: '1' })
