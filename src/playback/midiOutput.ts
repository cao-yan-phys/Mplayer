import type { MidiNote } from '../midi/noteTypes'

export interface MidiOutputPort {
  id: string
  name: string
}

interface OutputNote {
  pitch: number
  velocity: number
  onset?: number
  track?: number
  mutedTracks?: ReadonlySet<number>
}

interface OutputEvent {
  time: number
  on: boolean
  note: OutputNote
}

const clampMidiByte = (value: number) =>
  Math.min(127, Math.max(0, Math.round(value)))

const readPerformanceTime = () => performance.now()

export class ExternalMidiOutput {
  private access: MIDIAccess | null = null

  private output: MIDIOutput | null = null

  private events: OutputEvent[] = []
  private timer: number | null = null
  private readClock = readPerformanceTime
  private activeNotes = new Map<number, Set<OutputNote>>()
  private keyboardNotes = new Map<number, OutputNote>()

  async listPorts(): Promise<MidiOutputPort[]> {
    if (!('requestMIDIAccess' in navigator)) {
      throw new Error('Web MIDI is unavailable.')
    }

    if (!this.access) {
      this.access = await navigator.requestMIDIAccess()
    }

    const ports = [...this.access.outputs.values()].map((output) => ({
      id: output.id,
      name: output.name || 'MIDI output',
    }))

    if (this.output && !this.access.outputs.has(this.output.id)) {
      this.stopAll()
      this.output = null
    }

    return ports
  }

  async selectPort(id: string | null) {
    const ports = await this.listPorts()

    this.stopAll()
    this.output = id ? this.access?.outputs.get(id) ?? null : null

    if (id && !this.output) {
      throw new Error('MIDI output is unavailable.')
    }

    return ports
  }

  hasSelectedPort() {
    return this.output !== null
  }

  usePlaybackClock(readClock: () => number) {
    this.readClock = readClock
  }

  scheduleNote(
    note: MidiNote,
    playbackTime: number,
    playbackRate: number,
    timestamp: number,
    practiceMutedTracks?: ReadonlySet<number>,
  ) {
    if (!this.output || note.end <= playbackTime) {
      return
    }

    const timeToMicros = (time: number) => Math.round(
      timestamp * 1000 + (time - playbackTime) * 1_000_000 / playbackRate,
    )
    const start = timeToMicros(Math.max(note.start, playbackTime))
    const end = Math.max(start + 1, timeToMicros(note.end))
    const outputNote = {
      pitch: clampMidiByte(note.pitch),
      velocity: Math.max(1, clampMidiByte(note.velocity * 127)),
      onset: start,
      track: note.track,
      mutedTracks: practiceMutedTracks,
    }

    const previousFirstTime = this.events[0]?.time
    this.insertEvent({ time: start, on: true, note: outputNote })
    this.insertEvent({ time: end, on: false, note: outputNote })
    if (this.timer === null || this.events[0].time !== previousFirstTime) {
      this.armTimer()
    }
  }

  mutePracticeTrack(track: number) {
    for (const notes of this.activeNotes.values()) {
      for (const note of notes) {
        if (note.mutedTracks && note.track === track) this.release(note)
      }
    }
  }

  noteOn(pitch: number, velocity: number) {
    const safePitch = clampMidiByte(pitch)
    if (!this.output || this.keyboardNotes.has(safePitch)) return

    const note = {
      pitch: safePitch,
      velocity: Math.max(1, clampMidiByte(velocity * 127)),
    }
    this.keyboardNotes.set(safePitch, note)
    this.activate(note)
  }

  noteOff(pitch: number) {
    const safePitch = clampMidiByte(pitch)
    const note = this.keyboardNotes.get(safePitch)
    if (!note) return

    this.keyboardNotes.delete(safePitch)
    this.release(note)
  }

  stopAll() {
    if (this.timer !== null) window.clearTimeout(this.timer)
    this.timer = null
    this.events.length = 0
    this.readClock = readPerformanceTime
    for (const pitch of this.activeNotes.keys()) this.send([0x80, pitch, 0])
    this.activeNotes.clear()
    this.keyboardNotes.clear()

    const output = this.output

    if (!output) {
      return
    }

    try {
      for (let channel = 0; channel < 16; channel += 1) {
        output.send([0xb0 + channel, 123, 0])
        output.send([0xb0 + channel, 120, 0])
      }
    } catch {
    }
  }

  private activate(note: OutputNote) {
    const active = this.activeNotes.get(note.pitch)
    if (active) {
      if (note.onset === undefined || ![...active].some(
        (playing) => playing.onset === note.onset,
      )) {
        this.send([0x80, note.pitch, 0, 0x90, note.pitch, note.velocity])
      }
      active.add(note)
    } else if (this.send([0x90, note.pitch, note.velocity])) {
      this.activeNotes.set(note.pitch, new Set([note]))
    }
  }

  private release(note: OutputNote) {
    const active = this.activeNotes.get(note.pitch)
    if (!active?.delete(note) || active.size) return

    this.activeNotes.delete(note.pitch)
    this.send([0x80, note.pitch, 0])
  }

  private send(bytes: number[]) {
    if (!this.output) return false
    try {
      this.output.send(bytes)
      return true
    } catch {
      return false
    }
  }

  private insertEvent(event: OutputEvent) {
    let low = 0
    let high = this.events.length
    while (low < high) {
      const mid = (low + high) >>> 1
      const other = this.events[mid]
      if (other.time < event.time ||
          (other.time === event.time && (!other.on || event.on))) {
        low = mid + 1
      } else {
        high = mid
      }
    }
    this.events.splice(low, 0, event)
  }

  private armTimer() {
    if (this.timer !== null) window.clearTimeout(this.timer)
    const first = this.events[0]
    if (!first) {
      this.timer = null
      return
    }

    const timer = window.setTimeout(() => {
      if (this.timer !== timer) return
      this.timer = null
      const now = this.readClock() * 1000
      let count = 0
      while (count < this.events.length && this.events[count].time <= now) {
        const { on, note } = this.events[count++]
        if (!on) this.release(note)
        else if (note.track === undefined || !note.mutedTracks?.has(note.track)) {
          this.activate(note)
        }
      }
      this.events.splice(0, count)
      this.armTimer()
    }, Math.max(0, Math.ceil(first.time / 1000 - this.readClock())))
    this.timer = timer
  }
}
