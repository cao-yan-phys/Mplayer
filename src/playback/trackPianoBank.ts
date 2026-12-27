import { Piano } from '@tonejs/piano/build/piano/Piano'
import { Filter, Gain, now as toneNow } from 'tone'
import type { MidiNote } from '../midi/noteTypes'

const AUDIO_LOOKAHEAD_SECONDS = 0.72

interface PianoRange {
  minNote: number
  maxNote: number
}

interface PianoVolumes {
  strings: number
  keybed: number
  harmonics: number
  pedal: number
}

export class TrackPianoBank {
  private pianos = new Map<number, Piano>()

  private output: Gain | null = null

  private key = ''

  private loadPromise: Promise<void> | null = null

  private generation = 0

  private schedulerGeneration = 0

  private schedulerTimer: number | null = null

  private readonly destination: Filter
  private readonly mutedTracks: ReadonlySet<number>

  constructor(destination: Filter, mutedTracks: ReadonlySet<number>) {
    this.destination = destination
    this.mutedTracks = mutedTracks
  }

  prepare(
    notes: readonly MidiNote[],
    range: PianoRange,
    volumes: PianoVolumes,
  ) {
    const ranges = new Map<number, PianoRange>()
    for (const { track } of notes) ranges.set(track, range)
    return this.prepareRanges(ranges, volumes)
  }

  async preparePlayback(notes: readonly MidiNote[], volumes: PianoVolumes) {
    const ranges = new Map<number, PianoRange>()
    for (const { track, pitch } of notes) {
      const key = Math.max(21, Math.min(108, pitch))
      const range = ranges.get(track) ?? { minNote: 108, maxNote: 21 }
      range.minNote = Math.min(range.minNote, Math.max(21, key - 3))
      range.maxNote = Math.max(range.maxNote, Math.min(108, key + 3))
      ranges.set(track, range)
    }
    await this.prepareRanges(ranges, volumes)
    for (const track of ranges.keys()) {
      if (!this.pianos.get(track)?.loaded) throw new Error('Could not load Grand Piano samples.')
    }
  }

  getPiano(track: number) {
    return this.pianos.get(track)
  }

  get instruments() {
    return this.pianos.values()
  }

  private async prepareRanges(ranges: Map<number, PianoRange>, volumes: PianoVolumes) {
    const tracks = [...ranges].sort(([left], [right]) => left - right)

    if (tracks.length === 0) {
      this.clear()
      return
    }

    const key = tracks.map(([track, range]) =>
      `${track}:${range.minNote}-${range.maxNote}`,
    ).join(',')

    if (
      this.key === key &&
      tracks.every(([track]) => this.pianos.get(track)?.loaded)
    ) {
      return
    }

    if (this.loadPromise && this.key === key) {
      await this.loadPromise
      return
    }

    this.clear()
    this.key = key
    const generation = this.generation
    const output = new Gain(1)
    output.connect(this.destination)
    this.output = output

    const pianos = tracks.map(([track, range]) => [
      track,
      new Piano({
        velocities: 5,
        minNote: range.minNote,
        maxNote: range.maxNote,
        release: true,
        pedal: false,
        maxPolyphony: 64,
        volume: volumes,
      }),
    ] as const)

    pianos.forEach(([track, piano]) => {
      piano.connect(output)
      if (this.mutedTracks.has(track)) piano.output.gain.value = 0
      this.pianos.set(track, piano)
    })

    const loadPromise = Promise.all(
      pianos.map(([, piano]) => piano.load()),
    ).then(() => undefined)
    this.loadPromise = loadPromise

    try {
      await loadPromise
    } catch {
      if (this.generation === generation) {
        this.clear()
      }
    } finally {
      if (
        this.generation === generation &&
        this.loadPromise === loadPromise
      ) {
        this.loadPromise = null
      }
    }
  }

  updateTrackMute(track: number) {
    const piano = this.pianos.get(track)
    piano?.output.gain.setValueAtTime(this.mutedTracks.has(track) ? 0 : 1, piano.immediate())
  }

  schedule(
    notes: readonly MidiNote[],
    startAt: number,
    endAt: number,
    playbackRate: number,
  ) {
    if (!this.output || endAt <= startAt) {
      return
    }

    this.schedulerGeneration += 1
    const schedulerGeneration = this.schedulerGeneration
    this.clearSchedulerTimer()
    this.output.gain.cancelScheduledValues(toneNow())
    this.output.gain.setValueAtTime(1, toneNow())

    const generation = this.generation
    const scheduledNotes = notes
      .filter((note) => note.start >= startAt && note.start < endAt)
      .sort((left, right) => left.start - right.start)
    const scheduledAt = performance.now()
    let nextNoteIndex = 0

    const tick = () => {
      if (
        this.generation !== generation ||
        this.schedulerGeneration !== schedulerGeneration
      ) {
        return
      }

      const elapsed =
        ((performance.now() - scheduledAt) / 1000) * playbackRate
      const playbackTime = startAt + elapsed
      const playbackHorizon =
        playbackTime + AUDIO_LOOKAHEAD_SECONDS * playbackRate
      const audioTime = toneNow()

      while (
        nextNoteIndex < scheduledNotes.length &&
        scheduledNotes[nextNoteIndex]!.start <= playbackHorizon
      ) {
        const note = scheduledNotes[nextNoteIndex]!
        const piano = this.pianos.get(note.track)
        nextNoteIndex += 1

        if (!piano?.loaded) {
          continue
        }

        const delay = Math.max(
          0,
          (note.start - playbackTime) / playbackRate,
        )
        const attackTime = audioTime + delay
        piano.keyDown({
          midi: note.pitch,
          time: attackTime,
          velocity: Math.min(
            Math.max(note.velocity * 0.86 + 0.07, 0.05),
            0.93,
          ),
        })

        const heldDuration = Math.max(
          0.08,
          (note.end - Math.max(note.start, startAt)) / playbackRate,
        )
        piano.keyUp({
          midi: note.pitch,
          time: attackTime + heldDuration,
          velocity: 0.55,
        })
      }

      if (nextNoteIndex >= scheduledNotes.length) {
        this.schedulerTimer = null
        return
      }

      const nextStart = scheduledNotes[nextNoteIndex]!.start
      const delay = Math.max(
        1,
        Math.min(
          16,
          ((nextStart - playbackHorizon) / playbackRate) * 1000,
        ),
      )
      this.schedulerTimer = window.setTimeout(tick, delay)
    }

    tick()
  }

  cancel() {
    this.generation += 1
    this.schedulerGeneration += 1

    this.clearSchedulerTimer()

    this.pianos.forEach((piano) => {
      piano.stopAll()
      piano.dispose()
    })
    this.pianos.clear()
    this.loadPromise = null
    this.key = ''

    if (this.output) {
      const time = toneNow()
      this.output.gain.cancelScheduledValues(time)
      this.output.gain.setValueAtTime(0.0001, time)
    }
  }

  private clearSchedulerTimer() {
    if (this.schedulerTimer === null) {
      return
    }

    window.clearTimeout(this.schedulerTimer)
    this.schedulerTimer = null
  }

  clear() {
    this.cancel()

    if (this.output) {
      this.output.dispose()
      this.output = null
    }

    this.pianos.forEach((piano) => {
      piano.dispose()
    })
    this.pianos.clear()
    this.loadPromise = null
    this.key = ''
  }
}
