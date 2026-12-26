import crypto from 'node:crypto'
import net from 'node:net'

/** Nach so vielen falschen Schlüsseln ist eine Minute Pause, für jede Adresse gesondert. */
const WRONG_KEYS = 8
const PAUSE_MS = 60_000

const same = (a, b) => {
  const hash = (text) => crypto.createHash('sha256').update(String(text)).digest()
  return crypto.timingSafeEqual(hash(a), hash(b))
}

const isLoopback = (address) => /^(?:127\.\d+\.\d+\.\d+|::1|::ffff:127\.\d+\.\d+\.\d+)$/.test(String(address || ''))

/** Ein Zugangsschlüssel, den man auch abtippen kann: 20 Zeichen ohne verwechselbare, rund 100 Bit. */
export function newKey() {
  const letters = 'abcdefghjkmnpqrstuvwxyz23456789'
  return Array.from({ length: 20 }, () => letters[crypto.randomInt(letters.length)])
    .join('')
    .replace(/(.{5})(?=.)/g, '$1-')
}

/**
 * Wer den Dienst benutzen darf.
 *
 * Jede offene Webseite kann Anfragen an diesen Rechner schicken. Deshalb zählt keine Anfrage, die von einer fremden Seite
 * kommt, und ohne Schlüssel keine, die nicht unmittelbar von diesem Rechner kommt. Das Fenster der App hat einen eigenen
 * Schlüssel, der bei jedem Start neu ist (`windowKey`). Der Server verlangt den Zugangsschlüssel immer.
 */
export function createAccess({ store, windowKey = null, port }) {
  const wrong = new Map()
  const keyOf = () => String(process.env.SONDRA_AD_ACCESS_TOKEN || store.getConfig().remoteAccessToken || '').trim()
  const cookieName = () => `sondra_ad_${port()}`
  // Gilt auch nach einem Neustart weiter und verfällt, sobald ein anderer Schlüssel gesetzt ist.
  const sessionOf = (key) => store.vault.sign(`sitzung:${key}`)

  const hostOf = (req) => {
    try {
      return new URL(`http://${req.headers.host}`)
    } catch {
      return null
    }
  }

  /** Ob die Anfrage von einer anderen Seite kommt als der eigenen Oberfläche. */
  function isForeign(req) {
    const site = req.headers['sec-fetch-site']
    if (site) return site !== 'same-origin' && site !== 'none'
    const origin = req.headers.origin
    if (!origin) return false
    try {
      const { host } = new URL(origin)
      return ![req.headers.host, req.headers['x-forwarded-host']].includes(host)
    } catch {
      return true
    }
  }

  function hasCookie(req) {
    const name = `${cookieName()}=`
    const given = String(req.headers.cookie || '')
      .split(';')
      .map((part) => part.trim())
      .find((part) => part.startsWith(name))
      ?.slice(name.length)
    if (!given) return false
    const key = keyOf()
    return Boolean((windowKey && same(given, windowKey)) || (key && same(given, sessionOf(key))))
  }

  const whoIs = (req) => String(req.socket?.remoteAddress || '')
  const mustWait = (req) => {
    const seen = wrong.get(whoIs(req))
    if (seen && seen.until && seen.until <= Date.now()) wrong.delete(whoIs(req))
    return seen?.until > Date.now()
  }
  function isKey(req, given) {
    const key = keyOf()
    if (key && given && same(String(given).trim(), key)) {
      wrong.delete(whoIs(req))
      return true
    }
    const count = (wrong.get(whoIs(req))?.count ?? 0) + 1
    if (wrong.size > 1000) wrong.clear()
    wrong.set(whoIs(req), { count, until: count >= WRONG_KEYS ? Date.now() + PAUSE_MS : 0 })
    return false
  }

  const refused = (status, error) => ({ status, error })
  const TOO_MANY = refused(429, 'Zu viele falsche Versuche. Bitte warten Sie eine Minute.')
  const FOREIGN = refused(403, 'Diese Anfrage kommt von einer anderen Webseite.')

  /** `null`, wenn die Anfrage in Ordnung ist, sonst der Grund. */
  function check(req) {
    const host = hostOf(req)
    if (!host) return refused(400, 'Unbekannte Adresse.')
    if (isForeign(req)) return FOREIGN
    if (hasCookie(req)) return null
    const bearer = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || '')?.[1]
    if (bearer) {
      if (mustWait(req)) return TOO_MANY
      return isKey(req, bearer) ? null : refused(401, 'Der Zugangsschlüssel stimmt nicht.')
    }
    if (windowKey || keyOf()) return refused(401, 'Zugangsschlüssel erforderlich.')
    // Kein Schlüssel eingerichtet: Dann zählt nur, was unmittelbar von diesem Rechner kommt. Ein anderer Name als
    // `localhost` könnte einer fremden Seite gehören, die auf diesen Rechner zeigt.
    const forwarded = ['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-real-ip', 'via'].some((name) => req.headers[name])
    const name = host.hostname.replace(/^\[|\]$/g, '')
    if (isLoopback(req.socket?.remoteAddress) && !forwarded && (name === 'localhost' || net.isIP(name))) return null
    return refused(401, 'Von einem anderen Gerät geht das nur mit einem Zugangsschlüssel.')
  }

  /** Tauscht den Schlüssel gegen ein Cookie, das kein Skript lesen kann. */
  function signIn(req, res, given) {
    if (isForeign(req)) return FOREIGN
    if (mustWait(req)) return TOO_MANY
    if (!isKey(req, given)) return refused(401, 'Der Zugangsschlüssel stimmt nicht.')
    setSession(req, res)
    return null
  }

  function setSession(req, res) {
    const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : ''
    res.setHeader('Set-Cookie', `${cookieName()}=${sessionOf(keyOf())}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${400 * 24 * 3600}${secure}`)
  }

  return { check, signIn, setSession, hasCookie, cookieName, keyOf }
}

/** Was die Seite darf, aufgeteilt nach Antwort. `scripts` sind die Prüfsummen der Skripte, die in `index.html` stehen. */
export function pageHeaders(scripts = []) {
  return {
    'Content-Security-Policy': [
      "default-src 'self'",
      `script-src 'self'${scripts.map((hash) => ` '${hash}'`).join('')}`,
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob: https:",
      "object-src 'none'",
      "base-uri 'none'",
      "form-action 'self'",
      "frame-ancestors 'none'",
    ].join('; '),
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'same-origin',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Embedder-Policy': 'credentialless',
  }
}

/** Die Prüfsummen der Skripte in der Seite. Der Browser rechnet immer mit `\n`, unter Windows gebaut steht in der Datei `\r\n`. */
export function inlineScripts(html) {
  return [...String(html).replace(/\r\n?/g, '\n').matchAll(/<script>([\s\S]*?)<\/script>/g)].map(([, code]) => `sha256-${crypto.createHash('sha256').update(code).digest('base64')}`)
}
