import { spawn, spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DEFAULT_USER_AGENT, isVirtualAdapterName } from '../api/extractors.js'
import { detectLocalSondra } from './driveAuth.mjs'
import { hasSound, packMp4 } from './mp4.mjs'
import { childEnv, findInPath, windowsTool } from './programs.mjs'

const YTDLP_RELEASES = 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/'
const YTDLP_ASSET = { win32: 'yt-dlp.exe', darwin: 'yt-dlp_macos', linux: 'yt-dlp_linux' }[process.platform] ?? 'yt-dlp'
const YTDLP_OWN_NAME = process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp'
const UPDATE_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000
const FFMPEG_MISS_TTL_MS = 60_000

export function listNetworkAdapters() {
  const nets = os.networkInterfaces()
  const list = []
  for (const [name, addrs] of Object.entries(nets)) {
    if (!addrs) continue
    for (const a of addrs) {
      if (a.family === 'IPv4' && !a.internal && !a.address.startsWith('169.254.')) {
        list.push({ id: a.address, name: `${name} (${a.address})`, rawName: name, address: a.address })
      }
    }
  }
  list.sort((a, b) => Number(isVirtualAdapterName(a.rawName)) - Number(isVirtualAdapterName(b.rawName)))
  return [
    { id: 'default', name: 'Automatisch (System-Standard)', rawName: 'default', address: null },
    ...list,
  ]
}

export function resolveBindIpv4(chosen) {
  if (!chosen || chosen === 'default') return null
  const active = listNetworkAdapters().some((a) => a.address === chosen)
  return active ? String(chosen) : null
}

/**
 * Beendet ein Hilfsprogramm mitsamt allem, was es selbst gestartet hat. `yt-dlp.exe` ist unter Windows nur der Starter
 * des eigentlichen Programms: Ohne `/t` lädt das nach dem Abbrechen – und nach dem Beenden von Sondra AD – weiter.
 */
export function killTree(child) {
  if (process.platform !== 'win32' || !child.pid) {
    child.kill()
    return
  }
  try {
    spawn(windowsTool('taskkill.exe'), ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' }).on('error', () => child.kill())
  } catch {
    child.kill()
  }
}

export function createMediaTools({ dataDir, store, fetchImpl = fetch }) {
  const ownYtdlp = path.join(dataDir, 'bin', YTDLP_OWN_NAME)
  let cachedYtdlp = null
  let cachedFfmpeg = undefined
  let cachedFfmpegMissAt = 0
  let cachedGpuEncoder = undefined
  let installingYtdlp = null
  let selfUpdatedYtdlp = false
  const running = new Set()

  function runProcess(bin, args, { timeoutMs = 120_000, signal, onStderrLine, onStdoutLine } = {}) {
    return new Promise((resolve) => {
      let child
      try {
        child = spawn(bin, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: childEnv() })
      } catch (err) {
        return resolve({ code: -1, stdout: '', stderr: String(err?.message ?? err), missing: true })
      }
      running.add(child)
      let stdout = ''
      let stderr = ''
      let stdoutBuf = ''
      let stderrBuf = ''
      const timer = timeoutMs > 0 ? setTimeout(() => killTree(child), timeoutMs) : null
      const onAbort = () => killTree(child)
      if (signal) {
        if (signal.aborted) {
          onAbort()
        } else {
          signal.addEventListener('abort', onAbort, { once: true })
        }
      }
      child.stdout.on('data', (chunk) => {
        const str = chunk.toString('utf8')
        stdout += str
        if (onStdoutLine) {
          stdoutBuf += str
          const lines = stdoutBuf.split(/[\r\n]+/)
          stdoutBuf = lines.pop() || ''
          for (const line of lines) if (line.trim()) onStdoutLine(line.trim())
        }
      })
      child.stderr.on('data', (chunk) => {
        const str = chunk.toString('utf8')
        stderr += str
        if (onStderrLine) {
          stderrBuf += str
          const lines = stderrBuf.split(/[\r\n]+/)
          stderrBuf = lines.pop() || ''
          for (const line of lines) if (line.trim()) onStderrLine(line.trim())
        }
      })
      const settle = () => {
        running.delete(child)
        if (timer) clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
      }
      child.on('error', (err) => {
        settle()
        resolve({ code: -1, stdout, stderr: String(err?.message ?? err), missing: err.code === 'ENOENT' })
      })
      child.on('close', (code) => {
        settle()
        resolve({ code: code ?? -1, stdout, stderr })
      })
    })
  }

  function ytdlpCandidates() {
    const list = [process.env.SONDRA_YTDLP, ownYtdlp]
    const localSondra = detectLocalSondra()
    if (localSondra.ytdlpPath) list.push(localSondra.ytdlpPath)
    if (process.platform === 'win32') {
      const local = process.env.LOCALAPPDATA || ''
      list.push(
        path.join(local, 'Microsoft', 'WinGet', 'Links', 'yt-dlp.exe'),
        path.join(local, 'Microsoft', 'WinGet', 'Packages', 'yt-dlp.yt-dlp_Microsoft.Winget.Source_8wekyb3d8bbwe', 'yt-dlp.exe'),
        path.join(local, 'Microsoft', 'WindowsApps', 'yt-dlp.exe'),
      )
    }
    return [...list, findInPath(YTDLP_OWN_NAME)].filter((p) => p && fs.existsSync(p))
  }

  async function locateYtdlp() {
    if (cachedYtdlp && fs.existsSync(cachedYtdlp.bin)) {
      return cachedYtdlp
    }
    for (const candidate of ytdlpCandidates()) {
      const check = await runProcess(candidate, ['--version'], { timeoutMs: 15_000 })
      if (check.code === 0 && check.stdout.trim()) {
        cachedYtdlp = { bin: candidate, version: check.stdout.trim() }
        maybeAutoUpdateYtdlp()
        return cachedYtdlp
      }
    }
    return null
  }

  function maybeAutoUpdateYtdlp() {
    if (!cachedYtdlp || cachedYtdlp.bin !== ownYtdlp) return
    try {
      const age = Date.now() - fs.statSync(ownYtdlp).mtimeMs
      if (age < UPDATE_INTERVAL_MS) return
    } catch {
      return
    }
    void runProcess(ownYtdlp, ['-U'], { timeoutMs: 180_000 }).then((res) => {
      if (res.code === 0) {
        const now = new Date()
        try {
          fs.utimesSync(ownYtdlp, now, now)
        } catch {}
        cachedYtdlp = null
      }
    })
  }

  async function installYtdlp() {
    if (process.windowsStore) return null
    installingYtdlp ??= (async () => {
      store.addLog({
        category: 'system',
        title: 'yt-dlp wird eingerichtet',
        message: `Lade offizielle Version (${YTDLP_ASSET}) und prüfe SHA-256.`,
      })
      const sumsRes = await fetchImpl(`${YTDLP_RELEASES}SHA2-256SUMS`, { redirect: 'follow' })
      if (!sumsRes.ok) throw new Error(`Prüfsummen nicht erreichbar (${sumsRes.status})`)
      const sumsText = await sumsRes.text()
      const line = sumsText.split('\n').find((entry) => entry.trim().endsWith(` ${YTDLP_ASSET}`))
      const expected = line?.trim().split(/\s+/)[0]?.toLowerCase()
      if (!expected) throw new Error(`Keine Prüfsumme für ${YTDLP_ASSET} gefunden`)

      const binRes = await fetchImpl(`${YTDLP_RELEASES}${YTDLP_ASSET}`, { redirect: 'follow' })
      if (!binRes.ok) throw new Error(`yt-dlp Download fehlgeschlagen (${binRes.status})`)
      const bytes = Buffer.from(await binRes.arrayBuffer())
      const actual = createHash('sha256').update(bytes).digest('hex')
      if (actual !== expected) throw new Error('SHA-256-Prüfsumme von yt-dlp stimmt nicht überein.')

      fs.mkdirSync(path.dirname(ownYtdlp), { recursive: true })
      const partial = `${ownYtdlp}.partial`
      fs.writeFileSync(partial, bytes, { mode: 0o755 })
      fs.renameSync(partial, ownYtdlp)
      cachedYtdlp = null
      const found = await locateYtdlp()
      store.addLog({
        category: 'system',
        title: 'yt-dlp bereit',
        message: `Version ${found?.version || 'aktuell'} (${(bytes.length / 1e6).toFixed(1)} MB, SHA-256 geprüft).`,
      })
      return found
    })().finally(() => {
      installingYtdlp = null
    })
    return installingYtdlp
  }

  async function ensureYtdlp({ autoInstall = true } = {}) {
    const existing = await locateYtdlp()
    if (existing) return existing
    if (!autoInstall) return null
    try {
      return await installYtdlp()
    } catch (err) {
      store.addLog({
        category: 'system',
        level: 'warn',
        title: 'yt-dlp nicht verfügbar',
        message: String(err?.message ?? err),
      })
      return null
    }
  }

  function findFfmpeg() {
    if (cachedFfmpeg) return cachedFfmpeg
    if (cachedFfmpeg === null && Date.now() - cachedFfmpegMissAt < FFMPEG_MISS_TTL_MS) return null
    const exe = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'
    const localSondra = detectLocalSondra()
    const winExtra = []
    if (process.platform === 'win32') {
      const local = process.env.LOCALAPPDATA || ''
      const progData = process.env.ProgramData || 'C:\\ProgramData'
      winExtra.push(
        path.join(local, 'Microsoft', 'WinGet', 'Links', 'ffmpeg.exe'),
        path.join(local, 'Microsoft', 'WindowsApps', 'ffmpeg.exe'),
        path.join(process.env.ProgramFiles || 'C:\\Program Files', 'ffmpeg', 'bin', 'ffmpeg.exe'),
        path.join(progData, 'chocolatey', 'bin', 'ffmpeg.exe'),
        path.join(os.homedir(), 'scoop', 'shims', 'ffmpeg.exe'),
      )
      const wingetPkgs = path.join(local, 'Microsoft', 'WinGet', 'Packages')
      try {
        if (fs.existsSync(wingetPkgs)) {
          for (const pkg of fs.readdirSync(wingetPkgs)) {
            if (!/ffmpeg/i.test(pkg)) continue
            const pkgDir = path.join(wingetPkgs, pkg)
            for (const sub of fs.readdirSync(pkgDir)) {
              const candidate = path.join(pkgDir, sub, 'bin', 'ffmpeg.exe')
              if (fs.existsSync(candidate)) winExtra.push(candidate)
            }
          }
        }
      } catch {}
    }
    const candidates = [
      process.env.SONDRA_FFMPEG,
      path.join(dataDir, 'bin', exe),
      localSondra?.dataDir ? path.join(localSondra.dataDir, 'bin', exe) : null,
      ...winExtra,
      findInPath(exe),
    ].filter(Boolean)

    for (const bin of candidates) {
      try {
        const res = spawnSync(bin, ['-version'], { stdio: 'ignore', timeout: 4000, windowsHide: true, env: childEnv() })
        if (res.status === 0) {
          cachedFfmpeg = bin
          cachedFfmpegMissAt = 0
          return bin
        }
      } catch {}
    }
    cachedFfmpeg = null
    cachedFfmpegMissAt = Date.now()
    return null
  }

  function detectGpuEncoder() {
    const bin = findFfmpeg()
    if (!bin) return null
    if (cachedGpuEncoder !== undefined) return cachedGpuEncoder
    try {
      const out = spawnSync(bin, ['-hide_banner', '-encoders'], { encoding: 'utf8', timeout: 4000, windowsHide: true })
      const text = String(out.stdout || '')
      for (const enc of ['h264_nvenc', 'h264_amf', 'h264_qsv']) {
        if (!text.includes(enc)) continue
        const probe = spawnSync(
          bin,
          ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=128x128:d=0.04', '-frames:v', '1', '-c:v', enc, '-f', 'null', '-'],
          { stdio: 'ignore', timeout: 3500, windowsHide: true },
        )
        if (probe.status === 0) {
          cachedGpuEncoder = enc
          return enc
        }
      }
    } catch {}
    cachedGpuEncoder = null
    return null
  }

  /**
   * Die Cookies für einen Aufruf von yt-dlp. Das Programm braucht sie als offene Datei: Die gibt es nur, solange es läuft.
   * Was es darin erneuert hat, kommt wieder verschlüsselt zurück.
   */
  function lendCookies(cfg) {
    const before = store.getCookies()
    if (!before) return { args: cfg.browserCookies ? ['--cookies-from-browser', String(cfg.browserCookies)] : [], done: () => {} }
    const file = path.join(dataDir, `.cookies-${randomBytes(6).toString('hex')}`)
    fs.writeFileSync(file, before, { mode: 0o600 })
    return {
      args: ['--cookies', file],
      done: () => {
        try {
          const after = fs.readFileSync(file, 'utf8')
          if (after.trim() && after !== before && store.getCookies() === before) store.renewCookies(after)
        } catch {}
        fs.rmSync(file, { force: true })
      },
    }
  }

  const COOKIE_ERROR_RE =
    /could not copy|failed to decrypt|dpapi|could not find|permission denied|unable to open|locked|no such file/i
  const CERTIFICATE_ERROR_RE = /certificate[_ ]verify[_ ]failed|unable to get local issuer|self[- ]signed certificate|certificate has expired|hostname mismatch/i

  /**
   * Startet yt-dlp. Es prüft Zertifikate immer: zuerst gegen die eigene Liste, danach gegen die von Windows. Die braucht es
   * in Schul- und Firmennetzen, die HTTPS mit einem eigenen Zertifikat öffnen. Kommt es nicht an die Cookies des
   * Browsers, geht es ohne weiter.
   */
  let trustSystem = false
  async function runYtdlp(bin, buildArgs, options) {
    const cookies = lendCookies(store.getConfig())
    try {
      const attempt = (withCookies) =>
        runProcess(
          bin,
          buildArgs([...(trustSystem ? ['--compat-options', 'no-certifi'] : []), ...(withCookies ? cookies.args : [])]),
          options,
        )
      let res = await attempt(true)
      if (res.code !== 0 && !options.signal?.aborted && !trustSystem && CERTIFICATE_ERROR_RE.test(res.stderr)) {
        trustSystem = true
        res = await attempt(true)
        if (res.code !== 0 && CERTIFICATE_ERROR_RE.test(res.stderr)) trustSystem = false
      }
      if (res.code !== 0 && !options.signal?.aborted && cookies.args.length > 0 && /cookie/i.test(res.stderr) && COOKIE_ERROR_RE.test(res.stderr)) {
        res = await attempt(false)
      }
      return res
    } finally {
      cookies.done()
    }
  }

  async function listPlaylistEntries(url) {
    const tool = await ensureYtdlp({ autoInstall: true })
    if (!tool) return null
    const cfg = store.getConfig()
    const bind = resolveBindIpv4(cfg.bindAddress)
    const buildArgs = (extra) => [
      '--flat-playlist',
      '-J',
      '--no-warnings',
      ...(bind ? ['--source-address', bind, '--force-ipv4'] : []),
      '--user-agent',
      DEFAULT_USER_AGENT,
      ...extra,
      '--',
      url,
    ]
    const res = await runYtdlp(tool.bin, buildArgs, { timeoutMs: 90_000 })
    if (res.code !== 0 || !res.stdout) return null
    try {
      const parsed = JSON.parse(res.stdout)
      if (!Array.isArray(parsed.entries)) return null
      return {
        title: parsed.title || 'Playlist',
        entries: parsed.entries
          .map((e, idx) => ({
            episode: idx + 1,
            title: e.title || `Folge ${idx + 1}`,
            url: e.url || (e.id ? `https://www.youtube.com/watch?v=${e.id}` : null),
          }))
          .filter((e) => Boolean(e.url)),
      }
    } catch {
      return null
    }
  }

  /** `nameFromPage`: Die Datei heißt wie das Video, weil der Auftrag noch keinen Titel hat. */
  async function downloadViaYtdlp({
    url,
    outputPathNoExt,
    nameFromPage = false,
    mode = 'video',
    videoPref = 'best',
    audioFormat = 'mp3',
    referer = null,
    maxBandwidthKbps = null,
    onProgress = null,
    signal = undefined,
    apart = true,
  }) {
    const wishes = arguments[0]
    const tool = await ensureYtdlp({ autoInstall: true })
    if (!tool) throw new Error('yt-dlp ist nicht installiert oder konnte nicht geladen werden.')
    const cfg = store.getConfig()
    const bind = resolveBindIpv4(cfg.bindAddress)
    const ffmpegBin = findFfmpeg()
    const maxHeight =
      videoPref === '1080p'
        ? 1080
        : videoPref === '720p'
          ? 720
          : videoPref === '480p'
            ? 480
            : videoPref === '360p'
              ? 360
              : 0

    let formatExpr
    if (mode === 'audio') {
      formatExpr = 'ba[ext=m4a]/ba/b'
    } else if (ffmpegBin) {
      formatExpr =
        maxHeight > 0
          ? `bv*[height<=${maxHeight}][vcodec^=avc1]+ba[ext=m4a]/b[height<=${maxHeight}][ext=mp4]/bv*[height<=${maxHeight}]+ba/b[height<=${maxHeight}]/b`
          : 'bv*[vcodec^=avc1]+ba[ext=m4a]/b[ext=mp4]/bv*+ba/b'
    } else {
      formatExpr =
        maxHeight > 0
          ? `b[height<=${maxHeight}][ext=mp4]/b[height<=${maxHeight}]/b[ext=mp4]/b`
          : 'b[ext=mp4]/b'
      // Gute Auflösungen gibt es oft nur mit Bild und Ton getrennt. Ohne FFmpeg fügt Sondra AD beides selbst zusammen.
      if (apart) formatExpr = `(bv*[vcodec^=avc1][ext=mp4][acodec=none]${maxHeight > 0 ? `[height<=${maxHeight}]` : ''},ba[ext=m4a])/${formatExpr}`
    }

    let refererOrigin = null
    if (referer) {
      try {
        refererOrigin = new URL(referer).origin
      } catch {}
    }

    const rateLimit = maxBandwidthKbps !== null ? Number(maxBandwidthKbps) || 0 : Number(cfg.maxBandwidthKbps) || 0
    // Prozentzeichen in Serien- oder Episodentiteln (z. B. „Mob Psycho 100%“) dürfen nicht als yt-dlp-Platzhalter gelten.
    const safeTemplateBase = outputPathNoExt.replaceAll('%', '%%')

    const buildArgs = (extra) => {
      const args = [
        '--newline',
        '--no-playlist',
        '--no-warnings',
        // Der eigene Lader von yt-dlp prüft die Zertifikate auch bei Streams; FFmpeg täte es nicht.
        '--downloader',
        'm3u8:native',
        ...(bind ? ['--source-address', bind, '--force-ipv4'] : []),
        '--user-agent',
        DEFAULT_USER_AGENT,
        '--socket-timeout',
        '25',
        '--retries',
        '4',
        '--fragment-retries',
        '4',
        ...(referer ? ['--referer', referer] : []),
        ...(refererOrigin ? ['--add-header', `Origin:${refererOrigin}`] : []),
        ...(rateLimit > 0 ? ['--limit-rate', `${rateLimit}K`] : []),
        ...(ffmpegBin ? ['--ffmpeg-location', ffmpegBin] : []),
        ...extra,
        '-f',
        formatExpr,
      ]

      if (mode === 'audio') {
        if (ffmpegBin && audioFormat && audioFormat !== 'original') {
          args.push('-x', '--audio-format', audioFormat === 'm4a' ? 'm4a' : audioFormat)
        }
      } else if (ffmpegBin) {
        args.push('--merge-output-format', 'mp4')
      }

      args.push(
        '-o',
        nameFromPage ? path.join(path.dirname(outputPathNoExt), '%(title).140B.%(ext)s') : `${safeTemplateBase}.%(ext)s`,
        '--',
        url,
      )
      return args
    }

    const parseLine = (line) => {
      const m = line.match(/\[download\]\s+(\d+(?:\.\d+)?)%\s+of\s+~?\s*([\d.]+)([KMGTP]?i?B)(?:\s+at\s+([\d.]+)([KMGTP]?i?B)\/s)?(?:\s+ETA\s+(\d+:\d+(?::\d+)?))?/i)
      if (!m || !onProgress) return
      const pct = Math.min(100, Math.max(0, Number(m[1])))
      const unitMult = (u) => {
        const up = String(u || '').toUpperCase()
        if (up.startsWith('G')) return 1024 ** 3
        if (up.startsWith('M')) return 1024 ** 2
        if (up.startsWith('K')) return 1024
        return 1
      }
      const total = Math.round(Number(m[2]) * unitMult(m[3]))
      const loaded = Math.round((pct / 100) * total)
      const speedBps = m[4] ? Math.round(Number(m[4]) * unitMult(m[5])) : 0
      let etaSeconds = null
      if (m[6]) {
        const parts = m[6].split(':').map(Number)
        etaSeconds = parts.length === 3 ? parts[0] * 3600 + parts[1] * 60 + parts[2] : parts[0] * 60 + parts[1]
      }
      onProgress({ pct, loaded, total, speedBps, etaSeconds })
    }

    const options = { timeoutMs: 4 * 60 * 60_000, signal, onStdoutLine: parseLine, onStderrLine: parseLine }
    let res = await runYtdlp(tool.bin, buildArgs, options)

    if (
      res.code !== 0 &&
      !signal?.aborted &&
      tool.bin === ownYtdlp &&
      !selfUpdatedYtdlp &&
      /unable to extract|nsig|signature extraction|requested format is not available|extractor error|please update|unsupported url/i.test(
        res.stderr,
      )
    ) {
      selfUpdatedYtdlp = true
      const upd = await runProcess(ownYtdlp, ['-U'], { timeoutMs: 120_000, signal })
      if (upd.code === 0 && !signal?.aborted) {
        cachedYtdlp = null
        res = await runYtdlp(tool.bin, buildArgs, options)
      }
    }

    if (res.code !== 0) {
      if (CERTIFICATE_ERROR_RE.test(res.stderr)) {
        throw new Error('Das Zertifikat des Servers ist ungültig. Sondra AD lädt von dort nichts, weil jemand mitlesen könnte.')
      }
      const lines = res.stderr.trim().split('\n')
      const errLine =
        lines.filter((l) => /error/i.test(l) && !/Traceback|File "|DownloadError:/i.test(l)).pop() ||
        lines.pop() ||
        `yt-dlp Fehlercode ${res.code}`
      throw new Error(errLine.replace(/^ERROR:\s*(?:\[[^\]]+\]\s*)?/, '').slice(0, 240))
    }

    const dir = path.dirname(outputPathNoExt)
    const basePrefix = path.basename(outputPathNoExt) + '.'
    const dirFiles = fs
      .readdirSync(dir)
      .filter((name) => !name.endsWith('.part') && !name.endsWith('.ytdl') && !name.endsWith('.tmp'))
      .map((name) => ({ name, full: path.join(dir, name) }))
      .filter(({ full }) => {
        try {
          return fs.statSync(full).isFile() && fs.statSync(full).size > 0
        } catch {
          return false
        }
      })
      .sort((a, b) => fs.statSync(b.full).size - fs.statSync(a.full).size)
    const exactMatch = dirFiles.find(({ name }) => nameFromPage || name.startsWith(basePrefix))
    const created = (exactMatch ?? dirFiles[0])?.full

    if (!created || !fs.existsSync(created)) {
      throw new Error('yt-dlp hat keine Ausgabedatei erzeugt.')
    }
    if (ffmpegBin || !apart || mode === 'audio') return created

    const mine = dirFiles.filter(({ name }) => path.parse(name).name === path.parse(nameFromPage ? created : outputPathNoExt + '.x').name)
    const picture = mine.find(({ name }) => name.endsWith('.mp4'))?.full
    const sound = mine.find(({ name }) => name.endsWith('.m4a'))?.full
    if (picture && !sound && (await hasSound(picture))) return picture
    if (!picture && !sound) return created
    const both = `${created}.paar`
    const packed = Boolean(picture && sound) && (await packMp4({ inputFiles: [picture, sound], outputFile: both, signal }))
    for (const file of [picture, sound]) if (file) fs.rmSync(file, { force: true })
    if (packed) {
      fs.renameSync(both, picture)
      return picture
    }
    if (signal?.aborted) throw new Error('Abgebrochen')
    return downloadViaYtdlp({ ...wishes, apart: false })
  }

  /** So entsteht das gewünschte Tonformat; „original“ kopiert die Tonspur, wenn es geht. */
  const AUDIO_CODECS = {
    mp3: [['-c:a', 'libmp3lame', '-b:a', '192k']],
    opus: [['-c:a', 'libopus', '-compression_level', '4', '-b:a', '160k']],
    flac: [['-c:a', 'flac']],
    wav: [['-c:a', 'pcm_s16le']],
    m4a: [['-c:a', 'aac', '-b:a', '192k']],
    original: [['-c:a', 'copy'], ['-c:a', 'aac', '-b:a', '192k']],
  }

  /** Nimmt nur den Ton aus einer geladenen Folge. */
  async function extractAudio({ inputFile, outputFile, audioFormat = 'original', signal }) {
    const bin = findFfmpeg()
    if (!bin) return /\.m4a$/i.test(outputFile) && packMp4({ inputFiles: [inputFile], outputFile, audioOnly: true, signal })
    for (const codec of AUDIO_CODECS[audioFormat] ?? AUDIO_CODECS.m4a) {
      const args = ['-y', '-i', inputFile, '-map', '0:a:0', '-vn', ...codec, outputFile]
      const res = await runProcess(bin, args, { timeoutMs: 60 * 60_000, signal })
      if (res.code === 0 && fs.existsSync(outputFile) && fs.statSync(outputFile).size > 0) return true
      fs.rmSync(outputFile, { force: true })
      if (signal?.aborted) break
    }
    return false
  }

  /**
   * Streams, die Sondra AD nicht selbst zusammensetzen kann (seltene Formate, andere Verschlüsselung). FFmpeg prüft bei den
   * Teilen eines Streams keine Zertifikate. Bei https übernimmt deshalb yt-dlp.
   */
  async function remuxHlsWithFfmpeg({ m3u8Url, referer, outputFile, mode = 'video', audioFormat = 'mp3', signal }) {
    const bin = /^http:/i.test(m3u8Url) && findFfmpeg()
    if (!bin) return false
    let originHeader = null
    if (referer) {
      try {
        originHeader = `Origin: ${new URL(referer).origin}`
      } catch {}
    }
    const headersArg = [
      `User-Agent: ${DEFAULT_USER_AGENT}`,
      ...(referer ? [`Referer: ${referer}`] : []),
      ...(originHeader ? [originHeader] : []),
    ].join('\r\n') + '\r\n'

    const codecAttempts =
      mode === 'audio'
        ? (AUDIO_CODECS[audioFormat === 'original' ? 'm4a' : audioFormat] ?? AUDIO_CODECS.m4a).map((c) => ['-vn', ...c])
        : [
            ['-c', 'copy', '-bsf:a', 'aac_adtstoasc'],
            ['-c', 'copy'],
            ['-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k'],
          ]

    for (const codecArgs of codecAttempts) {
      try {
        fs.rmSync(outputFile, { force: true })
      } catch {}
      const args = ['-y', '-headers', headersArg, '-i', m3u8Url, ...codecArgs]
      if (/\.(?:mp4|m4v|m4a|mov)$/i.test(outputFile)) args.push('-movflags', '+faststart')
      args.push(outputFile)
      const res = await runProcess(bin, args, { timeoutMs: 3 * 60 * 60_000, signal })
      if (res.code === 0 && fs.existsSync(outputFile) && fs.statSync(outputFile).size > 0) return true
      try {
        fs.rmSync(outputFile, { force: true })
      } catch {}
      if (signal?.aborted) return false
    }
    return false
  }

  /**
   * Packt eine bereits geladene Datei (z. B. MPEG-TS aus HLS-Segmenten oder fragmentiertes MP4)
   * ohne Neukodierung in ein normales MP4 mit vorgezogenem Index um, damit Google Drive,
   * Browser und Windows-Player sie direkt abspielen können. Klappt das Kopieren der
   * Tonspur nicht, wird nur der Ton nach AAC umgewandelt. Ohne FFmpeg packt Sondra AD selbst um.
   */
  async function remuxToMp4({ inputFile, outputFile, signal }) {
    const bin = findFfmpeg()
    if (!bin) return packMp4({ inputFiles: [inputFile], outputFile, signal })
    const attempt = async (audioArgs) => {
      try {
        fs.rmSync(outputFile, { force: true })
      } catch {}
      const args = [
        '-y',
        '-i',
        inputFile,
        '-map',
        '0:v:0?',
        '-map',
        '0:a?',
        '-c:v',
        'copy',
        ...audioArgs,
        '-movflags',
        '+faststart',
        outputFile,
      ]
      const res = await runProcess(bin, args, { timeoutMs: 2 * 60 * 60_000, signal })
      return res.code === 0 && fs.existsSync(outputFile) && fs.statSync(outputFile).size > 0
    }
    if (await attempt(['-c:a', 'copy', '-bsf:a', 'aac_adtstoasc'])) return true
    if (signal?.aborted) return false
    if (await attempt(['-c:a', 'copy'])) return true
    if (signal?.aborted) return false
    if (await attempt(['-c:a', 'aac', '-b:a', '192k'])) return true
    try {
      fs.rmSync(outputFile, { force: true })
    } catch {}
    return false
  }

  async function compressVideoForArchive({ inputFile, outputFile, maxHeight = 720, useGpu = true, signal }) {
    const bin = findFfmpeg()
    if (!bin) return false
    const gpu = useGpu ? detectGpuEncoder() : null
    const scaleFilter = `scale='min(1280,iw)':'min(${maxHeight},ih)':force_original_aspect_ratio=decrease:force_divisible_by=2`

    const runEncode = async (encoder) => {
      const args = [
        '-y',
        '-i',
        inputFile,
        '-vf',
        scaleFilter,
        '-c:v',
        encoder,
        ...(encoder === 'libx264' ? ['-preset', 'medium', '-crf', '26'] : ['-b:v', '1400k']),
        '-c:a',
        'aac',
        '-b:a',
        '128k',
        '-movflags',
        '+faststart',
        outputFile,
      ]
      const res = await runProcess(bin, args, { timeoutMs: 2 * 60 * 60_000, signal })
      return res.code === 0 && fs.existsSync(outputFile) && fs.statSync(outputFile).size > 0
    }

    if (gpu) {
      const ok = await runEncode(gpu)
      if (ok) return true
    }
    return runEncode('libx264')
  }

  async function getToolsStatus() {
    const ytdlp = await locateYtdlp()
    const ffmpeg = findFfmpeg()
    const gpuEncoder = ffmpeg ? detectGpuEncoder() : null
    return {
      ytdlpAvailable: Boolean(ytdlp),
      ytdlpVersion: ytdlp?.version || null,
      ytdlpPath: ytdlp?.bin || null,
      ffmpegAvailable: Boolean(ffmpeg),
      ffmpegPath: ffmpeg || null,
      gpuEncoder,
      adapters: listNetworkAdapters(),
    }
  }

  return {
    /** Beim Beenden: Kein Hilfsprogramm läuft weiter. */
    stop: () => running.forEach(killTree),
    locateYtdlp,
    ensureYtdlp,
    installYtdlp,
    findFfmpeg,
    detectGpuEncoder,
    listPlaylistEntries,
    downloadViaYtdlp,
    extractAudio,
    remuxHlsWithFfmpeg,
    remuxToMp4,
    compressVideoForArchive,
    getToolsStatus,
  }
}
