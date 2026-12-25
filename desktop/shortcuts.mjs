/**
 * Verknüpfungen zeigen das aktuelle Logo.
 *
 * Windows merkt sich Symbole nach ihrem Pfad. Verweist eine Verknüpfung auf „Sondra AD.exe“, bleibt nach einem Update
 * darum oft das alte Bild stehen, obwohl in der App längst das neue steckt. Deshalb liegt das Logo als eigene Datei
 * neben der App, und ihr Name ändert sich mit dem Bild (`scripts/logo-ico.mjs`): Diesen Pfad kennt Windows noch nicht.
 *
 * Das Setup stellt die Verknüpfungen für alle Konten um, denn dort darf nur ein Administrator schreiben
 * (`installer.nsh`). Alles Eigene des angemeldeten Kontos kommt beim Start der App dran: Desktop, angeheftet an die
 * Taskleiste, Startmenü. Gelöschte Verknüpfungen bleiben gelöscht, und wer selbst ein Symbol gewählt hat, behält es.
 */
import fs from 'node:fs'
import path from 'node:path'

const OUR_LOGO = /^sondra-ad-[0-9a-f]{8}\.ico$/i
const { basename, extname, join, normalize } = path.win32

const same = (a, b) => normalize(a).toLowerCase() === normalize(b).toLowerCase()

/** Wo Verknüpfungen liegen können und wie viele Ebenen tief. */
export function shortcutFolders(desktop, env = process.env) {
  const startMenu = ['Microsoft', 'Windows', 'Start Menu']
  return [
    { folder: desktop, depth: 0 },
    env.PUBLIC && { folder: join(env.PUBLIC, 'Desktop'), depth: 0 },
    env.APPDATA && { folder: join(env.APPDATA, 'Microsoft', 'Internet Explorer', 'Quick Launch'), depth: 4 },
    env.APPDATA && { folder: join(env.APPDATA, ...startMenu), depth: 4 },
    env.ProgramData && { folder: join(env.ProgramData, ...startMenu), depth: 4 },
  ].filter((entry) => entry?.folder)
}

async function* linksIn(folder, depth) {
  const entries = await fs.promises.readdir(folder, { withFileTypes: true }).catch(() => [])
  for (const entry of entries) {
    const file = path.join(folder, entry.name)
    if (entry.isDirectory() && depth > 0) yield* linksIn(file, depth - 1)
    else if (entry.isFile() && extname(entry.name).toLowerCase() === '.lnk') yield file
  }
}

/** Zeigt diese Verknüpfung noch das Symbol aus der App selbst oder ein früheres Logo? */
function showsOldLogo(icon, exe, logo, env) {
  const file = String(icon ?? '').replace(/%([^%]+)%/g, (whole, name) => env[name] ?? whole)
  if (!file || same(file, exe)) return true
  return OUR_LOGO.test(basename(file)) && !same(file, logo)
}

/**
 * @param {object} options
 * @param {{ folder: string, depth: number }[]} options.folders
 * @param {string} options.exe  worauf die Verknüpfungen zeigen
 * @param {string} options.logo  die Symboldatei neben der App
 * @param {{ readShortcutLink: Function, writeShortcutLink: Function }} options.shell
 * @returns {Promise<{ renewed: number, kept: number }>} umgestellt und wegen fehlender Rechte belassen
 */
export async function renewShortcuts({ folders, exe, logo, shell, env = process.env }) {
  const result = { renewed: 0, kept: 0 }
  for (const { folder, depth } of folders) {
    for await (const file of linksIn(folder, depth)) {
      let link
      try {
        link = shell.readShortcutLink(file)
      } catch {
        continue
      }
      if (!link?.target || !same(link.target, exe) || !showsOldLogo(link.icon, exe, logo, env)) continue
      let done = false
      try {
        // Nur das Symbol ändert sich; danach gibt Electron dem Explorer selbst Bescheid.
        done = shell.writeShortcutLink(file, 'update', { target: link.target, icon: logo, iconIndex: 0 })
      } catch {}
      result[done ? 'renewed' : 'kept'] += 1
    }
  }
  return result
}
