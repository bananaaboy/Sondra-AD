/**
 * Ohne FFmpeg, wie auf den meisten Rechnern: Was als MPEG-TS kommt, liegt am Ende als gewöhnliches MP4 da, auch wenn der
 * Ton getrennt geliefert wird; „Nur Ton“ ergibt eine Tondatei. Die Fernsehbilder dafür liegen in `fixtures/`.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { ALL_FORMATS, FilePathSource, Input } from 'mediabunny'
import { createEngineServer } from '../engine/httpServer.mjs'
import { packMp4 } from '../engine/mp4.mjs'

const sample = (name: string) => path.resolve('scripts/fixtures', name)

/** Was drin ist, wie lang es ist, wo es beginnt, und ob der Index vorn steht. */
async function look(file: string) {
  const input = new Input({ source: new FilePathSource(file), formats: ALL_FORMATS })
  const tracks = await input.getTracks()
  const codecs = await Promise.all(tracks.map((track) => track.getCodec()))
  const start = await input.getFirstTimestamp()
  const duration = await input.computeDuration()
  input.dispose()
  const bytes = fs.readFileSync(file)
  return { codecs, start: Math.abs(Math.round(start * 10)), seconds: Math.round(duration), indexFirst: bytes.indexOf('moov') < bytes.indexOf('mdat') }
}

export async function verifyMp4(workDir: string) {
  const dir = path.join(workDir, 'mp4')
  fs.mkdirSync(dir, { recursive: true })
  const both = { codecs: ['avc', 'aac'], start: 0, seconds: 2, indexFirst: true }

  const out = path.join(dir, 'aus.mp4')
  for (const inputFiles of [[sample('beides.ts')], [sample('bild.ts'), sample('ton.ts')]]) {
    assert.equal(await packMp4({ inputFiles, outputFile: out }), true)
    assert.deepEqual(await look(out), both)
  }
  // Kein Video, kein Bild dabei oder abgebrochen: Es bleibt nichts Halbes liegen.
  fs.rmSync(out)
  fs.writeFileSync(path.join(dir, 'muell.ts'), 'kein Video')
  assert.equal(await packMp4({ inputFiles: [path.join(dir, 'muell.ts')], outputFile: out }), false)
  assert.equal(await packMp4({ inputFiles: [sample('ton.ts')], outputFile: out }), false)
  assert.equal(await packMp4({ inputFiles: [sample('beides.ts')], outputFile: out, signal: AbortSignal.abort() }), false)
  assert.equal(fs.existsSync(out), false)

  const server = http.createServer((req, res) => {
    const name = path.basename(String(req.url))
    const list = (...lines: string[]) => void res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' }).end(['#EXTM3U', ...lines].join('\n'))
    if (name === 'getrennt.m3u8') {
      return list(
        '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="t",NAME="Kommentar",DEFAULT=NO,URI="fehlt.m3u8"',
        '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="t",NAME="Ton",DEFAULT=YES,URI="ton.m3u8"',
        '#EXT-X-STREAM-INF:BANDWIDTH=9000,RESOLUTION=96x54,AUDIO="t"',
        'bild.m3u8',
        '#EXT-X-STREAM-INF:BANDWIDTH=900,AUDIO="t"',
        'ton.m3u8',
      )
    }
    if (/^(?:beides|bild|ton)\.m3u8$/.test(name)) return list('#EXTINF:2,', name.replace('m3u8', 'ts'), '#EXT-X-ENDLIST')
    if (/^(?:beides|bild|ton)\.ts$/.test(name)) return void res.writeHead(200).end(fs.readFileSync(sample(name)))
    res.writeHead(404).end()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`

  // Ohne Suchpfad findet Sondra AD kein FFmpeg.
  const { PATH, SONDRA_FFMPEG } = process.env
  process.env.PATH = ''
  delete process.env.SONDRA_FFMPEG
  const engine = await createEngineServer({ dataDir: path.join(dir, 'daten'), port: 0 } as never)
  try {
    engine.scheduler.stop()
    engine.store.saveConfig({ storageTarget: 'local_only', localDir: path.join(dir, 'geladen') })
    const load = async (name: string, mode?: string) => {
      const { job } = engine.worker.enqueueJob({ url: `${base}/${name}.m3u8`, title: `${name} ${mode ?? ''}`.trim(), mode })
      for (const end = Date.now() + 10_000; ; await new Promise((r) => setTimeout(r, 20))) {
        const now = engine.store.getQueue().find((entry: { id: string }) => entry.id === job.id)
        if (now?.status === 'completed') return String(now.localPath)
        assert.ok(Date.now() < end && !['failed', 'retrying'].includes(now?.status), `${name}: ${now?.status} ${now?.error}`)
      }
    }
    for (const name of ['beides', 'getrennt']) {
      const file = await load(name)
      assert.equal(path.extname(file), '.mp4')
      assert.deepEqual(await look(file), both)
    }
    engine.store.saveConfig({ audioFormat: 'mp3' })
    const sound = await load('beides', 'audio')
    const tools = await engine.mediaTools.getToolsStatus()
    if (!tools.ffmpegAvailable) {
      assert.equal(path.extname(sound), '.m4a')
      assert.deepEqual((await look(sound)).codecs, ['aac'])
    }

    // Auch yt-dlp bekommt Bild und Ton oft nur getrennt. Fehlt der Ton ganz, nimmt es die fertige Datei.
    if (!tools.ffmpegAvailable && process.platform !== 'win32') {
      const fake = path.join(dir, 'yt-dlp')
      const script = `#!${process.execPath}
        const fs = require('node:fs'), args = process.argv.slice(2), url = args.at(-1)
        if (args[0] === '--version') { console.log('2026.12.12'); process.exit() }
        const to = (ext) => args[args.indexOf('-o') + 1].replace('%(ext)s', ext)
        const put = (name, ext) => fs.copyFileSync(${JSON.stringify(path.resolve('scripts/fixtures'))} + '/' + name, to(ext))
        if (!args[args.indexOf('-f') + 1].includes('ba[ext=m4a]')) put('beides.ts', 'mp4')
        else { put('bild.ts', 'mp4'); if (!url.endsWith('stumm')) put('ton.ts', 'm4a') }`
      fs.writeFileSync(fake, script, { mode: 0o755 })
      process.env.SONDRA_YTDLP = fake
      for (const name of ['paar', 'stumm']) {
        const file = await engine.mediaTools.downloadViaYtdlp({ url: `${base}/${name}`, outputPathNoExt: path.join(dir, `Folge 1.5 ${name}`) } as never)
        assert.equal(path.basename(file), `Folge 1.5 ${name}.mp4`)
        assert.deepEqual((await look(file)).codecs, both.codecs)
        assert.equal(fs.existsSync(path.join(dir, `Folge 1.5 ${name}.m4a`)), false)
      }
      delete process.env.SONDRA_YTDLP
    }
  } finally {
    process.env.PATH = PATH
    if (SONDRA_FFMPEG) process.env.SONDRA_FFMPEG = SONDRA_FFMPEG
    await engine.close()
    server.closeAllConnections()
    await new Promise((r) => server.close(r))
  }
}
