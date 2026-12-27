import { spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

/**
 * Alles, was Sondra AD sich merkt, liegt verschlüsselt im Datenordner (AES-256-GCM). Der Schlüssel dazu ist zufällig.
 *
 * - Installierte App: Er liegt in `schluessel.bin`, verschlossen von Windows. Nur dieses Windows-Konto öffnet ihn.
 * - Server: Er liegt in `.vault-key`, lesbar nur für das Konto des Dienstes, oder dort, wohin `SONDRA_AD_KEY_FILE` zeigt.
 * - Portable Fassung: Er liegt bei den Daten, damit der Stick an jedem PC geht. Zugangsdaten verschließt Windows
 *   gesondert; an einem anderen PC sind sie neu einzugeben.
 */

const MARK = Buffer.from('sad2')
/** So begann bis 1.1.4 nur die Google-Anmeldung auf dem Server. */
const OLD_MARK = Buffer.from('sad1')

const PLAIN_KEY = '.vault-key'
const WRAPPED_KEY = 'schluessel.bin'
const ASIDE = 'Unlesbar'

const LOGS = 'logs.jsonl'
export const SEALED_FILES = [
  'config.json',
  'queue.json',
  'episodes-index.json',
  'Sondra-Merkliste.sqlite',
  'merkliste-meta.json',
  'wrapped-downloads.json',
  LOGS,
  'kalender.json',
  'release-kalender.json',
  'device-identity.json',
  'drive-media-checks.json',
  'sprachen.json',
  'konto-sperre.json',
  'meldungen.json',
]
/** Diese gehören zu den Zugangsdaten und werden mit `sealer` verschlossen. */
const SECRET_FILES = ['cookies.txt', 'google-drive-auth.bin']

const startsWith = (buf, mark) => buf.length >= mark.length && buf.subarray(0, mark.length).equals(mark)
export const isSealed = (buf) => startsWith(buf, MARK)

function encrypt(key, name, content) {
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(Buffer.from(name))
  const enc = Buffer.concat([cipher.update(content), cipher.final()])
  return Buffer.concat([MARK, iv, cipher.getAuthTag(), enc])
}

function decrypt(key, name, data) {
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, data.subarray(4, 16), { authTagLength: 16 })
  if (isSealed(data)) decipher.setAAD(Buffer.from(name))
  decipher.setAuthTag(data.subarray(16, 32))
  return Buffer.concat([decipher.update(data.subarray(32)), decipher.final()])
}

/** Erst danebenschreiben, dann tauschen: Fällt der Strom aus, bleibt die alte Datei ganz. */
export function writeAtomic(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  const fd = fs.openSync(tmp, 'w', 0o600)
  try {
    fs.writeFileSync(fd, content)
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
  fs.renameSync(tmp, file)
}

const readIfThere = (file) => {
  try {
    return fs.readFileSync(file)
  } catch (err) {
    if (err.code === 'ENOENT') return null
    throw err
  }
}

const readKey = (file) => {
  const raw = readIfThere(file)
  return raw?.length === 32 ? raw : null
}

/** Legt beiseite, was sich nicht lesen lässt. Gelöscht wird nichts. */
function setAside(dataDir, names) {
  const stamp = new Date().toISOString().slice(0, 19).replaceAll(':', '-')
  const moved = []
  for (const name of names) {
    const from = path.join(dataDir, name)
    if (!fs.existsSync(from)) continue
    const folder = path.join(dataDir, ASIDE, stamp)
    fs.mkdirSync(folder, { recursive: true })
    fs.renameSync(from, path.join(folder, name))
    moved.push(name)
  }
  return moved
}

export class VaultLockedError extends Error {
  constructor(dataDir) {
    super(
      `Die Daten in ${dataDir} sind verschlüsselt, und der Schlüssel dazu fehlt oder gehört zu einem anderen Windows-Konto. Sondra AD hat nichts verändert.`,
    )
    this.code = 'VAULT_LOCKED'
  }
}

/**
 * Der Hauptschlüssel von Chromium in diesem Ordner. Damit schließt `safeStorage` von Electron; Windows gibt ihn nur dem
 * Konto heraus, das ihn angelegt hat.
 */
function windowsMasterKey(dir) {
  const localState = path.join(dir, 'Local State')
  if (process.platform !== 'win32' || !fs.existsSync(localState)) return null
  try {
    const wrapped = Buffer.from(JSON.parse(fs.readFileSync(localState, 'utf8'))?.os_crypt?.encrypted_key ?? '', 'base64')
    if (wrapped.subarray(0, 5).toString('ascii') !== 'DPAPI') return null
    const command =
      'Add-Type -AssemblyName System.Security; ' +
      `$b = [Convert]::FromBase64String('${wrapped.subarray(5).toString('base64')}'); ` +
      '$u = [System.Security.Cryptography.ProtectedData]::Unprotect($b, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser); ' +
      '[Convert]::ToBase64String($u)'
    const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const out = spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-Command', command], { encoding: 'utf8', timeout: 15_000, windowsHide: true })
    const key = Buffer.from(String(out.stdout ?? '').trim(), 'base64')
    return out.status === 0 && key.length === 32 ? key : null
  } catch {
    return null
  }
}

/** Öffnet und schließt wie `safeStorage`, auch ohne Electron: für den Server auf demselben PC und für die Übernahme aus Sondra. */
export function windowsWrap(dir) {
  const key = windowsMasterKey(dir)
  if (!key) return null
  return {
    canEncrypt: () => true,
    encrypt: (text) => {
      const iv = crypto.randomBytes(12)
      const cipher = crypto.createCipheriv('aes-256-gcm', key, iv)
      const enc = Buffer.concat([cipher.update(String(text), 'utf8'), cipher.final()])
      return Buffer.concat([Buffer.from('v10'), iv, enc, cipher.getAuthTag()])
    },
    decrypt: (blob) => {
      const data = Buffer.from(blob)
      if (!/^v1[01]$/.test(data.subarray(0, 3).toString('ascii'))) throw new Error('Unbekanntes Schlüsselformat')
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, data.subarray(3, 15), { authTagLength: 16 })
      decipher.setAuthTag(data.subarray(data.length - 16))
      return Buffer.concat([decipher.update(data.subarray(15, data.length - 16)), decipher.final()]).toString('utf8')
    },
  }
}

/**
 * Öffnet den Datenordner. `wrap` verschließt mit Windows (`safeStorage`). `reset` legt Unlesbares beiseite und fängt neu an.
 * Was eine frühere Version offen hinterlassen hat, ist danach verschlüsselt.
 */
export function openVault(dataDir, { wrap = null, portable = false, reset = false } = {}) {
  fs.mkdirSync(dataDir, { recursive: true })
  const windows = wrap?.canEncrypt?.() ? wrap : null
  const keyWrap = portable ? null : windows
  const besideData = path.join(dataDir, PLAIN_KEY)
  const plainFile = process.env.SONDRA_AD_KEY_FILE ? path.resolve(process.env.SONDRA_AD_KEY_FILE) : besideData
  const wrappedFile = path.join(dataDir, WRAPPED_KEY)

  const unwrap = () => {
    const blob = readIfThere(wrappedFile)
    if (!blob || !keyWrap) return null
    try {
      const key = Buffer.from(keyWrap.decrypt(blob), 'base64')
      return key.length === 32 ? key : null
    } catch {
      return null
    }
  }

  const fileName = (name) => path.join(dataDir, name)
  const opens = (key, name) => {
    try {
      decrypt(key, name, readIfThere(fileName(name)))
      return true
    } catch {
      return false
    }
  }

  let plain = readKey(plainFile) ?? readKey(besideData)
  let wrapped = unwrap()
  const sealedThere = SEALED_FILES.filter((name) => name !== LOGS && isSealed(readIfThere(fileName(name)) ?? Buffer.alloc(0)))
  const fits = (candidate) => sealedThere.length === 0 || sealedThere.some((name) => opens(candidate, name))
  let key = [wrapped, plain].find((candidate) => candidate && fits(candidate)) ?? null
  if (!key && sealedThere.length > 0) {
    if (!reset) throw new VaultLockedError(dataDir)
    setAside(dataDir, [...SEALED_FILES, ...SECRET_FILES, WRAPPED_KEY, PLAIN_KEY])
    plain = null
    wrapped = null
  }
  key ??= crypto.randomBytes(32)
  const old = [wrapped, plain].filter((candidate) => candidate && !candidate.equals(key))
  const lost = []
  let tell = null

  if (keyWrap) {
    if (!wrapped?.equals(key)) {
      // Bis Windows den eigenen Schlüssel sicher auf der Platte hat, bleibt auch der offene liegen, siehe `settle`.
      if (!plain?.equals(key)) writeAtomic(besideData, key)
      writeAtomic(wrappedFile, keyWrap.encrypt(key.toString('base64')))
      if (!unwrap()?.equals(key)) throw new Error('Windows konnte den Schlüssel für die Daten nicht verschließen.')
    }
  } else if (!readKey(plainFile)?.equals(key)) {
    writeAtomic(plainFile, key)
  }
  if (plainFile !== besideData && readKey(plainFile)?.equals(key)) fs.rmSync(besideData, { force: true })

  /** Der offene Schlüssel verschwindet, sobald Windows seinen Teil geschrieben hat. Meldet, ob es so weit ist. */
  const settle = () => {
    if (!keyWrap || !fs.existsSync(besideData)) return true
    if (keyWrap.settled && !keyWrap.settled()) return false
    if (!unwrap()?.equals(key)) return false
    if (readKey(besideData)?.equals(key)) fs.rmSync(besideData, { force: true })
    return true
  }
  settle()

  const seal = (name, content) => encrypt(key, name, content)
  const open = (name, data) => {
    const raw = Buffer.from(data)
    let failure = new Error('Unbekanntes Format')
    for (const candidate of [key, ...old]) {
      try {
        return decrypt(candidate, name, raw)
      } catch (err) {
        failure = err
      }
    }
    throw failure
  }

  const vault = {
    seal,
    open,
    settle,
    /** Meldet jede Datei, die beiseitegelegt werden musste, auch die bisherigen. */
    onLost(callback) {
      tell = callback
      lost.splice(0).forEach(callback)
    },
    /** Der Inhalt einer Datei im Datenordner, oder `null`. Lässt sie sich nicht öffnen, wird sie beiseitegelegt. */
    read(name) {
      const data = readIfThere(fileName(name))
      if (!data || data.length === 0) return data
      if (!isSealed(data)) return data
      try {
        return open(name, data)
      } catch {
        vault.setAside(name)
        return null
      }
    },
    readJson(name, fallback) {
      const data = vault.read(name)
      if (!data) return fallback
      try {
        return JSON.parse(data.toString('utf8'))
      } catch {
        vault.setAside(name)
        return fallback
      }
    },
    write: (name, content) => writeAtomic(fileName(name), seal(name, content)),
    writeJson: (name, value) => vault.write(name, JSON.stringify(value)),
    setAside(name) {
      try {
        for (const file of setAside(dataDir, [name])) tell ? tell(file) : lost.push(file)
      } catch {}
    },
    /** Protokoll: eine verschlüsselte Zeile je Eintrag, so lässt es sich anhängen. */
    readLines(name) {
      const lines = (readIfThere(fileName(name)) ?? '').toString('utf8').split('\n').filter(Boolean)
      return lines.flatMap((line) => {
        if (line.startsWith('{')) return [line]
        try {
          return [open(name, Buffer.from(line, 'base64')).toString('utf8')]
        } catch {
          return []
        }
      })
    },
    writeLines: (name, lines) => writeAtomic(fileName(name), lines.map((line) => `${seal(name, line).toString('base64')}\n`).join('')),
    appendLine: (name, line) => fs.appendFileSync(fileName(name), `${seal(name, line).toString('base64')}\n`, { mode: 0o600 }),
    /** Ein Wert, den nur dieser Datenordner so ausrechnen kann. */
    sign: (text) => crypto.createHmac('sha256', key).update(text).digest('base64url'),
  }

  const viaWindows = {
    seal: (_name, content) => Buffer.from(windows.encrypt(Buffer.from(content).toString('base64'))),
    open: (_name, data) => Buffer.from(windows.decrypt(Buffer.from(data)), 'base64'),
  }
  /** Zugangsdaten. In der portablen Fassung verschließt sie Windows, sonst derselbe Schlüssel wie den Rest. */
  const sealer = portable && windows ? viaWindows : { seal, open }

  // Google-Anmeldung aus 1.1.4 und älter: von Windows verschlossen oder in der alten Form.
  const openAuth = (data) => {
    if (isSealed(data) || startsWith(data, OLD_MARK)) return open('google-drive-auth.bin', data).toString('utf8')
    if (!windows) throw new Error('Unbekanntes Format')
    const text = windows.decrypt(data)
    return text.startsWith('{') ? text : Buffer.from(text, 'base64').toString('utf8')
  }

  convert(dataDir, vault, sealer)
  return { vault, sealer, openAuth }
}

/** Dateien aus 1.1.4 und älter liegen offen da. Hier werden sie verschlüsselt, samt der Reste abgebrochener Schreibvorgänge. */
function convert(dataDir, vault, sealer) {
  const names = new Set([...SEALED_FILES, ...SECRET_FILES])
  for (const entry of fs.readdirSync(dataDir)) {
    const temp = /^(.+?)\.\d+(?:\.\d+)?\.tmp$/.exec(entry)
    if ((temp && names.has(temp[1])) || entry.startsWith('.cookies-')) fs.rmSync(path.join(dataDir, entry), { force: true })
  }
  for (const name of SEALED_FILES) {
    const file = path.join(dataDir, name)
    const data = readIfThere(file)
    if (!data || data.length === 0 || isSealed(data)) continue
    if (name !== LOGS) vault.write(name, data)
    else if (data.toString('utf8').split('\n').some((line) => line.startsWith('{'))) vault.writeLines(name, vault.readLines(name))
  }
  const cookies = readIfThere(path.join(dataDir, 'cookies.txt'))
  if (cookies && !isSealed(cookies) && !/^v1[01]$/.test(cookies.subarray(0, 3).toString('latin1'))) writeAtomic(path.join(dataDir, 'cookies.txt'), sealer.seal('cookies.txt', cookies))
}

/** Das Format, das yt-dlp liest: Textzeilen mit sieben Feldern, durch Tabulatoren getrennt. */
export function looksLikeCookies(content) {
  const text = Buffer.from(content).subarray(0, 64_000).toString('utf8')
  return /^# (?:Netscape )?HTTP Cookie File/im.test(text) || /^[^\t\n]+\t(?:TRUE|FALSE)\t[^\t\n]*\t(?:TRUE|FALSE)\t\d+\t/im.test(text)
}
