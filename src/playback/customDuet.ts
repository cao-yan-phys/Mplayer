import { Midi } from '@tonejs/midi'
import type { MidiNote, ParsedMidi } from '../midi/noteTypes'
import { parseMidi } from '../midi/parseMidi'
import { createPracticeEvents, type PracticeEvent } from './duetPractice'
import {
  keyboardBindingsForOctaveLevel,
  KEYBOARD_OCTAVE_MAX_LEVEL,
  KEYBOARD_OCTAVE_MIN_LEVEL,
} from './keyboardMap'

export interface CustomDuetMidi {
  midi: ParsedMidi
  voices: { track: number; label: string }[]
}

export const parseCustomDuetMidi = async (file: File): Promise<CustomDuetMidi> => {
  const buffer = await file.arrayBuffer()
  const midi = await parseMidi(file.name, buffer)
  const namedTracks = new Midi(buffer).tracks
  const names = midi.tracks.map(({ track }, index) =>
    namedTracks[track]?.name.trim() || `Sound ${index + 1}`,
  )
  const nameCounts = new Map<string, number>()
  for (const name of names) {
    nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1)
  }

  return {
    midi,
    voices: midi.tracks.map(({ track }, index) => {
      const name = names[index]!
      return {
        track,
        label: (nameCounts.get(name) ?? 0) > 1 ? `${name} (${index + 1})` : name,
      }
    }),
  }
}

export const createCustomDuetPractice = (
  notes: MidiNote[],
  playerTrack: number,
  initialOctave: number,
  transposeSemitones: number,
) => {
  const levels = Array.from(
    { length: KEYBOARD_OCTAVE_MAX_LEVEL - KEYBOARD_OCTAVE_MIN_LEVEL + 1 },
    (_, index) => {
      const level = KEYBOARD_OCTAVE_MIN_LEVEL + index
      return {
        level,
        pitches: new Set(keyboardBindingsForOctaveLevel(level, transposeSemitones)
          .map(({ pitch }) => pitch)),
      }
    },
  )
  const events: PracticeEvent[] = []
  const octaveLevels: number[] = []
  const manualNoteIds = new Set<string>()
  let previousLevel = initialOctave

  for (const event of createPracticeEvents(notes.filter(({ track }) => track === playerTrack))) {
    const eventPitches = [...new Set(event.notes.map(({ pitch }) => pitch))]
    let bestLevel = levels[0]!
    let bestCount = 0

    for (const candidate of levels) {
      const count = eventPitches.filter((pitch) => candidate.pitches.has(pitch)).length
      if (count > bestCount || (count === bestCount &&
        Math.abs(candidate.level - previousLevel) < Math.abs(bestLevel.level - previousLevel)
      )) {
        bestLevel = candidate
        bestCount = count
      }
    }

    if (bestCount === 0) continue

    const manualNotes = event.notes.filter(({ pitch }) => bestLevel.pitches.has(pitch))
    events.push({ start: event.start, notes: manualNotes })
    octaveLevels.push(bestLevel.level)
    manualNotes.forEach(({ id }) => manualNoteIds.add(id))
    previousLevel = bestLevel.level
  }

  return { events, octaveLevels, companionNotes: notes.filter(({ id }) => !manualNoteIds.has(id)) }
}
