import type { MidiNote } from '../midi/noteTypes'

const SAMPLE_ROOT = 'https://storage.googleapis.com/magentadata/js/soundfonts/sgm_plus'
const DRUM_CHANNEL = 9
const MAX_SAMPLE_LOADS = 8
const RELEASE_CROSSFADE_SECONDS = 0.1

type InstrumentKey = number | 'drums'

interface Instrument {
  directory: string
  minPitch: number
  maxPitch: number
  durationSeconds: number
  releaseSeconds: number
  percussive: boolean
  velocities?: number[]
}

interface Sample {
  url: string
  instrument: Instrument
  ratio: number
  gain: number
}

interface Voice {
  source: AudioBufferSourceNode
  gain: GainNode
  track: number
}

const getInstrumentKey = (note: MidiNote): InstrumentKey =>
  note.generalMidi?.channel === DRUM_CHANNEL ? 'drums' : (note.generalMidi?.program ?? 0)

const getSample = (note: MidiNote, instrument: Instrument): Sample | undefined => {
  const isDrum = note.generalMidi?.channel === DRUM_CHANNEL
  const pitch = isDrum ? (note.generalMidi?.originalPitch ?? note.pitch) : note.pitch
  if (isDrum && (pitch < instrument.minPitch || pitch > instrument.maxPitch)) return

  const sampledPitch = Math.min(instrument.maxPitch, Math.max(instrument.minPitch, pitch))
  const velocity = Math.max(1, Math.round(note.velocity * 127))
  const layer = instrument.velocities?.reduce((closest, candidate) =>
    Math.abs(candidate - velocity) < Math.abs(closest - velocity) ? candidate : closest,
  )
  return {
    url: `${SAMPLE_ROOT}/${instrument.directory}/p${sampledPitch}${layer === undefined ? '' : `_v${layer}`}.mp3`,
    instrument,
    ratio: 2 ** ((pitch - sampledPitch) / 12),
    gain: (velocity / (layer ?? 127)) ** 2,
  }
}

const fetchAsset = async (url: string) => {
  const response = await fetch(url)
  if (!response.ok) throw new Error(`Could not load SGM Plus samples (${response.status}).`)
  return response
}

export class GeneralMidiSound {
  private readonly context: AudioContext
  private readonly output: GainNode
  private manifest: Promise<{ instruments: Record<string, string> }> | null = null
  private instruments = new Map<InstrumentKey, Promise<Instrument>>()
  private preparation: { notes: readonly MidiNote[]; ready: Promise<void> } | null = null
  private buffers = new Map<string, AudioBuffer>()
  private samples = new WeakMap<MidiNote, Sample>()
  private voices = new Set<Voice>()

  constructor(context: AudioContext, destination: AudioNode) {
    this.context = context
    this.output = context.createGain()
    this.output.connect(destination)
  }

  setVolume(volume: number) {
    this.output.gain.setTargetAtTime(volume, this.context.currentTime, 0.015)
  }

  prepare(notes: readonly MidiNote[]) {
    if (this.preparation?.notes === notes) return this.preparation.ready

    const ready = this.loadNotes(notes).catch((error: unknown) => {
      if (this.preparation?.ready === ready) this.preparation = null
      throw error
    })
    this.preparation = { notes, ready }
    return ready
  }

  schedule(note: MidiNote, start: number, duration: number) {
    const sample = this.samples.get(note)
    const buffer = sample && this.buffers.get(sample.url)
    if (!sample || !buffer || duration <= 0) return

    const { ratio, instrument, gain } = sample
    const sustain = instrument.durationSeconds / ratio
    if (instrument.percussive || duration >= sustain || buffer.duration <= instrument.durationSeconds) {
      this.startSource(note.track, buffer, sample, start)
      return
    }

    const releaseAt = start + duration
    const fade = Math.min(RELEASE_CROSSFADE_SECONDS, instrument.releaseSeconds / ratio,
      (buffer.duration - instrument.durationSeconds) / ratio)
    const held = this.startSource(note.track, buffer, sample, start)
    held.gain.gain.setValueAtTime(gain, releaseAt)
    held.gain.gain.linearRampToValueAtTime(0, releaseAt + fade)
    held.source.stop(releaseAt + fade)

    const release = this.startSource(note.track, buffer, sample, releaseAt, instrument.durationSeconds)
    release.gain.gain.setValueAtTime(0, releaseAt)
    release.gain.gain.linearRampToValueAtTime(gain, releaseAt + fade)
  }

  stop(visibleTracks?: ReadonlySet<number>) {
    const now = this.context.currentTime
    for (const voice of this.voices) {
      if (visibleTracks?.has(voice.track)) continue
      voice.gain.gain.cancelScheduledValues(now)
      voice.gain.gain.setValueAtTime(0, now)
      voice.source.stop(now)
      this.voices.delete(voice)
    }
  }

  private startSource(track: number, buffer: AudioBuffer, sample: Sample, start: number, offset = 0) {
    const source = this.context.createBufferSource()
    const gain = this.context.createGain()
    const voice = { source, gain, track }
    source.buffer = buffer
    source.playbackRate.setValueAtTime(sample.ratio, start)
    gain.gain.value = sample.gain
    source.connect(gain).connect(this.output)
    this.voices.add(voice)
    source.onended = () => {
      this.voices.delete(voice)
      source.disconnect()
      gain.disconnect()
    }
    source.start(start, offset)
    return voice
  }

  private getInstrument(key: InstrumentKey) {
    const existing = this.instruments.get(key)
    if (existing) return existing

    this.manifest ??= fetchAsset(`${SAMPLE_ROOT}/soundfont.json`)
      .then((response) => response.json())
      .catch((error: unknown) => {
        this.manifest = null
        throw error
      })
    const instrument = this.manifest.then(async ({ instruments }) => {
      const directory = instruments[key]
      if (!directory) throw new Error('SGM Plus instrument is not available.')
      const response = await fetchAsset(`${SAMPLE_ROOT}/${directory}/instrument.json`)
      const spec: Omit<Instrument, 'directory'> = await response.json()
      return { ...spec, directory }
    }).catch((error: unknown) => {
      this.instruments.delete(key)
      throw error
    })
    this.instruments.set(key, instrument)
    return instrument
  }

  private async loadNotes(notes: readonly MidiNote[]) {
    const keys = new Set(notes.map(getInstrumentKey))
    const instruments = new Map(await Promise.all([...keys].map(async (key) =>
      [key, await this.getInstrument(key)] as const,
    )))
    const samples = new WeakMap<MidiNote, Sample>()
    const urls = new Set<string>()
    for (const note of notes) {
      const instrument = instruments.get(getInstrumentKey(note))
      const sample = instrument && getSample(note, instrument)
      if (!sample) continue
      urls.add(sample.url)
      samples.set(note, sample)
    }

    const cached = this.buffers
    const buffers = new Map<string, AudioBuffer>()
    const pending = urls.values()
    await Promise.all(Array.from({ length: Math.min(urls.size, MAX_SAMPLE_LOADS) }, async () => {
      for (const url of pending) {
        if (this.preparation?.notes !== notes) return
        const buffer = cached.get(url) ?? await this.context.decodeAudioData(await (await fetchAsset(url)).arrayBuffer())
        buffers.set(url, buffer)
      }
    }))
    if (this.preparation?.notes === notes) {
      this.samples = samples
      this.buffers = buffers
    }
  }
}
