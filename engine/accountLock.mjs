/**
 * Die Sperre des Kontos (Sondra seit 1.3.13, dort `driveSeal.ts` und `vaultShare.ts`): Gilt sie „auf allen Geräten“,
 * liegen Merkliste, Kalender und Tagebuch in Google Drive verschlüsselt. Der Schlüssel dazu liegt, mit PIN, Passwort
 * oder Muster verschlossen, in `Sondra/Sperre/Sondra-Sperre.json`.
 *
 * Sondra AD fragt einmal danach und behält nur den Schlüssel für diese Listen, verschlüsselt im Datenordner
 * (`vault.mjs`) – nicht die Eingabe und nicht den Schlüssel, der in Sondra alles andere öffnet. Ohne ihn liest Sondra AD
 * die Listen nicht und überschreibt sie auch nicht.
 */
import crypto from 'node:crypto'
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js'

export const LOCK_PATH = ['Sperre']
export const LOCK_FILE = 'Sondra-Sperre.json'
const STATE_FILE = 'konto-sperre.json'

/** So beginnt eine verschlüsselte Liste; danach acht Bytes, die ihren Schlüssel nennen. */
const HEAD = Buffer.from('SondraDrive1\0\0\0\0', 'latin1')
const ID = 8
const NONCE = 24
/** So viele frühere Schlüssel bleiben bekannt: Was damit noch in Drive liegt, geht weiter auf. */
const KEYS_KEPT = 4
/** So jung muss die Auskunft über die Sperre sein, bevor Sondra AD etwas anders ablegt, als es liegt. */
const FRESH = 60_000

export const SEALED_TEXT =
  'Ihre Listen in Google Drive sind mit der Sperre verschlüsselt, die in Sondra auf allen Geräten gilt. Geben Sie sie hier einmal ein, dann gleicht auch Sondra AD wieder ab.'

export class DriveSealed extends Error {
  constructor() {
    super(SEALED_TEXT)
    this.name = 'DriveSealed'
    this.code = 'sealed'
  }
}

export const isDriveSealed = (bytes) => bytes.length > HEAD.length + ID + NONCE && HEAD.equals(Buffer.from(bytes.buffer, bytes.byteOffset, HEAD.length))

const derived = (key, what, length) => Buffer.from(crypto.hkdfSync('sha256', key, Buffer.alloc(32), what, length))
/** Aus dem Schlüssel der Sperre: sein Name, der nichts über ihn verrät, und der Schlüssel für die Listen in Drive. */
export const listKey = (dataKey) => ({ id: derived(dataKey, 'sondra-kennung', ID).toString('hex'), key: derived(dataKey, 'sondra-drive-listen', 32) })

export function sealList({ id, key }, plain) {
  const nonce = crypto.randomBytes(NONCE)
  return Buffer.concat([HEAD, Buffer.from(id, 'hex'), nonce, xchacha20poly1305(key, nonce).encrypt(new Uint8Array(plain))])
}

function openList(key, bytes) {
  const from = HEAD.length + ID
  return xchacha20poly1305(key, new Uint8Array(bytes.subarray(from, from + NONCE))).decrypt(new Uint8Array(bytes.subarray(from + NONCE)))
}

/** Was in `Sondra-Sperre.json` steht; null, wenn es keine Auskunft über eine Sperre ist. */
export function readLockRecord(text) {
  try {
    const value = JSON.parse(text)
    if (value?.v !== 1 || !Number.isFinite(value.at) || !['pin', 'local', 'removed'].includes(value.mode)) return null
    if (value.mode !== 'pin') return { at: value.at, mode: value.mode }
    const { v, salt, wrapped, rounds, kid, method, digits } = value.lock ?? {}
    // Nach oben begrenzt: Sonst rechnete ein untergeschobener Wert stundenlang.
    if (v !== 1 || typeof salt !== 'string' || typeof wrapped !== 'string' || !Number.isInteger(rounds) || rounds < 100_000 || rounds > 10_000_000) return null
    return {
      at: value.at,
      mode: 'pin',
      salt,
      wrapped,
      rounds,
      kid: /^[0-9a-f]{16}$/.test(kid) ? kid : null,
      method: ['pin', 'password', 'pattern'].includes(method) ? method : digits ? 'pin' : 'password',
    }
  } catch {
    return null
  }
}

const deriveWrapKey = (secret, salt, rounds) =>
  new Promise((resolve, reject) =>
    crypto.pbkdf2(secret.normalize('NFC'), salt, rounds, 32, 'sha256', (err, key) => (err ? reject(err) : resolve(key))),
  )

/** Öffnet den Schlüssel der Sperre mit PIN, Passwort oder Muster; null, wenn es das falsche war. */
async function unwrap(secret, { salt, wrapped, rounds }) {
  const both = Buffer.from(wrapped, 'base64')
  if (both.length !== 12 + 32 + 16) return null
  const decipher = crypto.createDecipheriv('aes-256-gcm', await deriveWrapKey(secret, Buffer.from(salt, 'base64'), rounds), both.subarray(0, 12), { authTagLength: 16 })
  decipher.setAuthTag(both.subarray(44))
  try {
    return Buffer.concat([decipher.update(both.subarray(12, 44)), decipher.final()])
  } catch {
    return null
  }
}

/** `readRecord` holt den Text von `Sondra-Sperre.json` aus Drive, null, wenn es ihn nicht gibt. */
export function createAccountLock({ store, readRecord }) {
  const saved = store.vault.readJson(STATE_FILE, null) ?? {}
  let record = saved.record ?? null
  /** `{ id, key }`, der neueste zuerst; `key` in Base64. */
  let keys = Array.isArray(saved.keys) ? saved.keys : []
  /** Sperren von vor 1.3.13 nennen ihren Schlüssel nicht: Hier steht, welcher es war. */
  let named = saved.named ?? null
  let readAt = 0
  /** Welche Listen beim letzten Blick nicht aufgingen. */
  const shut = new Set(Array.isArray(saved.shut) ? saved.shut : [])

  const save = () => store.vault.writeJson(STATE_FILE, { record, keys, named, shut: [...shut] })
  const keyOf = (id) => {
    const found = keys.find((entry) => entry.id === id)
    return found ? { id, key: Buffer.from(found.key, 'base64') } : null
  }
  const locked = () => record?.mode === 'pin'
  const idNow = () => (locked() ? (record.kid ?? (named?.salt === record.salt ? named.id : null)) : null)

  function noteShut(what, isShut) {
    if (shut.has(what) === isShut) return
    if (isShut) shut.add(what)
    else shut.delete(what)
    save()
    store.events.emit('change', { type: 'account-lock' })
  }

  async function refresh(maxAge = FRESH) {
    const age = Date.now() - readAt
    if (readAt && age >= 0 && age < maxAge) return
    const text = await readRecord()
    const next = text === null ? null : readLockRecord(text)
    readAt = Date.now()
    if (JSON.stringify(next) === JSON.stringify(record)) return
    record = next
    save()
  }

  return {
    status: () => ({ shut: shut.size > 0, method: locked() ? record.method : null }),
    /** Alles auf Anfang, etwa wenn die Verbindung zu Google getrennt wird. */
    drop() {
      record = null
      keys = []
      named = null
      readAt = 0
      shut.clear()
      save()
      store.events.emit('change', { type: 'account-lock' })
    },

    /** Was aus Drive kam, geöffnet; `what` ist der Name der Liste, `by` nennt den Schlüssel (null: es lag lesbar da). */
    async open(bytes, what) {
      if (!isDriveSealed(bytes)) {
        noteShut(what, false)
        return { plain: bytes, by: null }
      }
      const by = Buffer.from(bytes.subarray(HEAD.length, HEAD.length + ID)).toString('hex')
      const key = keyOf(by)
      try {
        if (key) {
          const plain = openList(key.key, bytes)
          noteShut(what, false)
          return { plain, by }
        }
      } catch {
        // Beschädigt oder ein anderer Schlüssel unter demselben Namen: wie nicht zu öffnen.
      }
      // Die Sperre ist jünger als das, was hier bekannt ist: Welche Eingabe sie verlangt, sagt erst die Auskunft von jetzt.
      await refresh(idNow() === by ? FRESH : 0).catch(() => {})
      noteShut(what, true)
      throw new DriveSealed()
    },

    /**
     * Wie es nach Drive geht: verschlüsselt, solange die Sperre für das Konto gilt. `was` ist, wie es dort lag: Nur was
     * schon lesbar dalag, geht ohne Schlüssel lesbar zurück – die Sperre legt es auf dem anderen Gerät gleich um.
     */
    async seal(plain, was, what) {
      await refresh()
      if (!locked()) return { bytes: plain, by: null }
      const key = keyOf(idNow())
      if (key) return { bytes: sealList(key, plain), by: key.id }
      if (was === null) return { bytes: plain, by: null }
      noteShut(what, true)
      throw new DriveSealed()
    },

    /** Liegt es anders da, als es jetzt gehört – lesbar trotz Sperre, oder verschlüsselt, obwohl keine mehr gilt? */
    async liesWrong(by) {
      const wrong = () => (locked() ? keyOf(idNow()) !== null && idNow() !== by : by !== null)
      // Vor dem Umlegen frisch nachsehen: Sonst schrieben zwei Geräte gegeneinander an.
      if (!wrong() && readAt) return false
      await refresh(0)
      return wrong()
    },

    /** Einmal die PIN, das Passwort oder das Muster der Sperre. `false`, wenn es nicht stimmt. */
    async unlock(secret) {
      await refresh(0)
      if (!locked()) throw new Error('In Google Drive gilt zurzeit keine gemeinsame Sperre.')
      const now = record
      const text = String(secret ?? '')
      const dataKey = await unwrap(now.method === 'password' ? text : text.replace(/\D/g, ''), now)
      if (!dataKey) return false
      const { id, key } = listKey(dataKey)
      keys = [{ id, key: key.toString('base64') }, ...keys.filter((entry) => entry.id !== id)].slice(0, KEYS_KEPT)
      named = { salt: now.salt, id }
      shut.clear()
      save()
      store.events.emit('change', { type: 'account-lock' })
      return true
    },
  }
}
