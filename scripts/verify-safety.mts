import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { runSandboxed, verify } from '../api/_shared.js'
import { boundedFetch, leadsHome } from '../api/extractors.js'
import { inlineScripts } from '../engine/access.mjs'
import { decryptPairingBundle, encryptPairingBundle } from '../engine/driveAuth.mjs'
import { createEngineServer } from '../engine/httpServer.mjs'
import { isNonMediaKind, mediaExt, sniffMediaBuffer } from '../engine/mediaCheck.mjs'
import { createMediaTools } from '../engine/mediaTools.mjs'
import { createStore, HIDDEN } from '../engine/store.mjs'
import { isSealed, openVault, SEALED_FILES } from '../engine/vault.mjs'

const COOKIES = '# Netscape HTTP Cookie File\n.portal.example\tTRUE\t/\tTRUE\t0\tsitzung\tGEHEIM-cookie\n'

/** Steht für `safeStorage`: verschließt, ohne dass der Inhalt offen dasteht. */
function fakeWindows(account = 1) {
  const flip = (data: Uint8Array) => Buffer.from(data.map((byte) => byte ^ (0x50 + account)))
  const state = { settled: false }
  return {
    state,
    canEncrypt: () => true,
    encrypt: (text: string) => Buffer.concat([Buffer.from('v10'), flip(Buffer.from(`${account}:${text}`))]),
    decrypt: (data: Buffer) => {
      const text = flip(data.subarray(3)).toString()
      if (!text.startsWith(`${account}:`)) throw new Error('fremdes Konto')
      return text.slice(2)
    },
    settled: () => state.settled,
  }
}

const everything = (dir: string): Buffer =>
  Buffer.concat(
    fs
      .readdirSync(dir, { recursive: true, encoding: 'utf8' })
      .map((name) => path.join(dir, name))
      .filter((file) => fs.statSync(file).isFile())
      .map((file) => fs.readFileSync(file)),
  )

/** Ein Datenordner, wie ihn 1.1.4 und älter hinterlassen: alles offen, samt Resten eines Absturzes. */
function oldFolder(dir: string) {
  fs.mkdirSync(dir, { recursive: true })
  const put = (name: string, value: unknown) => fs.writeFileSync(path.join(dir, name), typeof value === 'string' ? value : JSON.stringify(value))
  put('config.json', {
    configVersion: 3,
    language: 'ger_dub',
    webdavPassword: 'GEHEIM-webdav',
    telegramBotToken: 'GEHEIM-telegram',
    remoteAccessToken: 'GEHEIM-zugang-1234',
    cookiesFile: path.join(dir, 'cookies.txt'),
    tempDir: path.join(dir, 'staging'),
  })
  put('queue.json', [{ id: 'job-1', url: 'https://example.org/GEHEIM-adresse', title: 'Folge', status: 'cancelled', createdAt: 1, updatedAt: 1 }])
  put('episodes-index.json', { downloaded: { 'x::S1E1': { seriesId: 'x', season: 1, episode: 1, at: 5, fileName: 'GEHEIM-folge.mp4' } }, archived: {} })
  put('kalender.json', { events: [], airing: { x: { weekday: 3 } }, migrated: true })
  put('device-identity.json', { privateJwk: { d: 'GEHEIM-geraet' } })
  put('logs.jsonl', `${JSON.stringify({ id: 'l1', at: Date.now(), category: 'system', level: 'info', title: 'GEHEIM-protokoll', message: '' })}\n`)
  put('cookies.txt', COOKIES)
  put('config.json.4711.tmp', { webdavPassword: 'GEHEIM-rest' })
}

function verifyVault(workDir: string) {
  // Update von einer alten Version: Danach steht nichts mehr offen da, und nichts fehlt.
  const dir = path.join(workDir, 'alt')
  oldFolder(dir)
  const windows = fakeWindows()
  const store = createStore(dir, { wrap: windows })
  const check = (opened: ReturnType<typeof createStore>) => {
    const config = opened.getConfig()
    assert.deepEqual(
      [config.webdavPassword, config.telegramBotToken, config.remoteAccessToken, config.language, config.autoUpgradeLanguage],
      ['GEHEIM-webdav', 'GEHEIM-telegram', 'GEHEIM-zugang-1234', 'ger_dub', true],
    )
    assert.equal(opened.getCookies(), COOKIES)
    assert.equal(opened.getQueue()[0].url, 'https://example.org/GEHEIM-adresse')
    assert.equal(opened.getEpisodeIndex().downloaded['x::S1E1'].fileName, 'GEHEIM-folge.mp4')
    assert.ok(opened.getLogs().some((log: { title: string }) => log.title === 'GEHEIM-protokoll'))
    assert.deepEqual(opened.vault.readJson('kalender.json', null).airing, { x: { weekday: 3 } })
  }
  check(store)
  assert.equal(everything(dir).includes('GEHEIM'), false, 'Etwas steht noch offen im Datenordner')
  for (const name of SEALED_FILES.filter((name) => name !== 'logs.jsonl')) {
    const file = path.join(dir, name)
    if (fs.existsSync(file)) assert.ok(isSealed(fs.readFileSync(file)), `${name} ist nicht verschlüsselt`)
  }

  // Der offene Schlüssel geht erst, wenn Windows seinen Teil sicher hat.
  const plainKey = path.join(dir, '.vault-key')
  assert.deepEqual([store.vault.settle(), fs.existsSync(plainKey)], [false, true])
  windows.state.settled = true
  assert.deepEqual([store.vault.settle(), fs.existsSync(plainKey)], [true, false])
  check(createStore(dir, { wrap: windows }))

  // Ein anderes Konto kommt nicht hinein und verändert nichts. Neu anfangen löscht nichts.
  const before = everything(dir)
  for (const wrap of [fakeWindows(2), null]) assert.throws(() => createStore(dir, { wrap }), { code: 'VAULT_LOCKED' })
  assert.ok(before.equals(everything(dir)))
  assert.equal(createStore(dir, { wrap: fakeWindows(2), reset: true }).getConfig().webdavPassword, '')
  const [kept] = fs.readdirSync(path.join(dir, 'Unlesbar'))
  assert.ok(fs.existsSync(path.join(dir, 'Unlesbar', kept, 'config.json')))

  // Verändert jemand eine Datei oder schiebt eine an die Stelle einer anderen, zählt sie nicht.
  const swapped = path.join(workDir, 'vertauscht')
  oldFolder(swapped)
  createStore(swapped)
  fs.copyFileSync(path.join(swapped, 'kalender.json'), path.join(swapped, 'queue.json'))
  const mended = createStore(swapped)
  assert.deepEqual(mended.getQueue(), [])
  assert.ok(mended.getLogs().some((log: { title: string }) => log.title === 'Datei beschädigt'))

  // Portabel: Der Ordner geht an jedem PC auf, die Zugangsdaten nur an diesem.
  const stick = path.join(workDir, 'stick')
  oldFolder(stick)
  check(createStore(stick, { wrap: fakeWindows(), portable: true }))
  const elsewhere = createStore(stick, { wrap: fakeWindows(2), portable: true })
  assert.deepEqual([elsewhere.getConfig().webdavPassword, elsewhere.getCookies(), elsewhere.getQueue().length], ['', '', 1])

  // Die Google-Anmeldung eines Servers aus 1.1.4 geht weiter auf.
  const server = path.join(workDir, 'server')
  fs.mkdirSync(server, { recursive: true })
  const key = crypto.randomBytes(32)
  fs.writeFileSync(path.join(server, '.vault-key'), key)
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv)
  const enc = Buffer.concat([cipher.update('{"refreshToken":"r"}'), cipher.final()])
  assert.equal(openVault(server).openAuth(Buffer.concat([Buffer.from('sad1'), iv, cipher.getAuthTag(), enc])), '{"refreshToken":"r"}')
}

type Answer = { status: number; body: Record<string, any>; headers: http.IncomingHttpHeaders }

/** `fetch` setzt Kopfzeilen wie `Host` und `Origin` nicht so, wie ein fremder Browser sie schickt. */
function ask(port: number, route: string, { headers = {}, body }: { headers?: Record<string, string>; body?: string } = {}) {
  return new Promise<Answer>((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: `/api/ad/${route}`, method: body === undefined ? 'GET' : 'POST', headers }, (res) => {
      let text = ''
      res.on('data', (part) => (text += part))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: text.startsWith('{') ? JSON.parse(text) : {}, headers: res.headers }))
    })
    req.on('error', reject)
    req.end(body)
  })
}

async function verifyAccess(workDir: string) {
  const json = { 'content-type': 'application/json' }
  const start = async (name: string, options: object) => {
    const engine = await createEngineServer({ dataDir: path.join(workDir, name), port: 0, ...options } as never)
    engine.scheduler.stop()
    return { engine, port: Number(new URL(engine.url).port) }
  }

  // Ohne Schlüssel zählt nur, was unmittelbar von diesem Rechner kommt.
  const open = await start('offen', {})
  const status = async (headers: Record<string, string>, body?: string) => (await ask(open.port, body === undefined ? 'bootstrap' : 'config', { headers, body })).status
  assert.equal(await status({}), 200)
  assert.equal(await status({ 'sec-fetch-site': 'same-origin' }), 200)
  assert.equal(await status({ 'sec-fetch-site': 'cross-site' }), 403)
  assert.equal(await status({ 'sec-fetch-site': 'same-site' }), 403)
  assert.equal(await status({ origin: 'https://fremd.example' }), 403)
  assert.equal(await status({ origin: 'null' }), 403)
  assert.equal(await status({ host: 'fremd.example' }), 401, 'Ein fremder Name, der auf diesen Rechner zeigt')
  assert.equal(await status({ 'x-forwarded-for': '203.0.113.9' }), 401, 'Hinter einem Proxy zählt nicht, dass er auf demselben Rechner läuft')
  assert.equal(await status({ host: '[' }), 400)
  assert.equal(await status({ 'content-type': 'text/plain' }, '{"localDir":"C:/fremd"}'), 400)
  assert.notEqual(open.engine.store.getConfig().localDir, 'C:/fremd')

  // Geheimnisse verlassen den Dienst nicht, und die Punkte kommen nicht als neues Geheimnis zurück.
  open.engine.store.saveConfig({ telegramBotToken: 'GEHEIM' })
  const seen = await ask(open.port, 'bootstrap')
  assert.equal(seen.body.config.telegramBotToken, HIDDEN)
  assert.equal(JSON.stringify(seen.body).includes('GEHEIM'), false)
  assert.match(String(seen.headers['content-security-policy']), /frame-ancestors 'none'/)
  await ask(open.port, 'config', { headers: json, body: JSON.stringify({ telegramBotToken: HIDDEN, language: 'ger_sub', cookiesFile: '/etc/passwd', concurrency: 'viele', fremd: 1 }) })
  const config = open.engine.store.getConfig()
  assert.deepEqual([config.telegramBotToken, config.language, config.cookiesFile, config.concurrency, 'fremd' in config], ['GEHEIM', 'ger_sub', '', 1, false])
  const short = await ask(open.port, 'config', { headers: json, body: '{"remoteAccessToken":"kurz"}' })
  assert.equal(short.status, 400)
  assert.equal((await ask(open.port, 'cookies/upload', { headers: json, body: '{"content":"kein Cookie"}' })).status, 400)
  await open.engine.close()

  // Das Fenster der App hat einen eigenen Schlüssel; andere Programme auf dem Rechner kommen nicht hinein.
  const app = await start('app', { windowKey: 'fenster' })
  const cookie = (value: string) => ({ headers: { cookie: `fremd=1; sondra_ad_${app.port}=${value}` } })
  assert.deepEqual(
    [(await ask(app.port, 'bootstrap')).status, (await ask(app.port, 'bootstrap', cookie('falsch'))).status, (await ask(app.port, 'bootstrap', cookie('fenster'))).status],
    [401, 401, 200],
  )
  await app.engine.close()

  // Der Server legt beim ersten Start einen Schlüssel an. Damit gibt es ein Cookie, das kein Skript lesen kann.
  const server = await start('dienst', { requireKey: true, runtimeMode: 'server' })
  const key = server.engine.createdKey
  assert.match(key, /^[a-z2-9]{5}(-[a-z2-9]{5}){3}$/)
  assert.equal((await ask(server.port, 'bootstrap')).status, 401)
  assert.equal((await ask(server.port, 'bootstrap', { headers: { authorization: `Bearer ${key}` } })).status, 200)
  assert.equal((await ask(server.port, 'events?token=' + key)).status, 401)
  assert.equal((await ask(server.port, 'login', { headers: { ...json, origin: 'https://fremd.example' }, body: JSON.stringify({ key }) })).status, 403)
  const signedIn = await ask(server.port, 'login', { headers: json, body: JSON.stringify({ key }) })
  const [given] = signedIn.headers['set-cookie'] ?? []
  assert.match(given, /HttpOnly; SameSite=Strict/)
  assert.equal(given.includes(key), false)
  const session = { headers: { cookie: given.split(';')[0] } }
  for (let i = 0; i < 8; i += 1) assert.equal((await ask(server.port, 'login', { headers: json, body: '{"key":"geraten"}' })).status, 401)
  assert.equal((await ask(server.port, 'login', { headers: json, body: JSON.stringify({ key }) })).status, 429)
  assert.equal((await ask(server.port, 'bootstrap', session)).status, 200, 'Wer angemeldet ist, merkt vom Raten anderer nichts')
  assert.equal((await ask(server.port, 'config', { headers: { ...json, ...session.headers }, body: '{"remoteAccessToken":""}' })).status, 400)
  // Ein neuer Schlüssel meldet alle anderen ab.
  const changed = await ask(server.port, 'config', { headers: { ...json, ...session.headers }, body: '{"remoteAccessToken":"ein-neuer-schluessel"}' })
  assert.equal((await ask(server.port, 'bootstrap', session)).status, 401)
  assert.equal((await ask(server.port, 'bootstrap', { headers: { cookie: changed.headers['set-cookie']![0].split(';')[0] } })).status, 200)
  await server.engine.close()
  const again = await start('dienst', { requireKey: true, runtimeMode: 'server' })
  assert.equal(again.engine.createdKey, '')
  await again.engine.close()

  process.env.SONDRA_AD_ACCESS_TOKEN = 'aus-der-umgebung'
  try {
    const fromEnv = await start('umgebung', { requireKey: true, runtimeMode: 'server' })
    assert.equal((await ask(fromEnv.port, 'bootstrap')).status, 401)
    assert.equal((await ask(fromEnv.port, 'bootstrap', { headers: { authorization: 'Bearer aus-der-umgebung' } })).status, 200)
    await fromEnv.engine.close()
  } finally {
    delete process.env.SONDRA_AD_ACCESS_TOKEN
  }
}

function verifyPairing() {
  assert.throws(() => encryptPairingBundle({ a: 1 }, 'elf-zeichen'), /12 Zeichen/)
  const bundle = encryptPairingBundle({ a: 1 }, 'zwoelfzeichen')
  assert.ok(bundle.startsWith('SONDRA-AD-PAIR-2.'))
  assert.deepEqual(decryptPairingBundle(bundle, ' zwoelfzeichen '), { a: 1 })
  assert.throws(() => decryptPairingBundle(bundle, 'zwoelfzeicheN'), /Falscher Kopplungscode/)
  // Ein Paket aus 1.1.4 lässt sich noch einspielen.
  const salt = crypto.randomBytes(16)
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', crypto.pbkdf2Sync('1234', salt, 120_000, 32, 'sha256'), iv)
  const enc = Buffer.concat([cipher.update('{"b":2}'), cipher.final()])
  assert.deepEqual(decryptPairingBundle(`SONDRA-AD-PAIR-1.${Buffer.concat([salt, iv, cipher.getAuthTag(), enc]).toString('base64url')}`, '1234'), { b: 2 })
}

async function verifyDownloads(workDir: string) {
  // Ein Programm wird nie zu einer „Folge“, auch nicht über die Endung der Adresse.
  for (const start of ['MZ\x90\0', '\x7fELF\x02', 'PK\x03\x04\x14', 'L\0\0\0\x01\x14\x02\0']) {
    assert.ok(isNonMediaKind(sniffMediaBuffer(Buffer.from(start.padEnd(400, '\x01'), 'latin1'))), JSON.stringify(start))
  }
  assert.deepEqual(['exe', 'lnk', 'MKV', 'mp4/..', undefined].map((ext) => mediaExt(ext)), ['mp4', 'mp4', 'mkv', 'mp4', 'mp4'])

  // Eine Seite aus dem Internet führt nicht ins Heimnetz. Eigene Adressen dort gehen weiter.
  const away = 'https://portal.to/folge'
  assert.deepEqual(
    ['http://192.168.1.1/', 'http://127.0.0.1:47210/api', 'http://[::1]/', 'http://169.254.169.254/', '/weiter', 'https://cdn.portal.to/x'].map((to) => leadsHome(away, to)),
    [true, true, true, true, false, false],
  )
  assert.equal(leadsHome('http://192.168.1.5/liste.m3u8', 'http://192.168.1.6/teil.ts'), false)
  const local = http.createServer((req, res) => (req.url === '/a' ? res.writeHead(302, { location: '/b' }).end() : res.end('da')))
  await new Promise<void>((resolve) => local.listen(0, '127.0.0.1', resolve))
  const { port } = local.address() as { port: number }
  assert.equal(await (await boundedFetch(`http://127.0.0.1:${port}/a`)).text(), 'da')
  // Zeigt ein fremder Name erst beim Auflösen hierher, hört es ebenfalls auf.
  await assert.rejects(() => boundedFetch(`http://localhost:${port}/b`, { _outside: true } as never), /eigene Netz/)
  await new Promise((resolve) => local.close(resolve))

  // YouTubes Skript sieht nur sich selbst.
  assert.deepEqual(await runSandboxed('return { n: "a" + 1 }'), { n: 'a1' })
  assert.equal(await runSandboxed('return this.constructor.constructor("return typeof process + typeof require + typeof fetch")()'), 'undefinedundefinedundefined')
  // Unterschrieben mit dem Wert, der früher im Code stand.
  const body = Buffer.from(JSON.stringify({ u: 'http://127.0.0.1/', e: 9e12 })).toString('base64url')
  assert.equal(verify(`${body}.${crypto.createHmac('sha256', 'sondra-unconfigured').update(body).digest('base64url')}`), null)

  if (process.platform === 'win32') return
  // yt-dlp: prüft Zertifikate, und die Cookies liegen nur offen da, solange es läuft.
  const dataDir = path.join(workDir, 'cookies')
  const programs = path.join(workDir, 'programme')
  const seen = path.join(workDir, 'gesehen.txt')
  fs.mkdirSync(programs, { recursive: true })
  fs.writeFileSync(
    path.join(programs, 'yt-dlp'),
    `#!/bin/sh
if [ "$1" = --version ]; then echo 2026.01.01; exit 0; fi
echo "$@" >> "${seen}"
while [ $# -gt 0 ]; do
  if [ "$1" = --cookies ]; then ls -l "$2" | cut -c1-10 >> "${seen}"; cat "$2" >> "${seen}"; printf '.neu.example\\tTRUE\\t/\\tTRUE\\t0\\ta\\tb\\n' >> "$2"; fi
  shift
done
echo "ERROR: [SSL: CERTIFICATE_VERIFY_FAILED] certificate verify failed" >&2
exit 1
`,
    { mode: 0o755 },
  )
  const store = createStore(dataDir)
  store.setCookies(COOKIES)
  const tools = createMediaTools({ dataDir, store } as never)
  const { PATH } = process.env
  // Ein Ordner ohne vollen Pfad, etwa der aktuelle, zählt beim Suchen nicht.
  process.env.PATH = `.${path.delimiter}${programs}${path.delimiter}${PATH}`
  await assert.rejects(
    () => tools.downloadViaYtdlp({ url: 'https://portal.example/folge', outputPathNoExt: path.join(dataDir, 'x'), mode: 'video' } as never),
    /Zertifikat/,
  )
  process.env.PATH = PATH
  const calls = fs.readFileSync(seen, 'utf8')
  assert.equal(calls.includes('no-check-certificate'), false)
  assert.match(calls, /--compat-options no-certifi/)
  assert.match(calls, /-rw-------[\s\S]*GEHEIM-cookie/)
  assert.match(store.getCookies(), /GEHEIM-cookie[\s\S]*\.neu\.example/)
  assert.deepEqual(fs.readdirSync(dataDir).filter((name) => name.startsWith('.cookies')), [])
  assert.equal(everything(dataDir).includes('GEHEIM-cookie'), false)
}

/** Die Website auf Vercel lässt genau das eine Skript zu, das in `index.html` steht. */
function verifyWebsite() {
  const html = fs.readFileSync('index.html', 'utf8')
  const [hash] = inlineScripts(html)
  assert.deepEqual(inlineScripts(html.replace(/\r?\n/g, '\r\n')), [hash], 'Windows-Zeilenenden ändern die Prüfsumme nicht')
  const [{ headers }] = JSON.parse(fs.readFileSync('vercel.json', 'utf8')).headers
  assert.ok(headers.find((entry: { key: string }) => entry.key === 'Content-Security-Policy').value.includes(`'${hash}'`), `vercel.json braucht ${hash}`)
}

export async function verifySafety(workDir: string) {
  const dir = path.join(workDir, 'sicher')
  verifyWebsite()
  verifyVault(dir)
  await verifyAccess(dir)
  verifyPairing()
  await verifyDownloads(dir)
}
