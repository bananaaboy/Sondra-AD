/**
 * Packt Video und Ton ohne Neukodierung in ein gewöhnliches MP4, ganz ohne FFmpeg. Fast alle Hoster liefern MPEG-TS:
 * Das spielen Google Drive, Browser und die meisten Fernseher nicht ab, und manche schicken den Ton getrennt.
 */
import fs from 'node:fs'

/** Ob in einer Datei Ton steckt. Lässt sie sich nicht lesen, gilt sie als in Ordnung: Das prüft später jemand anders. */
export async function hasSound(file) {
  const { ALL_FORMATS, FilePathSource, Input } = await import('mediabunny')
  const input = new Input({ source: new FilePathSource(file), formats: ALL_FORMATS })
  try {
    return Boolean(await input.getPrimaryAudioTrack())
  } catch {
    return true
  } finally {
    input.dispose()
  }
}

/**
 * `inputFiles`: Von jeder Art zählt die erste Spur, die sich findet; beim Ton gewinnt die letzte Datei, denn eine
 * getrennte Tonspur steht dort. Gibt zurück, ob es ging; wenn nicht, liegt auch keine halbe Datei da.
 */
export async function packMp4({ inputFiles, outputFile, audioOnly = false, signal }) {
  const { ALL_FORMATS, EncodedAudioPacketSource, EncodedPacketSink, EncodedVideoPacketSource, FilePathSource, FilePathTarget, Input, Mp4OutputFormat, Output } =
    await import('mediabunny')
  const inputs = inputFiles.map((file) => new Input({ source: new FilePathSource(file), formats: ALL_FORMATS }))
  let output = null
  try {
    const found = await Promise.all(inputs.map(async (input) => ({ video: await input.getPrimaryVideoTrack(), audio: await input.getPrimaryAudioTrack() })))
    const video = audioOnly ? null : found.find((entry) => entry.video)?.video
    const audio = found.findLast((entry) => entry.audio)?.audio
    const tracks = [video, audio].filter(Boolean)
    if (tracks.length === 0 || (!audioOnly && !video)) return false

    // Der Index kommt nach vorn, damit das Video schon beim Laden spielt. Dafür muss feststehen, wie viel hineinkommt.
    const plans = []
    for (const track of tracks) {
      const sink = new EncodedPacketSink(track)
      let count = 0
      let start = Infinity
      for await (const packet of sink.packets(undefined, undefined, { metadataOnly: true })) {
        if (signal?.aborted) return false
        count += 1
        start = Math.min(start, packet.timestamp)
      }
      if (count > 0) plans.push({ track, sink, count, start })
    }
    if (!plans.some(({ track }) => track === (video ?? audio))) return false
    /** Die Zeit beginnt bei null; wie Bild und Ton zueinander stehen, bleibt. */
    const zero = Math.min(...plans.map(({ start }) => start))

    output = new Output({ format: new Mp4OutputFormat({ fastStart: 'reserve' }), target: new FilePathTarget(outputFile) })
    const writers = []
    for (const { track, sink, count } of plans) {
      const isVideo = track === video
      const codec = await track.getCodec()
      const decoderConfig = await track.getDecoderConfig()
      if (!codec || !decoderConfig) return false
      const source = isVideo ? new EncodedVideoPacketSource(codec) : new EncodedAudioPacketSource(codec)
      if (isVideo) output.addVideoTrack(source, { maximumPacketCount: count })
      else output.addAudioTrack(source, { maximumPacketCount: count })
      writers.push(async () => {
        let meta = { decoderConfig }
        for await (const packet of sink.packets()) {
          if (signal?.aborted) throw new Error('Abgebrochen')
          await source.add(packet.clone({ timestamp: packet.timestamp - zero }), meta)
          meta = undefined
        }
        source.close()
      })
    }
    await output.start()
    await Promise.all(writers.map((write) => write()))
    await output.finalize()
    output = null
    return true
  } catch {
    return false
  } finally {
    if (output) {
      await output.cancel().catch(() => {})
      fs.rmSync(outputFile, { force: true })
    }
    for (const input of inputs) input.dispose()
  }
}
