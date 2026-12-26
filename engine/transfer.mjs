/**
 * Dateien laden – wie in Sondra 1.3.11 in mehreren Stücken gleichzeitig, wenn der Server es
 * zulässt, sonst in einem Zug. Reißt eine Verbindung ab, geht es an derselben Stelle weiter.
 * HLS-Streams holen mehrere Segmente nebeneinander und schreiben sie der Reihe nach.
 */

import crypto from 'node:crypto'
import { setMaxListeners } from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import { DEFAULT_USER_AGENT, boundedFetch, leadsHome } from '../api/extractors.js'
import { sniffMediaBuffer } from './mediaCheck.mjs'
import { packMp4 } from './mp4.mjs'

export const PART_BYTES = 4 * 1024 * 1024
export const CONNECTIONS = 4
const HLS_CONNECTIONS = 6
const TRIES = 3

const abortError = () => new Error('Abgebrochen')

function pause(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError())
    const onAbort = () => {
      clearTimeout(timer)
      reject(abortError())
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

class HttpError extends Error {
  constructor(status, what = 'Laden des Streams') {
    super(`HTTP ${status} beim ${what}`)
    this.status = status
  }
}

/** Eine Adresse aus einer Wiedergabeliste. Eine Liste aus dem Internet darf nicht ins Heimnetz zeigen. */
function linkIn(uri, base) {
  if (leadsHome(base, uri)) throw new Error('Der Stream führt ins eigene Netz.')
  return new URL(uri, base).href
}

/** Ob ein zweiter Versuch Sinn hat: Störung ja, abgelaufener oder gesperrter Link nein. */
const worthRetrying = (err) => !err?.status || err.status >= 500 || err.status === 429 || err.status === 408

export function buildStreamHeaders(referer) {
  let origin = null
  try {
    if (referer) origin = new URL(referer).origin
  } catch {}
  return {
    'User-Agent': DEFAULT_USER_AGENT,
    ...(referer ? { Referer: referer } : {}),
    ...(origin ? { Origin: origin } : {}),
  }
}

/**
 * Ein Tempolimit für alles, was gerade lädt: Es gilt für alle Downloads zusammen und wird bei
 * jedem Stück neu gefragt – ein geändertes Limit oder das Nachtfenster wirkt also sofort.
 */
export function createSpeedLimit(limitKbps) {
  let paidUntil = 0
  return async (bytes, signal) => {
    const kbps = limitKbps()
    if (!(kbps > 0)) {
      paidUntil = 0
      return
    }
    paidUntil = Math.max(paidUntil, Date.now()) + (bytes / (kbps * 1024)) * 1000
    const due = paidUntil
    while (due - Date.now() > 40 && limitKbps() > 0) await pause(Math.min(500, due - Date.now()), signal)
  }
}

/** Fortschritt höchstens fünfmal je Sekunde, Tempo und Restzeit aus den letzten Sekunden. */
function createMeter(onProgress) {
  const marks = [{ at: Date.now(), loaded: 0 }]
  let last = 0
  return (loaded, total, pct, force = false) => {
    if (!onProgress) return
    const now = Date.now()
    if (!force && now - last < 200) return
    last = now
    marks.push({ at: now, loaded })
    while (marks.length > 2 && now - marks[0].at > 5000) marks.shift()
    const speedBps = Math.max(0, Math.round((loaded - marks[0].loaded) / Math.max(0.2, (now - marks[0].at) / 1000)))
    onProgress({
      pct,
      loaded,
      total,
      speedBps,
      etaSeconds: total > loaded && speedBps > 0 ? Math.round((total - loaded) / speedBps) : null,
    })
  }
}

/** Die Bereiche ab `from`, beide Enden eingeschlossen. */
export function planParts(total, size = PART_BYTES, from = 0) {
  const parts = []
  for (let start = from; start < total; start += size) parts.push({ start, end: Math.min(total, start + size) - 1 })
  return parts
}

async function* chunksOf(reader, first = null, endedAlready = false) {
  let ended = endedAlready
  try {
    if (first) yield first
    if (ended) return
    for (;;) {
      const { done, value } = await reader.read()
      if (done) {
        ended = true
        return
      }
      if (value?.byteLength) yield value
    }
  } finally {
    if (!ended) await reader.cancel().catch(() => {})
  }
}

async function readAll(chunks) {
  const parts = []
  for await (const chunk of chunks) parts.push(chunk)
  return Buffer.concat(parts)
}

const rangeOf = (res) => {
  const m = res.status === 206 ? /bytes\s+(\d+)-(\d+)\/(\d+)/i.exec(res.headers.get('content-range') || '') : null
  return m ? { start: Number(m[1]), end: Number(m[2]), total: Number(m[3]) } : null
}

/** Ein eigener Abbruch zusätzlich zum fremden: Scheitert ein Teil, hören die anderen mit auf. */
function linkedStop(signal) {
  const stop = new AbortController()
  const either = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal
  setMaxListeners(0, either)
  return { stop: () => stop.abort(), either }
}

/** In Stücken ging es nicht (Server mischt Fassungen, sperrt Teilanfragen …): dann in einem Zug. */
class PartsFailed extends Error {}

/**
 * Der Rest einer Datei in mehreren Verbindungen, jedes Stück gleich an seine Stelle auf der
 * Platte. Lässt der Server weniger Verbindungen zu, geben die überzähligen ihr Stück zurück.
 */
async function writeParts(file, url, { head, range, etag, headers, localAddress, limit, signal, report, partBytes, connections }) {
  const { stop, either } = linkedStop(signal)
  const queue = [{ start: 0, end: range.end, body: head }, ...planParts(range.total, partBytes, range.end + 1)]
  let working = Math.min(connections, queue.length)
  let loaded = 0

  const open = async (part) => {
    const res = await boundedFetch(url, {
      headers: { ...headers, Range: `bytes=${part.start}-${part.end}` },
      localAddress,
      signal: either,
      timeout: 30_000,
    })
    const got = rangeOf(res)
    const sameFile = got && got.total === range.total && got.start === part.start && (!etag || (res.headers.get('etag') ?? etag) === etag)
    if (res.ok && sameFile) return chunksOf(res.body.getReader())
    void res.body?.cancel().catch(() => {})
    throw res.ok ? new PartsFailed('Der Server schickte ein anderes Stück der Datei.') : new HttpError(res.status)
  }

  const fill = async (part) => {
    let misses = 0
    while (part.start <= part.end) {
      const from = part.start
      let problem = null
      try {
        const body = part.body ?? (await open(part))
        delete part.body
        for await (const raw of body) {
          if (either.aborted) throw abortError()
          const chunk = raw.subarray(0, part.end - part.start + 1)
          if (chunk.byteLength === 0) continue
          await file.write(chunk, 0, chunk.byteLength, part.start)
          part.start += chunk.byteLength
          loaded += chunk.byteLength
          report(loaded, range.total)
          await limit(chunk.byteLength, either)
        }
      } catch (err) {
        if (either.aborted || err instanceof PartsFailed || !worthRetrying(err)) throw err
        problem = err
      }
      // Kam etwas an, zählt der nächste Fehlversuch wieder von vorn.
      misses = part.start > from ? (problem ? 1 : 0) : misses + 1
      if (misses >= TRIES) throw problem ?? new Error('Der Server schickte keine Daten mehr.')
      if (misses > 0 && part.start <= part.end) await pause(700 * misses, either)
    }
  }

  const work = async () => {
    for (let part = queue.shift(); part; part = queue.shift()) {
      try {
        await fill(part)
      } catch (err) {
        if (either.aborted || err instanceof PartsFailed || working === 1) throw err
        working -= 1
        queue.unshift(part)
        return
      }
    }
    working -= 1
  }

  const workers = Array.from({ length: working }, work)
  try {
    await Promise.all(workers)
  } catch (err) {
    stop()
    await Promise.allSettled(workers)
    throw err instanceof PartsFailed ? err : new PartsFailed(err?.message ?? 'Laden in Stücken fehlgeschlagen')
  }
}

/**
 * Lädt eine Adresse in eine Datei und gibt deren Pfad zurück. Liefert der Hoster statt eines
 * Videos eine Wiedergabeliste, wird der Stream geladen; eine Webseite ist ein Fehler.
 */
export async function downloadToFile(
  url,
  destFile,
  {
    referer,
    localAddress,
    limit = async () => {},
    maxHeight = 0,
    onProgress,
    signal,
    partBytes = PART_BYTES,
    connections = CONNECTIONS,
  } = {},
) {
  const headers = buildStreamHeaders(referer)
  const get = (extra = {}) => boundedFetch(url, { headers: { ...headers, ...extra }, localAddress, signal, timeout: 30_000 })
  // HLS-Segmente sind MPEG-TS – niemals unter ".mp4" ablegen, sonst ist die Datei
  // für Drive, Browser und Windows-Player unbrauchbar. Später wird sie umgepackt.
  const hlsDest = /\.ts$/i.test(destFile) ? destFile : destFile.replace(/\.[^./\\]+$/, '') + '.ts'
  const isPlaylistUrl = /\.m3u8(?:$|\?)/i.test(url)

  const attempt = async (inParts) => {
    const wantParts = inParts && !isPlaylistUrl
    let res = await get(wantParts ? { Range: `bytes=0-${partBytes - 1}` } : {})
    if (!res.ok && wantParts && res.status !== 404 && res.status !== 410) {
      // Manche Server lehnen Teilanfragen ganz ab, liefern die Datei am Stück aber gern.
      void res.body?.cancel().catch(() => {})
      res = await get()
    }
    if (!res.ok) throw new HttpError(res.status)
    const reader = res.body?.getReader()
    if (!reader) throw new Error('Stream enthielt keine Daten.')

    // Bis zu 4096 Bytes einsammeln, damit auch sehr kleine erste TCP-Pakete sauber erkannt werden.
    const headChunks = []
    let headBytes = 0
    let headEnded = false
    while (headBytes < 4096) {
      const { done, value } = await reader.read()
      if (done) {
        headEnded = true
        break
      }
      if (value?.byteLength) {
        headChunks.push(value)
        headBytes += value.byteLength
      }
    }
    if (headBytes === 0) throw new Error('Empfangene Datei war leer (0 Bytes).')
    const first = headChunks.length === 1 ? headChunks[0] : Buffer.concat(headChunks)

    // Erste Bytes ansehen: Manche Hoster schicken die m3u8-Liste ohne passenden Content-Type.
    const kind = sniffMediaBuffer(Buffer.from(first.buffer, first.byteOffset, Math.min(first.byteLength, 4096)))
    const listed = /mpegurl/i.test(res.headers.get('content-type') || '') || isPlaylistUrl
    if (kind === 'playlist') {
      const text = (await readAll(chunksOf(reader, first, headEnded))).toString('utf8')
      return downloadHlsSegmentsNative(text, res.url || url, hlsDest, { referer, localAddress, limit, maxHeight, onProgress, signal })
    }
    if (kind === 'html' || listed) {
      if (!headEnded) await reader.cancel().catch(() => {})
      throw new Error(
        kind === 'html'
          ? 'Hoster lieferte statt eines Videos eine Webseite (vermutlich gesperrt oder abgelaufen).'
          : 'Hoster lieferte statt eines Videos eine ungültige Wiedergabeliste.',
      )
    }

    const range = rangeOf(res)
    if (res.status === 206 && range?.start !== 0) {
      if (!headEnded) await reader.cancel().catch(() => {})
      throw new PartsFailed('Der Server nennt die Größe der Datei nicht.')
    }
    const total = range?.total ?? (Number(res.headers.get('content-length')) || 0)
    const meter = createMeter(onProgress)
    const report = (loaded, size) => meter(loaded, size, size > 0 ? Math.min(99, Math.round((loaded / size) * 100)) : 0)

    fs.mkdirSync(path.dirname(destFile), { recursive: true })
    const file = await fs.promises.open(destFile, 'w')
    try {
      if (range && range.total > range.end + 1) {
        await writeParts(file, res.url || url, {
          head: chunksOf(reader, first, headEnded),
          range,
          etag: res.headers.get('etag'),
          headers,
          localAddress,
          limit,
          signal,
          report,
          partBytes,
          connections,
        })
      } else {
        let loaded = 0
        for await (const chunk of chunksOf(reader, first, headEnded)) {
          if (signal?.aborted) throw abortError()
          await file.write(chunk, 0, chunk.byteLength, loaded)
          loaded += chunk.byteLength
          report(loaded, total)
          await limit(chunk.byteLength, signal)
        }
      }
    } finally {
      await file.close()
    }
    return destFile
  }

  try {
    return await attempt(true).catch((err) => {
      if (err instanceof PartsFailed && !signal?.aborted) {
        fs.rmSync(destFile, { force: true })
        return attempt(false)
      }
      throw err
    })
  } catch (err) {
    fs.rmSync(destFile, { force: true })
    throw signal?.aborted ? abortError() : err
  }
}

const attr = (line, name) => (new RegExp(`${name}="([^"]+)"`, 'i').exec(line) ?? new RegExp(`${name}=([^,\\s"]+)`, 'i').exec(line))?.[1]

/** „<Länge>[@<Beginn>]“ aus der Liste als HTTP-Bereich; ohne Beginn schließt er an den vorigen an. */
function byteRange(text, url, previous) {
  const m = /^(\d+)(?:@(\d+))?/.exec(String(text || '').trim())
  if (!m) return null
  const start = m[2] !== undefined ? Number(m[2]) : previous?.url === url && previous.range ? previous.range.end + 1 : 0
  return { start, end: start + Number(m[1]) - 1 }
}

export async function downloadHlsSegmentsNative(
  playlistText,
  baseUrl,
  destFile,
  { referer, localAddress, maxBandwidthKbps = 0, limit, onProgress, signal, maxHeight = 0, connections = HLS_CONNECTIONS } = {},
) {
  let activeText = playlistText
  let activeBase = baseUrl
  const headers = buildStreamHeaders(referer)
  const pace = limit ?? createSpeedLimit(() => maxBandwidthKbps)
  const linesOf = (text) =>
    String(text)
      .split(/\r?\n/)
      .map((line) => line.trim())

  const masterLines = linesOf(activeText)
  /** Tonspuren, die in einer eigenen Liste stehen; die übliche zuerst. */
  const sounds = masterLines
    .filter((l) => l.startsWith('#EXT-X-MEDIA') && /TYPE=AUDIO/i.test(l) && attr(l, 'URI'))
    .sort((a, b) => Number(/DEFAULT=YES/i.test(b)) - Number(/DEFAULT=YES/i.test(a)))
  let sound = null

  const variants = []
  for (let i = 0; i < masterLines.length; i += 1) {
    if (!masterLines[i].startsWith('#EXT-X-STREAM-INF')) continue
    const nextUri = masterLines.slice(i + 1).find((l) => l && !l.startsWith('#'))
    if (!nextUri) continue
    variants.push({
      height: Number(/RESOLUTION=\d+x(\d+)/i.exec(masterLines[i])?.[1]) || 0,
      bandwidth: Number(/[:,]\s*BANDWIDTH=(\d+)/i.exec(masterLines[i])?.[1]) || 0,
      sound: /[:,]\s*AUDIO="([^"]+)"/i.exec(masterLines[i])?.[1] ?? null,
      url: linkIn(nextUri, activeBase),
    })
  }

  if (variants.length > 0) {
    variants.sort((a, b) => b.height - a.height || b.bandwidth - a.bandwidth)
    let ordered = variants
    if (maxHeight > 0) {
      const fitting = variants.filter((v) => v.height > 0 && v.height <= maxHeight)
      if (fitting.length > 0) {
        ordered = [...fitting, ...variants.filter((v) => !fitting.includes(v))]
      } else {
        const positive = variants.filter((v) => v.height > 0).sort((a, b) => a.height - b.height || a.bandwidth - b.bandwidth)
        ordered = positive.length > 0 ? [...positive, ...variants.filter((v) => v.height <= 0)] : variants
      }
    }
    let lastVariantErr = null
    let loadedVariant = false
    for (const chosen of ordered) {
      if (signal?.aborted) throw abortError()
      try {
        const subRes = await boundedFetch(chosen.url, { headers, localAddress, signal })
        if (!subRes.ok) {
          void subRes.body?.cancel().catch(() => {})
          lastVariantErr = new HttpError(subRes.status, 'Laden der HLS-Variante')
          continue
        }
        activeText = await subRes.text()
        activeBase = subRes.url || chosen.url
        const own = chosen.sound && sounds.find((l) => attr(l, 'GROUP-ID') === chosen.sound)
        // Steht dort dieselbe Liste, ist es eine Fassung nur mit Ton und sonst nichts dabei.
        sound = own ? linkIn(attr(own, 'URI'), baseUrl) : null
        if (sound === chosen.url) sound = null
        loadedVariant = true
        break
      } catch (err) {
        if (signal?.aborted) throw abortError()
        lastVariantErr = err
      }
    }
    if (!loadedVariant) throw lastVariantErr || new Error('Keine HLS-Variante erreichbar.')
  }

  let mediaSequence = 0
  let currentMap = null
  let currentKey = null
  let nextRange = null
  const segments = []

  for (const line of linesOf(activeText)) {
    if (!line) continue
    if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      mediaSequence = Number(/:(\d+)/.exec(line)?.[1]) || 0
    } else if (line.startsWith('#EXT-X-MAP:')) {
      const uri = attr(line, 'URI')
      if (uri) {
        const url = linkIn(uri, activeBase)
        currentMap = { url, range: byteRange(attr(line, 'BYTERANGE'), url) }
      }
    } else if (line.startsWith('#EXT-X-KEY:')) {
      const method = (attr(line, 'METHOD') ?? 'NONE').toUpperCase()
      const uri = attr(line, 'URI')
      if (method === 'NONE') currentKey = null
      else if (method !== 'AES-128') throw new Error(`Nicht unterstützte HLS-Verschlüsselung: ${method}`)
      else if (!uri) throw new Error('HLS-Schlüsseladresse fehlt.')
      else currentKey = { uri: linkIn(uri, activeBase), ivHex: /IV=0x([0-9a-fA-F]+)/i.exec(line)?.[1] ?? null }
    } else if (line.startsWith('#EXT-X-BYTERANGE:')) {
      nextRange = line.slice('#EXT-X-BYTERANGE:'.length)
    } else if (!line.startsWith('#')) {
      const url = linkIn(line, activeBase)
      segments.push({
        url,
        range: nextRange ? byteRange(nextRange, url, segments.at(-1)) : null,
        seq: mediaSequence + segments.length,
        key: currentKey,
        map: currentMap,
      })
      nextRange = null
    }
  }

  if (segments.length === 0) throw new Error('HLS-Wiedergabeliste enthält keine Segmente.')

  const hasFmp4 = segments.some((s) => s.map || /\.(?:m4s|mp4|cmfv)(?:$|\?)/i.test(s.url))
  const actualDestFile = hasFmp4 && destFile.endsWith('.ts') ? `${destFile.slice(0, -3)}.mp4` : destFile

  const { stop, either } = linkedStop(signal)

  const fetchBuffer = async ({ url, range }, label) => {
    for (let attempt = 1; ; attempt += 1) {
      if (either.aborted) throw abortError()
      try {
        const res = await boundedFetch(url, {
          headers: { ...headers, ...(range ? { Range: `bytes=${range.start}-${range.end}` } : {}) },
          localAddress,
          signal: either,
          timeout: 25_000,
        })
        if (!res.ok) {
          void res.body?.cancel().catch(() => {})
          throw new HttpError(res.status, `Laden von ${label}`)
        }
        const chunks = []
        for await (const chunk of chunksOf(res.body.getReader())) {
          chunks.push(chunk)
          await pace(chunk.byteLength, either)
        }
        const whole = Buffer.concat(chunks)
        return range && res.status !== 206 ? whole.subarray(range.start, range.end + 1) : whole
      } catch (err) {
        if (either.aborted) throw abortError()
        if (attempt >= TRIES || !worthRetrying(err)) throw err
        await pause(350 * attempt, either)
      }
    }
  }

  const keys = new Map()
  const decryptBuffer = async (buf, key, seq) => {
    if (!key) return buf
    if (!keys.has(key.uri)) keys.set(key.uri, fetchBuffer({ url: key.uri }, 'HLS-Schlüssel'))
    const keyBuf = await keys.get(key.uri)
    if (keyBuf.byteLength !== 16) throw new Error(`Ungültige HLS-Schlüssellänge (${keyBuf.byteLength} Bytes)`)
    const iv = Buffer.alloc(16)
    if (key.ivHex) Buffer.from(key.ivHex.padStart(32, '0').slice(-32), 'hex').copy(iv)
    else iv.writeBigUInt64BE(BigInt(seq), 8)
    const decipher = crypto.createDecipheriv('aes-128-cbc', keyBuf, iv)
    return Buffer.concat([decipher.update(buf), decipher.final()])
  }

  const sameMap = (a, b) => a?.url === b?.url && a?.range?.start === b?.range?.start
  const load = async (idx) => {
    const seg = segments[idx]
    const parts = []
    if (seg.map && !sameMap(seg.map, segments[idx - 1]?.map)) {
      const rawMap = await fetchBuffer(seg.map, 'HLS-Init-Segment')
      parts.push(seg.key?.ivHex ? await decryptBuffer(rawMap, seg.key, seg.seq) : rawMap)
    }
    parts.push(await decryptBuffer(await fetchBuffer(seg, `HLS-Segment ${idx + 1}/${segments.length}`), seg.key, seg.seq))
    return Buffer.concat(parts)
  }

  fs.mkdirSync(path.dirname(actualDestFile), { recursive: true })
  const file = await fs.promises.open(actualDestFile, 'w')
  const meter = createMeter(onProgress)
  const ahead = new Map()
  let started = 0
  let written = 0
  try {
    for (let idx = 0; idx < segments.length; idx += 1) {
      for (; started < Math.min(segments.length, idx + connections); started += 1) {
        const loading = load(started)
        loading.catch(() => {})
        ahead.set(started, loading)
      }
      const buf = await ahead.get(idx)
      ahead.delete(idx)
      await file.write(buf, 0, buf.byteLength, written)
      written += buf.byteLength
      const done = idx + 1
      meter(written, Math.round((written / done) * segments.length), Math.round((done / segments.length) * 100), done === segments.length)
    }
    await file.close()
  } catch (err) {
    stop()
    await Promise.allSettled(ahead.values())
    await file.close().catch(() => {})
    fs.rmSync(actualDestFile, { force: true })
    throw signal?.aborted ? abortError() : err
  }
  if (!sound) return actualDestFile

  // Der Ton kommt getrennt: Er wird dazugeladen und beides in ein MP4 gepackt.
  const base = destFile.replace(/\.[^./\\]+$/, '')
  const parts = [actualDestFile]
  const packed = `${base}.paar.mp4`
  try {
    const res = await boundedFetch(sound, { headers, localAddress, signal, timeout: 25_000 })
    if (!res.ok) {
      void res.body?.cancel().catch(() => {})
      throw new HttpError(res.status, 'Laden der Tonspur')
    }
    parts.push(await downloadHlsSegmentsNative(await res.text(), res.url || sound, `${base}.ton.ts`, { referer, localAddress, limit: pace, signal, connections }))
    if (!(await packMp4({ inputFiles: parts, outputFile: packed, signal }))) throw new Error('Bild und Ton ließen sich nicht zusammenfügen.')
  } catch (err) {
    throw signal?.aborted ? abortError() : err
  } finally {
    for (const part of parts) fs.rmSync(part, { force: true })
  }
  fs.renameSync(packed, `${base}.mp4`)
  return `${base}.mp4`
}
