/**
 * Laden in mehreren Verbindungen (`engine/transfer.mjs`) gegen einen eigenen kleinen Server:
 * Stücke, kurze Antworten, Störungen, Abrisse, Verbindungslimit, geänderte Dateien, Abbruch,
 * gemeinsames Tempolimit und HLS mit vertauschten Antwortzeiten.
 */
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { createSpeedLimit, downloadHlsSegmentsNative, downloadToFile, planParts } from '../engine/transfer.mjs'
import { sniffMediaBuffer } from '../engine/mediaCheck.mjs'

const sha = (bytes: Uint8Array) => crypto.createHash('sha256').update(bytes).digest('hex')
const KB = 1024

export async function verifyTransfer(workDir: string) {
  assert.deepEqual(planParts(250, 100), [{ start: 0, end: 99 }, { start: 100, end: 199 }, { start: 200, end: 249 }])
  assert.deepEqual(planParts(250, 100, 100), [{ start: 100, end: 199 }, { start: 200, end: 249 }])
  assert.deepEqual(planParts(100, 100, 100), [])

  const payload = crypto.randomBytes(640 * KB + 317)
  payload.write('\0\0\0\x18ftypisom', 0, 'latin1')
  const segments = Array.from({ length: 14 }, (_, i) => crypto.randomBytes(3000 + i))
  let open = 0
  let peak = 0
  let asked: string[] = []
  let m3u8HadRange = false
  const once = new Set<string>()
  const first = (key: string) => !once.has(key) && Boolean(once.add(key))

  const server = http.createServer((req, res) => {
    const name = String(req.url).slice(1)
    const range = /^bytes=(\d+)-(\d+)$/.exec(String(req.headers.range ?? ''))
    asked.push(`${name} ${range ? `${range[1]}-${range[2]}` : 'ganz'}`)
    open += 1
    peak = Math.max(peak, open)
    res.on('close', () => (open -= 1))

    if (name === 'tiny-chunks.mp4') {
      res.writeHead(200, { 'content-type': 'video/mp4' })
      res.write(payload.subarray(0, 3))
      setTimeout(() => {
        res.write(payload.subarray(3, 16))
        setTimeout(() => res.end(payload.subarray(16)), 10)
      }, 10)
      return
    }
    if (name === 'tiny-hls.m3u8') {
      if (req.headers.range) m3u8HadRange = true
      res.writeHead(200, { 'content-type': 'application/octet-stream' })
      res.write('#EX')
      setTimeout(() => res.end('TM3U\n#EXTINF:4,\nseg0.ts\n#EXT-X-ENDLIST\n'), 10)
      return
    }
    if (name === 'bad-1080.m3u8' || name === 'bad-720.m3u8') {
      res.writeHead(503).end('unavailable')
      return
    }
    if (name === 'good-480.m3u8') {
      res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' }).end('#EXTM3U\n#EXTINF:4,\nseg2.ts\n#EXT-X-ENDLIST\n')
      return
    }
    if (name === 'unknown-variant.m3u8') {
      res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' }).end('#EXTM3U\n#EXTINF:4,\nseg1.ts\n#EXT-X-ENDLIST\n')
      return
    }

    const seg = /^seg(\d+)\.ts$/.exec(name)
    if (seg) {
      // Je später das Segment, desto schneller die Antwort: Die Reihenfolge muss trotzdem stimmen.
      setTimeout(() => (name === 'seg5.ts' && first('seg5') ? res.writeHead(502).end() : res.end(segments[Number(seg[1])])), 60 - Number(seg[1]) * 4)
      return
    }
    const whole = (body = payload) => res.writeHead(200, { 'content-length': body.length }).end(body)
    const part = (from: number, to: number, { total = payload.length, etag = '"a"' } = {}) => {
      res.writeHead(206, { 'content-range': `bytes ${from}-${to}/${total}`, 'content-length': to - from + 1, etag })
      return payload.subarray(from, to + 1)
    }
    if (!range || name === 'ohne-stuecke') return void whole()
    const from = Number(range[1])
    const to = Math.min(Number(range[2]), payload.length - 1)
    if (name === 'kurz') return void res.end(part(from, Math.min(to, from + 48 * KB - 1)))
    if (name === 'stoerung' && from > 0 && first('stoerung')) return void res.writeHead(503).end()
    if (name === 'abriss' && from > 0 && first(`abriss-${from}`) && !once.has('abriss')) {
      once.add('abriss')
      res.write(part(from, to).subarray(0, 20 * KB), () => res.destroy())
      return
    }
    if (name === 'nur-eine' && open > 1) return void res.writeHead(429).end()
    if (name === 'geaendert' && from > 0) return void res.end(part(from, to, { etag: '"b"' }))
    if (name === 'verboten') return void res.writeHead(403).end()
    if (name === 'einmal-link' && from > 0) return void res.writeHead(403).end()
    if (name === 'haengt' && from > 0) return
    setTimeout(() => res.end(part(from, to)), 15)
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  const target = path.join(workDir, 'laden', 'folge.mp4')
  const load = async (name: string, options = {}) => {
    asked = []
    peak = 0
    const out = await downloadToFile(`${base}/${name}`, target, { partBytes: 64 * KB, ...options })
    assert.equal(sha(fs.readFileSync(out)), sha(payload), `${name}: Datei ist Byte für Byte dieselbe`)
    return asked
  }

  try {
    let shown: { pct: number; total: number }[] = []
    await load('normal', { onProgress: (p: { pct: number; total: number }) => shown.push(p) })
    assert.ok(peak >= 3 && peak <= 4, `gleichzeitige Verbindungen: ${peak}`)
    assert.ok(shown.length > 0 && shown.every((p) => p.total === payload.length && p.pct <= 99))
    await load('kurz')
    assert.equal((await load('ohne-stuecke')).length, 1)
    await load('stoerung')
    // Nach dem Abriss geht es an derselben Stelle weiter, nicht von vorn.
    const again = (await load('abriss')).filter((a) => a.startsWith('abriss')).map((a) => Number(a.split(' ')[1].split('-')[0]))
    assert.ok(again.some((from) => from % (64 * KB) === 20 * KB), 'setzt nach 20 KB fort')
    await load('nur-eine')
    assert.ok((await load('geaendert')).includes('geaendert ganz'))
    assert.ok((await load('verboten')).includes('verboten ganz'))
    assert.ok((await load('einmal-link')).includes('einmal-link ganz'))

    const controller = new AbortController()
    const started = Date.now()
    setTimeout(() => controller.abort(), 80)
    await assert.rejects(downloadToFile(`${base}/haengt`, target, { partBytes: 64 * KB, signal: controller.signal }), /Abgebrochen/)
    assert.ok(Date.now() - started < 1500)
    assert.ok(!fs.existsSync(target), 'nach dem Abbruch bleibt keine halbe Datei liegen')

    // Das Limit gilt für beide Downloads zusammen und lässt sich mitten im Laden aufheben.
    let kbps = 1000
    const limit = createSpeedLimit(() => kbps)
    const begin = Date.now()
    await Promise.all(['a', 'b'].map((n) => downloadToFile(`${base}/normal`, path.join(workDir, 'laden', n), { partBytes: 64 * KB, limit })))
    const seconds = (Date.now() - begin) / 1000
    assert.ok(seconds > 1 && seconds < 2.5, `2 × 640 KB bei 1000 KB/s dauerten ${seconds} s`)
    kbps = 10
    setTimeout(() => (kbps = 0), 100)
    const freed = Date.now()
    await downloadToFile(`${base}/normal`, target, { partBytes: 64 * KB, limit })
    assert.ok(Date.now() - freed < 2000, 'ein aufgehobenes Limit wirkt sofort')

    // HLS: sechs Segmente nebeneinander, der Reihe nach geschrieben, eine Störung zwischendurch.
    peak = 0
    const list = ['#EXTM3U', ...segments.map((_, i) => `#EXTINF:4,\nseg${i}.ts`), '#EXT-X-ENDLIST'].join('\n')
    const hls = await downloadHlsSegmentsNative(list, `${base}/liste.m3u8`, path.join(workDir, 'laden', 'hls.ts'))
    assert.equal(sha(fs.readFileSync(hls)), sha(Buffer.concat(segments)))
    assert.ok(peak >= 4 && peak <= 6, `gleichzeitige Segmente: ${peak}`)
    // Eine Datei, viele Bereiche: Jedes Segment ist nur sein Ausschnitt.
    const ranged = '#EXTM3U\n#EXT-X-MAP:URI="normal",BYTERANGE="100@0"\n#EXT-X-BYTERANGE:1000@100\n#EXTINF:4,\nnormal\n#EXT-X-BYTERANGE:2000\n#EXTINF:4,\nnormal\n'
    const cut = await downloadHlsSegmentsNative(ranged, `${base}/liste.m3u8`, path.join(workDir, 'laden', 'bereich.ts'))
    assert.ok(cut.endsWith('.mp4'))
    assert.equal(sha(fs.readFileSync(cut)), sha(payload.subarray(0, 3100)))

    // 1.1.2: Sehr kleine erste TCP-Pakete sauber erkennen, kein Range-Header auf .m3u8,
    // und Varianten-Auswahl ignoriert height=0 und weicht bei 503 auf die nächste Variante aus.
    await load('tiny-chunks.mp4')
    const tinyHlsPath = await downloadToFile(`${base}/tiny-hls.m3u8`, path.join(workDir, 'laden', 'tiny-hls.mp4'))
    assert.equal(m3u8HadRange, false, '.m3u8 bekommt keinen Range-Header')
    assert.equal(sha(fs.readFileSync(tinyHlsPath)), sha(segments[0]))

    const masterWithFallback = [
      '#EXTM3U',
      '#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080',
      'bad-1080.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720',
      'bad-720.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=854x480',
      'good-480.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=900000',
      'unknown-variant.m3u8',
    ].join('\n')
    const fallbackOut = await downloadHlsSegmentsNative(
      masterWithFallback,
      `${base}/master.m3u8`,
      path.join(workDir, 'laden', 'variant-fallback.ts'),
      { maxHeight: 720 },
    )
    assert.equal(sha(fs.readFileSync(fallbackOut)), sha(segments[2]), 'HLS-Variante fällt bei 503 auf 480p zurück (nicht height=0)')

    // MPEG-TS mit kleinem Vorspann (z. B. CDN-Füllbytes vor dem ersten 0x47-Sync-Byte) erkennen.
    const paddedTs = Buffer.alloc(12 + 188 * 4, 0x11)
    for (let i = 0; i < 4; i += 1) paddedTs[12 + i * 188] = 0x47
    assert.equal(sniffMediaBuffer(paddedTs), 'ts')
  } finally {
    server.closeAllConnections()
    await new Promise((r) => server.close(r))
  }
}
