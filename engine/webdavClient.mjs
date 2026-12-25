import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import { pipeline } from 'node:stream/promises'

/** So lange darf beim Hochladen gar nichts passieren. Manche Server ordnen eine große Datei erst ein, bevor sie antworten. */
const SILENCE_MS = 10 * 60_000

function buildAuthHeader(username, password) {
  if (!username && !password) return {}
  const token = Buffer.from(`${username || ''}:${password || ''}`, 'utf8').toString('base64')
  return { Authorization: `Basic ${token}` }
}

/** Wie `fetch`. Ist der Server nicht zu erreichen, steht das so da; der Code dahinter ist für die Fehlersuche. */
async function ask(address, init) {
  try {
    return await fetch(address, init)
  } catch (err) {
    if (init.signal?.aborted) throw err
    throw new Error(`Der WebDAV-Server ist nicht erreichbar (${err.cause?.code ?? err.message}).`, { cause: err })
  }
}

function joinWebdavUrl(baseUrl, ...segments) {
  const cleanBase = String(baseUrl || '').trim().replace(/\/+$/, '')
  const encoded = segments
    .flatMap((s) => String(s || '').split('/'))
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => encodeURIComponent(s))
  return encoded.length > 0 ? `${cleanBase}/${encoded.join('/')}` : cleanBase
}

async function ensureWebdavDir(baseUrl, dirSegments, authHeaders, signal) {
  const acc = []
  for (const seg of dirSegments) {
    acc.push(seg)
    const dirUrl = joinWebdavUrl(baseUrl, ...acc)
    const res = await ask(dirUrl, {
      method: 'MKCOL',
      headers: authHeaders,
      signal,
    })
    if (!res.ok && res.status !== 405 && res.status !== 301 && res.status !== 409) {
      throw new Error(`WebDAV MKCOL fehlgeschlagen (${res.status}) für ${acc.join('/')}`)
    }
  }
}

export async function testWebdavConnection({ url, username = '', password = '', basePath = '/Sondra' } = {}) {
  const cleanUrl = String(url || '').trim()
  if (!cleanUrl) throw new Error('Keine WebDAV-URL angegeben.')
  const authHeaders = buildAuthHeader(username, password)
  const target = joinWebdavUrl(cleanUrl, basePath)
  const res = await ask(target, {
    method: 'OPTIONS',
    headers: authHeaders,
  })
  if (res.status === 401 || res.status === 403) {
    throw new Error(`WebDAV-Anmeldung abgelehnt (HTTP ${res.status}).`)
  }
  if (!res.ok && res.status !== 404 && res.status !== 405) {
    throw new Error(`WebDAV nicht erreichbar (HTTP ${res.status}).`)
  }
  return { ok: true, status: res.status, url: target }
}

/** Die Ordner auf dem Server, vom eingestellten an. */
export const webdavFolders = (basePath, segments) => [...String(basePath || '').split('/'), ...segments].map((s) => String(s || '').trim()).filter(Boolean)

/** Wie groß diese Datei auf dem Server ist: `null`, wenn es sie nicht gibt; 0, wenn er die Größe nicht nennt. */
export async function webdavFileSize({ url, username = '', password = '', relPath, signal } = {}) {
  const res = await ask(joinWebdavUrl(url, relPath), {
    method: 'HEAD',
    headers: buildAuthHeader(username, password),
    signal,
  })
  return res.ok ? Number(res.headers.get('content-length')) || 0 : null
}

/**
 * Schickt eine Datei, Stück für Stück von der Festplatte. `fetch` taugt dafür nicht: Es behält alles Gesendete im
 * Arbeitsspeicher, falls eine Umleitung kommt. Bei einem Film wären das mehrere Gigabyte.
 */
async function putFile(address, file, { size, headers, onProgress, signal }) {
  const target = new URL(address)
  const protocol = target.protocol === 'https:' ? https : http
  // Eine eigene Verbindung, die offen bleibt, bis die Antwort da ist: Mit „close“ schlössen manche Server sie schon, während
  // noch gesendet wird, und die Antwort ginge verloren.
  const agent = new protocol.Agent({ keepAlive: true })
  const req = protocol.request(target, { method: 'PUT', headers: { ...headers, 'content-length': String(size) }, agent, signal })
  req.setTimeout(SILENCE_MS, () => req.destroy(new Error('Der WebDAV-Server antwortet nicht mehr.')))
  const answer = new Promise((resolve, reject) => req.once('response', resolve).on('error', reject))
  let bytes = 0
  const sent = pipeline(
    fs.createReadStream(file, { highWaterMark: 1024 * 1024 }),
    async function* count(chunks) {
      for await (const chunk of chunks) {
        bytes += chunk.byteLength
        yield chunk
        onProgress?.(bytes, size)
      }
    },
    req,
  )
  // Bricht es ab, sagt das auch `answer`.
  sent.catch(() => {})
  try {
    const res = await answer
    res.on('error', () => {}).resume()
    // Lehnt der Server ab, braucht er den Rest nicht mehr.
    if (res.statusCode < 300 && bytes < size) await sent
    return res
  } catch (err) {
    // „write EPIPE“ hilft niemandem. `path` haben nur Fehler der Festplatte.
    if (signal?.aborted || !err.code || err.path) throw err
    throw new Error(`Die Verbindung zum WebDAV-Server ist abgebrochen (${err.code}).`, { cause: err })
  } finally {
    req.destroy()
    agent.destroy()
  }
}

export async function uploadFileToWebdav({
  url,
  username = '',
  password = '',
  basePath = '/Sondra',
  segments = [],
  fileName,
  localFilePath,
  mime = 'video/mp4',
  onProgress = null,
  signal,
} = {}) {
  const cleanUrl = String(url || '').trim()
  if (!cleanUrl) throw new Error('WebDAV-URL fehlt.')
  const authHeaders = buildAuthHeader(username, password)
  const dirSegments = webdavFolders(basePath, segments)

  await ensureWebdavDir(cleanUrl, dirSegments, authHeaders, signal)

  const { size } = fs.statSync(localFilePath)
  const put = (address, auth) =>
    putFile(address, localFilePath, { size, headers: { ...auth, 'content-type': mime }, onProgress, signal })
  const targetUrl = joinWebdavUrl(cleanUrl, ...dirSegments, fileName)
  let res = await put(targetUrl, authHeaders)
  // Einer Umleitung folgt der Upload einmal, von vorn. Die Anmeldung geht dabei nur an denselben Server.
  const location = [301, 302, 307, 308].includes(res.statusCode) ? res.headers.location : null
  if (location) {
    const moved = new URL(location, targetUrl)
    res = await put(moved, moved.origin === new URL(targetUrl).origin ? authHeaders : {})
  }
  if (res.statusCode < 200 || res.statusCode > 299) {
    const failure = new Error(`WebDAV-Upload fehlgeschlagen (HTTP ${res.statusCode}).`)
    if (res.statusCode === 507) failure.code = 'webdav-full'
    throw failure
  }
  return {
    url: targetUrl,
    relPath: [...dirSegments, fileName].join('/'),
    size,
  }
}

export async function deleteWebdavFile({ url, username = '', password = '', relPath } = {}) {
  const cleanUrl = String(url || '').trim()
  if (!cleanUrl || !relPath) return false
  const targetUrl = joinWebdavUrl(cleanUrl, relPath)
  const res = await ask(targetUrl, {
    method: 'DELETE',
    headers: buildAuthHeader(username, password),
  })
  return res.ok || res.status === 404
}
