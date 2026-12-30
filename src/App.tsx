import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { ChevronDown } from 'lucide-react'
import { CanvasView } from './components/CanvasView'
import { Controls } from './components/Controls'
import type { InstrumentChoice } from './components/InstrumentSelect'
import { MidiDropzone, type FilePickerHandle } from './components/MidiDropzone'
import { findMotifGroups } from './midi/motifAnalysis'
import { analyzeLocalKey } from './midi/keyAnalysis'
import { findContrapunctusSubjectTraces } from './midi/contrapunctusSubjects'
import {
  DEFAULT_KEYBOARD_OCTAVE_LEVEL,
  KEYBOARD_MAX_MIDI,
  KEYBOARD_MIN_MIDI,
  clampKeyboardOctaveLevel,
  isEditableKeyboardTarget,
  keyboardBindingsForOctaveLevel,
  keyboardOctaveLevelForCode,
  keyboardOctaveStepForCode,
  keyboardPitchForCode,
} from './playback/keyboardMap'
import { parseGwCsv } from './midi/parseGwCsv'
import { parseMidi } from './midi/parseMidi'
import type { MidiNote, ParsedMidi } from './midi/noteTypes'
import { reverseMidi } from './midi/reverseMidi'
import { findSymmetryGroups } from './midi/symmetryAnalysis'
import { clampTranspose, transposeMidi } from './midi/transposeMidi'
import type { MidiOutputPort } from './playback/midiOutput'
import {
  DEFAULT_VOLUME,
  normalizePlaybackRate,
  MidiTransport,
  type TrackSoundOverride,
  type PlaybackRate,
  type SoundPreset,
} from './playback/transport'
import {
  choosePracticeOctaveLevels,
  createPracticeEvents,
  getOuterPracticeTracks,
  getPracticeTracks,
  type PracticeEvent,
  type PracticeVoice,
} from './playback/duetPractice'
import { createCustomDuetPractice, parseCustomDuetMidi, type CustomDuetMidi } from './playback/customDuet'

const defaultMidiFileName = 'BWV862_prelude.mid'
const defaultMidiUrl = `${import.meta.env.BASE_URL}${defaultMidiFileName}`
const ariaMidiFileName = 'BWV988_aria.mid'
const preludeMidiFileName = 'BWV846_prelude.mid'
const contrapunctusMidiFileName = 'BWV1080_14.mid'
const defaultCsvFileName = 'sxs_bbh_0001_i60_phi0_ell8.csv'
const defaultCsvUrl = `${import.meta.env.BASE_URL}${defaultCsvFileName}`
const PRACTICE_SEQUENCE_LENGTH = 10
const PRACTICE_QUICK_INTERVAL_SECONDS = 0.3
const CONTRAPUNCTUS_PLAYBACK_GAIN = 0.55
const BACH_CUTOFF_SECONDS = 478
const CONTRAPUNCTUS_SUBJECT_ENTRY_MARKERS = [
  { label: '1', time: 1 },
  { label: '2', time: 226.5 },
  { label: '3', time: 385 },
]

type SourceKind = 'midi' | 'csv'
type MidiOutputState = 'idle' | 'loading' | 'ready' | 'unavailable'

type PracticeStatus =
  | 'preparing'
  | 'paused'
  | 'waiting'
  | 'running'
  | 'resuming'
  | 'complete'

type DuetMode = PracticeVoice | 'demonstration'

type PracticePieceId = 'aria' | 'prelude' | 'contrapunctus' | 'canon'

type PracticeSelection =
  | { pieceId: PracticePieceId; voice: PracticeVoice; parsedOverride?: ParsedMidi }
  | { pieceId: 'custom'; playerTrack: number; parsedOverride: ParsedMidi }

interface PracticePiece {
  id: PracticePieceId
  label: string
  fileName: string
  defaultOctaveLevels: Partial<Record<PracticeVoice, number>>
  automaticallySwitchOctaves: boolean
  usesIndependentAccompaniment: boolean
  playAccompanimentLeadIn: boolean
  trackLayout: 'pair' | 'all'
  voices?: readonly { id: PracticeVoice; label: string }[]
  demonstrationVoice?: PracticeVoice
}

const practicePresets: Record<PracticePieceId, PracticePiece> = {
  aria: {
    id: 'aria',
    label: 'Duet 1',
    fileName: ariaMidiFileName,
    defaultOctaveLevels: { upper: 5, lower: 3 },
    automaticallySwitchOctaves: false,
    usesIndependentAccompaniment: false,
    playAccompanimentLeadIn: false,
    trackLayout: 'pair',
  },
  prelude: {
    id: 'prelude',
    label: 'Duet 2',
    fileName: preludeMidiFileName,
    defaultOctaveLevels: { upper: 4, lower: 3 },
    automaticallySwitchOctaves: true,
    usesIndependentAccompaniment: false,
    playAccompanimentLeadIn: true,
    trackLayout: 'pair',
  },
  contrapunctus: {
    id: 'contrapunctus',
    label: 'Duet 3',
    fileName: contrapunctusMidiFileName,
    defaultOctaveLevels: { sound1: 5, sound2: 4, sound3: 3, sound4: 3 },
    automaticallySwitchOctaves: true,
    usesIndependentAccompaniment: true,
    playAccompanimentLeadIn: true,
    trackLayout: 'all',
  },
  canon: {
    id: 'canon',
    label: 'Duet 4',
    fileName: 'Pachelbel_Canon.mid',
    defaultOctaveLevels: { sound1: 5, sound2: 5, sound3: 5 },
    automaticallySwitchOctaves: true,
    usesIndependentAccompaniment: true,
    playAccompanimentLeadIn: true,
    trackLayout: 'all',
    voices: [
      { id: 'sound1', label: 'Violin 1' },
      { id: 'sound2', label: 'Violin 2' },
      { id: 'sound3', label: 'Violin 3' },
    ],
    demonstrationVoice: 'sound1',
  },
}

const practicePieces = {
  ...practicePresets,
  custom: {
    automaticallySwitchOctaves: true,
    usesIndependentAccompaniment: true,
    playAccompanimentLeadIn: true,
  },
}

type PracticeSessionPiece = keyof typeof practicePieces

interface PracticeSession {
  runId: number
  piece: PracticeSessionPiece
  voice: PracticeVoice | null
  playerTrack: number
  transposeSemitones: number
  events: PracticeEvent[]
  fixedOctaveLevel: number | null
  octaveLevels: number[]
  companionNotes: MidiNote[]
  duration: number
  gateIndex: number
  status: PracticeStatus
}

interface PendingPracticeInput {
  runId: number
  gateIndex: number
  codes: Set<string>
}

interface PracticeSequenceData {
  lineStart: number
  timingProgress: number | null
  timingNoteEnded: boolean
    items: Array<{
      isCompleted: boolean
      isPrevious: boolean
      isCurrent: boolean
      isQuick: boolean
      notes: Array<{
        keyLabel: string
      }>
  }>
}

interface PracticeSequencePosition {
  left: number
  top: number
}

const isMidiFile = (file: File) => /\.(mid|midi)$/i.test(file.name)
const isCsvFile = (file: File) => /\.csv$/i.test(file.name)

const trackSoundOverridesForMidi = (_midi: ParsedMidi) =>
  new Map<number, TrackSoundOverride>()

const practiceTracksForPiece = (
  piece: PracticePiece,
  midi: ParsedMidi,
) =>
  piece.trackLayout === 'all'
    ? getOuterPracticeTracks(midi)
    : getPracticeTracks(midi)

const trackForPracticeVoice = (
  piece: PracticePiece,
  midi: ParsedMidi,
  voice: PracticeVoice,
  tracks: { upper: number; lower: number },
) => {
  if (piece.trackLayout === 'pair') {
    return voice === 'upper' ? tracks.upper : tracks.lower
  }

  const soundNumber = Number(voice.replace('sound', ''))

  return midi.tracks.find((track) => track.name === `Sound ${soundNumber}`)?.track
}

const practiceVoiceLabel = (voice: PracticeVoice) => {
  if (voice === 'upper') {
    return 'Upper Voice'
  }

  if (voice === 'lower') {
    return 'Lower Voice'
  }

  return `Sound ${voice.at(-1)}`
}

const defaultPracticeVoices: Record<PracticePiece['trackLayout'], readonly PracticeVoice[]> = {
  all: ['sound1', 'sound2', 'sound3', 'sound4'],
  pair: ['upper', 'lower'],
}

const practiceVoiceOptions = (piece: PracticePiece) =>
  piece.voices ?? defaultPracticeVoices[piece.trackLayout].map((id) => ({
    id,
    label: practiceVoiceLabel(id),
  }))

const demonstrationVoiceForPiece = (piece: PracticePiece): PracticeVoice =>
  piece.demonstrationVoice ?? (piece.trackLayout === 'all' ? 'sound3' : 'upper')

const defaultOctaveLevelForVoice = (
  piece: PracticePiece,
  voice: PracticeVoice,
) => piece.defaultOctaveLevels[voice] ?? DEFAULT_KEYBOARD_OCTAVE_LEVEL

const practiceOctaveForGate = (session: PracticeSession, gateIndex: number, fallback: number) =>
  session.fixedOctaveLevel ?? session.octaveLevels[gateIndex] ?? fallback

function PracticeSequence({
  sequence,
  position,
}: {
  sequence: PracticeSequenceData
  position: PracticeSequencePosition
}) {
  return (
    <div
      className="practice-sequence-host"
      style={{ left: position.left, top: position.top }}
    >
      <div
        className="practice-sequence"
        aria-label="Practice sequence"
        key={sequence.lineStart}
      >
        {sequence.items.map((event, eventIndex) => (
          <div
            className={
              [
                'practice-sequence__event',
                event.isCompleted ? 'is-completed' : '',
                event.isPrevious ? 'is-previous' : '',
                event.isCurrent ? 'is-current' : '',
                event.isQuick ? 'is-quick' : '',
              ]
                .filter(Boolean)
                .join(' ')
            }
            key={eventIndex}
          >
            <div className="practice-sequence__keys">
              {event.notes.map((note, noteIndex) => (
                <kbd key={`${note.keyLabel}-${noteIndex}`}>
                  {note.keyLabel}
                </kbd>
              ))}
            </div>
          </div>
        ))}
      </div>
      {sequence.timingProgress !== null ? (
        <div
          className="practice-sequence__timing"
          data-note-ended={sequence.timingNoteEnded ? 'true' : undefined}
          aria-hidden="true"
        >
          <div
            className="practice-sequence__timing-fill practice-sequence__timing-fill--leading"
            style={{ width: `${sequence.timingProgress * 50}%` }}
          />
          <div
            className="practice-sequence__timing-fill practice-sequence__timing-fill--trailing"
            style={{ width: `${sequence.timingProgress * 50}%` }}
          />
        </div>
      ) : null}
    </div>
  )
}

function App() {
  const [sourceMidi, setSourceMidi] = useState<ParsedMidi | null>(null)
  const [refreshSource, setRefreshSource] = useState<FilePickerHandle | 'default' | 'reselect' | null>(null)
  const [sourceKind, setSourceKind] = useState<SourceKind | null>(null)
  const [sourcePreset, setSourcePreset] = useState<PracticePieceId | null>(null)
  const [currentTime, setCurrentTime] = useState(0)
  const [isPlaying, setIsPlaying] = useState(false)
  const [isPreparing, setIsPreparing] = useState(false)
  const [visibleTracks, setVisibleTracks] = useState<Set<number>>(new Set())
  const [soundPreset, setSoundPreset] = useState<SoundPreset>('grandPiano')
  const [generalMidiSelected, setGeneralMidiSelected] = useState(false)
  const [playbackRate, setPlaybackRate] = useState<PlaybackRate>(1)
  const [volume, setVolume] = useState(DEFAULT_VOLUME)
  const [transposeSemitones, setTransposeSemitones] = useState(0)
  const [midiOutputPorts, setMidiOutputPorts] = useState<MidiOutputPort[]>([])
  const [midiOutputId, setMidiOutputId] = useState<string | null>(null)
  const [midiOutputState, setMidiOutputState] =
    useState<MidiOutputState>('idle')
  const [reversePlayback, setReversePlayback] = useState(false)
  const [motifTraceEnabled, setMotifTraceEnabled] = useState(false)
  const [axisSymmetryEnabled, setAxisSymmetryEnabled] = useState(false)
  const [centerSymmetryEnabled, setCenterSymmetryEnabled] = useState(false)
  const [showChromaticLines, setShowChromaticLines] = useState(true)
  const [showStaffLines, setShowStaffLines] = useState(true)
  const [goldInkMode, setGoldInkMode] = useState(false)
  const [liquidScoreMode, setLiquidScoreMode] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [isZen, setIsZen] = useState(false)
  const [isOverview, setIsOverview] = useState(false)
  const [keyName, setKeyName] = useState<string | null>(null)
  const [pressedKeyboardPitches, setPressedKeyboardPitches] = useState<
    ReadonlySet<number>
  >(new Set())
  const [pressedKeyboardCodes, setPressedKeyboardCodes] = useState<
    ReadonlySet<string>
  >(new Set())
  const [keyboardOctaveLevel, setKeyboardOctaveLevel] = useState(
    DEFAULT_KEYBOARD_OCTAVE_LEVEL,
  )
  const [activeGameMenu, setActiveGameMenu] =
    useState<PracticeSessionPiece | null>(null)
  const [duetMenuOpen, setDuetMenuOpen] = useState(false)
  const duetMenuRef = useRef<HTMLDivElement>(null)
  const duetButtonRef = useRef<HTMLButtonElement>(null)
  const customDuetInputRef = useRef<HTMLInputElement>(null)
  const [customDuetMidi, setCustomDuetMidi] = useState<CustomDuetMidi | null>(null)
  const [customDuetTrack, setCustomDuetTrack] = useState<number | null>(null)
  const [customDuetLoading, setCustomDuetLoading] = useState(false)
  const [customDuetError, setCustomDuetError] = useState<string | null>(null)
  const [demonstrationPiece, setDemonstrationPiece] =
    useState<PracticePieceId | null>(null)
  const [completedContrapunctusDemo, setCompletedContrapunctusDemo] =
    useState(false)
  const [practiceSession, setPracticeSession] =
    useState<PracticeSession | null>(null)
  const [practiceHiddenTracks, setPracticeHiddenTracks] = useState<Set<number>>(new Set())
  const [isDuetTwoLeadIn, setIsDuetTwoLeadIn] = useState(false)
  const [practiceSequencePosition, setPracticeSequencePosition] =
    useState<PracticeSequencePosition | null>(null)
  const appRef = useRef<HTMLDivElement | null>(null)
  const controlsAnchorRef = useRef<HTMLDivElement | null>(null)
  const transportRef = useRef<MidiTransport | null>(null)
  const loadRequestIdRef = useRef(0)
  const playRequestIdRef = useRef(0)
  const practiceRef = useRef<PracticeSession | null>(null)
  const practiceFrameRef = useRef<number | null>(null)
  const duetTwoLeadInFrameRef = useRef<number | null>(null)
  const duetTwoLeadInRef = useRef(false)
  const practiceRunIdRef = useRef(0)
  const practicePressedKeysRef = useRef(new Map<string, number>())
  const pendingPracticeInputRef = useRef<PendingPracticeInput | null>(null)
  const practiceMatchedPitchesRef = useRef(new Set<number>())
  const demonstrationPieceRef = useRef<PracticePieceId | null>(null)
  const currentTimeRef = useRef(currentTime)
  const seekWasPlayingRef = useRef(false)
  const keyboardOctaveLevelRef = useRef(keyboardOctaveLevel)
  const lastPracticeUiUpdateRef = useRef(0)

  const isDemonstration = demonstrationPiece !== null
  const practiceActive = practiceSession !== null
  const generalMidiAvailable = sourceKind === 'midi' && !practiceActive &&
    !isDemonstration && midiOutputId === null && midiOutputState !== 'loading'
  const displayedTracks = useMemo(
    () => practiceActive && practiceHiddenTracks.size > 0
      ? new Set([...visibleTracks].filter((track) => !practiceHiddenTracks.has(track)))
      : visibleTracks,
    [practiceActive, practiceHiddenTracks, visibleTracks],
  )
  const keyboardListenerOctave = practiceActive ? null : keyboardOctaveLevel
  const goldInkModeActive =
    goldInkMode &&
    sourceKind === 'midi' &&
    !practiceSession &&
    !isDemonstration
  const liquidScoreModeActive =
    liquidScoreMode &&
    sourceKind === 'midi' &&
    !practiceSession &&
    !isDemonstration
  demonstrationPieceRef.current = demonstrationPiece
  const isPracticeAnimating =
    practiceSession?.status === 'running' ||
    practiceSession?.status === 'resuming' ||
    isDuetTwoLeadIn

  if (
    practiceRef.current?.status !== 'running' &&
    practiceRef.current?.status !== 'resuming' &&
    !duetTwoLeadInRef.current
  ) {
    currentTimeRef.current = currentTime
  }
  keyboardOctaveLevelRef.current = keyboardOctaveLevel
  const midi = useMemo(() => {
    if (!sourceMidi) {
      return null
    }

    const transposed = transposeMidi(sourceMidi, transposeSemitones)

    return reversePlayback ? reverseMidi(transposed) : transposed
  }, [reversePlayback, sourceMidi, transposeSemitones])
  const motifGroups = useMemo(
    () =>
      motifTraceEnabled && sourceKind === 'midi' && midi
        ? findMotifGroups(midi.notes)
        : [],
    [motifTraceEnabled, sourceKind, midi],
  )
  const motifOccurrenceCount = useMemo(
    () =>
      motifGroups.reduce(
        (count, group) => count + group.occurrences.length,
        0,
      ),
    [motifGroups],
  )
  const symmetryGroups = useMemo(
    () =>
      sourceKind === 'midi' && midi && (axisSymmetryEnabled || centerSymmetryEnabled)
        ? findSymmetryGroups(midi.notes, { axis: axisSymmetryEnabled, center: centerSymmetryEnabled })
        : { axis: [], center: [] },
    [sourceKind, midi, axisSymmetryEnabled, centerSymmetryEnabled],
  )
  const duetThreeSubjectTraces = useMemo(
    () =>
      (demonstrationPiece === 'contrapunctus' ||
        (completedContrapunctusDemo && isOverview)) &&
      midi
        ? findContrapunctusSubjectTraces(midi)
        : [],
    [completedContrapunctusDemo, demonstrationPiece, isOverview, midi],
  )
  const practiceSequence = useMemo<PracticeSequenceData | null>(() => {
    if (
      !practiceSession ||
      (practiceSession.status === 'preparing' && !isDuetTwoLeadIn) ||
      practiceSession.status === 'complete'
    ) {
      return null
    }

    const nextEventIndex =
      practiceSession.status === 'running'
        ? practiceSession.gateIndex + 1
        : practiceSession.gateIndex
    const currentEventIndex =
      practiceSession.status === 'waiting' ? practiceSession.gateIndex : -1

    if (nextEventIndex >= practiceSession.events.length) {
      return null
    }

    const lineStart =
      Math.floor(nextEventIndex / PRACTICE_SEQUENCE_LENGTH) *
      PRACTICE_SEQUENCE_LENGTH
    const currentEvent = practiceSession.events[practiceSession.gateIndex]
    const nextEvent = practiceSession.events[practiceSession.gateIndex + 1]
    const timingProgress =
      practiceSession.status === 'running' && currentEvent && nextEvent
        ? Math.min(
            Math.max(
              (currentTime - currentEvent.start) /
                Math.max(nextEvent.start - currentEvent.start, 0.0001),
              0,
            ),
            1,
          )
        : isDuetTwoLeadIn ? 0 : 1

    return {
      lineStart,
      timingProgress,
      timingNoteEnded:
        practiceSession.status === 'running' &&
        currentEvent !== undefined &&
        currentEvent.notes.every((note) => currentTime >= note.end),
      items: practiceSession.events
        .slice(lineStart, lineStart + PRACTICE_SEQUENCE_LENGTH)
        .map((event, index) => {
          const eventIndex = lineStart + index
          const previousEvent = practiceSession.events[eventIndex - 1]

          return {
            isCompleted: eventIndex < nextEventIndex,
            isPrevious: eventIndex === nextEventIndex - 1,
            isCurrent: eventIndex === currentEventIndex,
            isQuick:
              previousEvent !== undefined &&
              (event.start - previousEvent.start) / playbackRate <
                PRACTICE_QUICK_INTERVAL_SECONDS,
            notes: event.notes.map((note) => {
              const bindings = keyboardBindingsForOctaveLevel(
                practiceOctaveForGate(practiceSession, eventIndex, keyboardOctaveLevel),
                practiceSession.transposeSemitones,
              )
              const binding = bindings.find((item) => item.pitch === note.pitch)

              return {
                keyLabel: binding?.label ?? '?',
              }
            }),
          }
        }),
    }
  }, [currentTime, isDuetTwoLeadIn, keyboardOctaveLevel, playbackRate, practiceSession])

  const activeSequence = practiceSequence
  const hasActiveSequence = activeSequence !== null

  useLayoutEffect(() => {
    const anchor = controlsAnchorRef.current

    if (!hasActiveSequence || !anchor) {
      setPracticeSequencePosition(null)
      return
    }

    const updatePosition = () => {
      const rect = anchor.getBoundingClientRect()
      const availableHeight = Math.max(window.innerHeight - rect.bottom, 0)
      const nextPosition = {
        left: rect.left + rect.width * 0.3,
        top: rect.bottom + availableHeight / 2,
      }

      setPracticeSequencePosition((current) =>
        current &&
        Math.abs(current.left - nextPosition.left) < 0.5 &&
        Math.abs(current.top - nextPosition.top) < 0.5
          ? current
          : nextPosition,
      )
    }

    const observer = new ResizeObserver(updatePosition)

    observer.observe(anchor)
    window.addEventListener('resize', updatePosition)
    window.visualViewport?.addEventListener('resize', updatePosition)
    updatePosition()

    return () => {
      observer.disconnect()
      window.removeEventListener('resize', updatePosition)
      window.visualViewport?.removeEventListener('resize', updatePosition)
    }
  }, [hasActiveSequence])

  const transportHasTrackSoundOverrides =
    typeof (
      transportRef.current as
        | (MidiTransport & { setTrackSoundOverrides?: unknown })
        | null
    )?.setTrackSoundOverrides === 'function' &&
    transportRef.current?.revision === 18

  if (!transportHasTrackSoundOverrides) {
    const transport = new MidiTransport((endedAt) => {
      setCurrentTime(endedAt)
      setIsPlaying(false)
      setIsOverview(true)
      setCompletedContrapunctusDemo(
        demonstrationPieceRef.current === 'contrapunctus',
      )
      setDemonstrationPiece(null)
    })

    transportRef.current?.stop()
    transport.setSoundPreset(soundPreset)
    transport.setGeneralMidiPlayback(generalMidiSelected)
    transport.setPlaybackRate(playbackRate)
    transport.setVolume(volume)

    if (midi) {
      transport.setPieceGain(
        sourcePreset === 'contrapunctus'
          ? CONTRAPUNCTUS_PLAYBACK_GAIN
          : 1,
      )
      transport.setTrackSoundOverrides(trackSoundOverridesForMidi(midi))
      transport.load(midi.notes, midi.duration, visibleTracks)
      transport.seek(currentTime)
      transport.preloadCurrentSound()
    }

    transportRef.current = transport
  }

  const clearPracticeSession = useCallback(() => {
    const activePiece = practiceRef.current?.piece

    practiceRunIdRef.current += 1

    if (practiceFrameRef.current !== null) {
      window.cancelAnimationFrame(practiceFrameRef.current)
      practiceFrameRef.current = null
    }

    if (duetTwoLeadInFrameRef.current !== null) {
      window.cancelAnimationFrame(duetTwoLeadInFrameRef.current)
      duetTwoLeadInFrameRef.current = null
    }

    practiceRef.current = null
    duetTwoLeadInRef.current = false
    practicePressedKeysRef.current.clear()
    pendingPracticeInputRef.current = null
    practiceMatchedPitchesRef.current.clear()
    if (
      activePiece &&
      practicePieces[activePiece].usesIndependentAccompaniment
    ) {
      transportRef.current?.clearTrackPianoBank()
    }
    transportRef.current?.stop()
    setPracticeSession(null)
    setIsDuetTwoLeadIn(false)
    setDemonstrationPiece(null)
    setCompletedContrapunctusDemo(false)
    setActiveGameMenu(null)
    setPressedKeyboardPitches(new Set())
    setPressedKeyboardCodes(new Set())
  }, [])

  const leaveGeneralMidi = useCallback(() => {
    const transport = transportRef.current
    if (!transport?.isGeneralMidiPlayback()) return

    transport.setGeneralMidiPlayback(false)
    setGeneralMidiSelected(false)
    setIsPlaying(false)
  }, [])

  const loadParsedMidi = useCallback((
    parsed: ParsedMidi,
    kind: SourceKind,
    options: { preset?: PracticePieceId; practice?: boolean; handle?: FilePickerHandle | 'reselect' } = {},
  ) => {
    playRequestIdRef.current += 1
    clearPracticeSession()
    if (kind === 'csv') leaveGeneralMidi()
    const nextVisibleTracks = new Set(parsed.tracks.map((track) => track.track))

    transportRef.current?.setPieceGain(
      options.preset === 'contrapunctus'
        ? CONTRAPUNCTUS_PLAYBACK_GAIN
        : 1,
    )
    transportRef.current?.setTrackSoundOverrides(
      trackSoundOverridesForMidi(parsed),
    )
    transportRef.current?.load(parsed.notes, parsed.duration, nextVisibleTracks)
    if (!options.practice && !options.preset) {
      transportRef.current?.preloadCurrentSound()
      void transportRef.current?.prepareKeyboardOctave(
        DEFAULT_KEYBOARD_OCTAVE_LEVEL,
      )
    }
    setError(null)
    setSourceMidi(parsed)
    setRefreshSource(kind !== 'midi' || options.practice || options.preset
      ? null : options.handle ?? 'default')
    setSourceKind(kind)
    setSourcePreset(options.preset ?? null)
    setTransposeSemitones(0)
    setReversePlayback(false)
    setMotifTraceEnabled(false)
    setCurrentTime(0)
    setIsPlaying(false)
    setIsPreparing(false)
    setIsOverview(false)
    setKeyName(null)
    setKeyboardOctaveLevel(DEFAULT_KEYBOARD_OCTAVE_LEVEL)
    setPressedKeyboardPitches(new Set())
    setPressedKeyboardCodes(new Set())
    setVisibleTracks(nextVisibleTracks)
  }, [clearPracticeSession, leaveGeneralMidi])

  useEffect(() => {
    if (!isPlaying) {
      return
    }

    const intervalId = window.setInterval(() => {
      const transport = transportRef.current

      if (transport) {
        setCurrentTime(transport.getCurrentTime())
      }
    }, 100)

    return () => {
      window.clearInterval(intervalId)
    }
  }, [isPlaying])

  const loadDefaultMidi = useCallback(async (signal?: AbortSignal) => {
    const requestId = ++loadRequestIdRef.current

    setError(null)

    try {
      const response = await fetch(defaultMidiUrl, { signal })

      if (!response.ok) {
        throw new Error(`Could not load ${defaultMidiFileName}.`)
      }

      const parsed = await parseMidi(defaultMidiFileName, await response.arrayBuffer())

      if (signal?.aborted || requestId !== loadRequestIdRef.current) {
        return
      }

      loadParsedMidi(parsed, 'midi')
    } catch (caughtError) {
      if (signal?.aborted || requestId !== loadRequestIdRef.current) {
        return
      }

      setError(
        caughtError instanceof Error
          ? caughtError.message
          : `Could not load ${defaultMidiFileName}.`,
      )
    }
  }, [loadParsedMidi])

  const loadDefaultCsv = useCallback(async (signal?: AbortSignal) => {
    const requestId = ++loadRequestIdRef.current

    setError(null)

    try {
      const response = await fetch(defaultCsvUrl, { signal })

      if (!response.ok) {
        throw new Error(`Could not load ${defaultCsvFileName}.`)
      }

      const parsed = parseGwCsv(defaultCsvFileName, await response.text())

      if (signal?.aborted || requestId !== loadRequestIdRef.current) {
        return
      }

      loadParsedMidi(parsed, 'csv')
    } catch (caughtError) {
      if (signal?.aborted || requestId !== loadRequestIdRef.current) {
        return
      }

      setError(
        caughtError instanceof Error
          ? caughtError.message
          : `Could not load ${defaultCsvFileName}.`,
      )
    }
  }, [loadParsedMidi])

  useEffect(() => {
    const controller = new AbortController()

    void loadDefaultMidi(controller.signal)

    return () => {
      controller.abort()
    }
  }, [loadDefaultMidi])

  useEffect(() => {
    transportRef.current?.setVisibleTracks(visibleTracks)
  }, [visibleTracks])

  useEffect(() => {
    if (practiceActive) {
      transportRef.current?.setPracticeMutedTracks(practiceHiddenTracks)
    }
  }, [practiceActive, practiceHiddenTracks])

  useEffect(() => {
    const transport = transportRef.current
    transport?.releaseKeyboardNotes()
    setPressedKeyboardPitches(new Set())
    setPressedKeyboardCodes(new Set())
    transport?.setSoundPreset(soundPreset)
  }, [soundPreset])

  useEffect(() => {
    transportRef.current?.setPlaybackRate(playbackRate)
  }, [playbackRate])

  useEffect(() => {
    transportRef.current?.setVolume(volume)
  }, [volume])

  const requestMidiOutputPorts = useCallback(() => {
    const transport = transportRef.current

    if (!transport) {
      setMidiOutputState('unavailable')
      return
    }

    setMidiOutputState('loading')
    void transport
      .getMidiOutputPorts()
      .then((ports) => {
        setMidiOutputPorts(ports)
        setMidiOutputState(ports.length > 0 ? 'ready' : 'unavailable')

        if (midiOutputId && !ports.some((port) => port.id === midiOutputId)) {
          setMidiOutputId(null)
        }
      })
      .catch(() => {
        setMidiOutputPorts([])
        setMidiOutputId(null)
        setMidiOutputState('unavailable')
      })
  }, [midiOutputId])

  const handleMidiOutputChange = useCallback((id: string | null) => {
    const transport = transportRef.current

    if (!transport) {
      setMidiOutputState('unavailable')
      return
    }

    setMidiOutputState('loading')
    void transport
      .selectMidiOutput(id)
      .then((ports) => {
        if (id !== null) leaveGeneralMidi()
        setMidiOutputPorts(ports)
        setMidiOutputId(id)
        setMidiOutputState(ports.length > 0 ? 'ready' : 'unavailable')
      })
      .catch(() => {
        setMidiOutputPorts([])
        setMidiOutputId(null)
        setMidiOutputState('unavailable')
      })
  }, [leaveGeneralMidi])

  const applyKeyboardOctave = useCallback((
    octaveLevel: number,
    preload = true,
    keepPracticeCodes?: ReadonlySet<string>,
  ) => {
    const nextOctaveLevel = clampKeyboardOctaveLevel(octaveLevel)

    if (nextOctaveLevel === keyboardOctaveLevelRef.current) {
      return
    }

    if (keepPracticeCodes?.size) {
      const heldKeys = practicePressedKeysRef.current
      const keptPitches = new Set(
        [...heldKeys].filter(([code]) => keepPracticeCodes.has(code)).map(([, pitch]) => pitch),
      )
      for (const [code, pitch] of heldKeys) {
        if (!keepPracticeCodes.has(code)) {
          heldKeys.delete(code)
          if (!keptPitches.has(pitch)) transportRef.current?.previewKeyUp(pitch)
        }
      }
      setPressedKeyboardPitches(keptPitches)
      setPressedKeyboardCodes(new Set(heldKeys.keys()))
    } else {
      transportRef.current?.releaseKeyboardNotes()
      practicePressedKeysRef.current.clear()
      setPressedKeyboardPitches(new Set())
      setPressedKeyboardCodes(new Set())
    }
    practiceMatchedPitchesRef.current.clear()
    keyboardOctaveLevelRef.current = nextOctaveLevel
    setKeyboardOctaveLevel(nextOctaveLevel)
    if (preload) {
      void transportRef.current?.prepareKeyboardOctave(
        nextOctaveLevel,
        practiceRef.current?.transposeSemitones ?? 0,
      )
    }
  }, [])

  const preparePracticeInput = useCallback((session: PracticeSession, gateIndex: number) => {
    pendingPracticeInputRef.current = session.events[gateIndex]
      ? {
          runId: session.runId,
          gateIndex,
          codes: new Set(),
        }
      : null
  }, [])

  const matchEarlyPracticeInput = useCallback((session: PracticeSession) => {
    const pending = pendingPracticeInputRef.current
    pendingPracticeInputRef.current = null
    practiceMatchedPitchesRef.current.clear()
    if (session.status !== 'waiting') return

    const codes = pending?.runId === session.runId && pending.gateIndex === session.gateIndex
      ? pending.codes
      : undefined
    const level = practiceOctaveForGate(session, session.gateIndex, keyboardOctaveLevelRef.current)
    if (practicePieces[session.piece].automaticallySwitchOctaves) {
      applyKeyboardOctave(level, true, codes)
    }
    for (const code of codes ?? []) {
      const pitch = keyboardPitchForCode(code, level, session.transposeSemitones)
      if (pitch !== undefined) practiceMatchedPitchesRef.current.add(pitch)
    }
  }, [applyKeyboardOctave])

  const advancePractice = useCallback(() => {
    const session = practiceRef.current
    const transport = transportRef.current

    if (!session || !transport || session.status !== 'waiting') {
      return
    }

    const event = session.events[session.gateIndex]

    if (!event) {
      return
    }

    const targetPitches = new Set(event.notes.map((note) => note.pitch))
    if (
      [...targetPitches].some(
        (pitch) => !practiceMatchedPitchesRef.current.has(pitch),
      )
    ) {
      return
    }

    const nextEvent = session.events[session.gateIndex + 1]
    const segmentStart = event.start
    const segmentEnd = nextEvent?.start ?? session.duration
    const runningSession = {
      ...session,
      status: 'running' as const,
    }

    practiceRef.current = runningSession
    preparePracticeInput(runningSession, runningSession.gateIndex + 1)
    setPracticeSession(runningSession)

    void (async () => {
      try {
        if (
          practicePieces[runningSession.piece].usesIndependentAccompaniment
        ) {
          transport.playTrackPianoBank(
            runningSession.companionNotes,
            segmentStart,
            segmentEnd,
          )
        } else {
          await transport.playPracticeNotes(
            runningSession.companionNotes,
            segmentStart,
            segmentEnd,
          )
        }
      } catch (caughtError) {
        if (practiceRef.current?.runId === runningSession.runId) {
          setError(
            caughtError instanceof Error
              ? caughtError.message
              : 'Could not continue Game.',
          )
          clearPracticeSession()
        }
        return
      }

      if (practiceRef.current?.runId !== runningSession.runId) {
        return
      }

      const startedAt = performance.now()
      currentTimeRef.current = segmentStart
      lastPracticeUiUpdateRef.current = startedAt
      const durationMs = Math.max(
        1,
        ((segmentEnd - segmentStart) / playbackRate) * 1000,
      )

      const advanceFrame = (now: number) => {
        if (practiceRef.current?.runId !== runningSession.runId) {
          return
        }

        const progress = Math.min(Math.max((now - startedAt) / durationMs, 0), 1)
        const nextTime = segmentStart + (segmentEnd - segmentStart) * progress

        currentTimeRef.current = nextTime

        if (
          progress >= 1 ||
          now - lastPracticeUiUpdateRef.current >= 100
        ) {
          lastPracticeUiUpdateRef.current = now
          setCurrentTime(nextTime)
        }

        if (progress < 1) {
          practiceFrameRef.current = window.requestAnimationFrame(advanceFrame)
          return
        }

        practiceFrameRef.current = null
        const activeSession = practiceRef.current

        if (!activeSession) {
          return
        }

        const nextSession: PracticeSession = nextEvent
          ? {
              ...activeSession,
              gateIndex: activeSession.gateIndex + 1,
              status: 'waiting',
            }
          : {
              ...activeSession,
              gateIndex: activeSession.events.length,
              status: 'complete',
            }

        practiceRef.current = nextSession
        matchEarlyPracticeInput(nextSession)
        setPracticeSession(nextSession)

        if (nextSession.status === 'waiting') {
          window.setTimeout(advancePractice, 0)
        }
      }

      practiceFrameRef.current = window.requestAnimationFrame(advanceFrame)
    })()
  }, [clearPracticeSession, matchEarlyPracticeInput, playbackRate, preparePracticeInput])

  const resumePracticeFromPause = useCallback(() => {
    const session = practiceRef.current
    const transport = transportRef.current

    if (!session || !transport || session.status !== 'paused') {
      return
    }

    const segmentStart = Math.min(
      Math.max(currentTimeRef.current, 0),
      session.duration,
    )
    const nextEvent = session.events[session.gateIndex]
    const segmentEnd = nextEvent?.start ?? session.duration

    if (segmentEnd <= segmentStart + 0.001) {
      const nextSession: PracticeSession = nextEvent
        ? { ...session, status: 'waiting' }
        : {
            ...session,
            gateIndex: session.events.length,
            status: 'complete',
          }

      practiceRef.current = nextSession
      practiceMatchedPitchesRef.current.clear()
      setPracticeSession(nextSession)

      if (
        nextSession.status === 'waiting' &&
        practicePieces[nextSession.piece].automaticallySwitchOctaves
      ) {
        applyKeyboardOctave(
          nextSession.octaveLevels[nextSession.gateIndex] ??
            keyboardOctaveLevelRef.current,
        )
      }
      return
    }

    const runningSession: PracticeSession = {
      ...session,
      status: 'resuming',
    }
    practiceRef.current = runningSession
    setPracticeSession(runningSession)

    void (async () => {
      try {
        if (
          practicePieces[runningSession.piece].usesIndependentAccompaniment
        ) {
          await transport.prepareTrackPianoBank(runningSession.companionNotes)
        }

        if (practiceRef.current?.runId !== runningSession.runId) {
          return
        }

        preparePracticeInput(runningSession, runningSession.gateIndex)
        if (
          practicePieces[runningSession.piece].usesIndependentAccompaniment
        ) {
          transport.playTrackPianoBank(
            runningSession.companionNotes,
            segmentStart,
            segmentEnd,
          )
        } else {
          await transport.playPracticeNotes(
            runningSession.companionNotes,
            segmentStart,
            segmentEnd,
          )
        }

        if (practiceRef.current?.runId !== runningSession.runId) {
          return
        }

        const startedAt = performance.now()
        const durationMs = Math.max(
          1,
          ((segmentEnd - segmentStart) / playbackRate) * 1000,
        )

        currentTimeRef.current = segmentStart
        lastPracticeUiUpdateRef.current = startedAt

        const advanceFrame = (now: number) => {
          if (practiceRef.current?.runId !== runningSession.runId) {
            return
          }

          const progress = Math.min(
            Math.max((now - startedAt) / durationMs, 0),
            1,
          )
          const nextTime =
            segmentStart + (segmentEnd - segmentStart) * progress
          currentTimeRef.current = nextTime

          if (
            progress >= 1 ||
            now - lastPracticeUiUpdateRef.current >= 100
          ) {
            lastPracticeUiUpdateRef.current = now
            setCurrentTime(nextTime)
          }

          if (progress < 1) {
            practiceFrameRef.current = window.requestAnimationFrame(advanceFrame)
            return
          }

          practiceFrameRef.current = null
          const activeSession = practiceRef.current

          if (!activeSession) {
            return
          }

          const nextSession: PracticeSession = nextEvent
            ? {
                ...activeSession,
                status: 'waiting',
              }
            : {
                ...activeSession,
                gateIndex: activeSession.events.length,
                status: 'complete',
              }

          practiceRef.current = nextSession
          matchEarlyPracticeInput(nextSession)
          setPracticeSession(nextSession)

          if (nextSession.status === 'waiting') {
            window.setTimeout(advancePractice, 0)
          }
        }

        practiceFrameRef.current = window.requestAnimationFrame(advanceFrame)
      } catch (caughtError) {
        if (practiceRef.current?.runId === runningSession.runId) {
          setError(
            caughtError instanceof Error
              ? caughtError.message
              : 'Could not continue Duet.',
          )
          clearPracticeSession()
        }
      } finally {
        if (practiceRef.current?.runId === runningSession.runId) {
          setIsPreparing(false)
        }
      }
    })()
  }, [applyKeyboardOctave, advancePractice, clearPracticeSession, matchEarlyPracticeInput, playbackRate, preparePracticeInput])

  useEffect(() => {
    if (!demonstrationPiece || !sourceMidi) {
      return
    }

    const piece = practicePieces[demonstrationPiece]
    const tracks = practiceTracksForPiece(piece, sourceMidi)

    if (!tracks) {
      return
    }

    const demonstrationVoice = demonstrationVoiceForPiece(piece)
    const demonstrationTrack = trackForPracticeVoice(
      piece,
      sourceMidi,
      demonstrationVoice,
      tracks,
    )

    if (demonstrationTrack === undefined) {
      return
    }

    const events = createPracticeEvents(
      sourceMidi.notes.filter((note) => note.track === demonstrationTrack),
    )
    const initialOctaveLevel = defaultOctaveLevelForVoice(
      piece,
      demonstrationVoice,
    )
    if (!piece.automaticallySwitchOctaves) {
      return
    }

    const octaveLevels = choosePracticeOctaveLevels(
      events,
      initialOctaveLevel,
    )
    const eventIndex = events.findLastIndex(
      (event) => event.start <= currentTime + 0.0001,
    )

    if (eventIndex >= 0) {
      applyKeyboardOctave(
        octaveLevels[eventIndex] ?? initialOctaveLevel,
        false,
      )
    }
  }, [applyKeyboardOctave, currentTime, demonstrationPiece, sourceMidi])

  const demonstrationPressedKeyboardCodes = useMemo(() => {
    if (!demonstrationPiece || !sourceMidi) {
      return new Set<string>()
    }

    const tracks = practiceTracksForPiece(
      practicePieces[demonstrationPiece],
      sourceMidi,
    )

    if (!tracks) {
      return new Set<string>()
    }

    const piece = practicePieces[demonstrationPiece]
    const demonstrationVoice = demonstrationVoiceForPiece(piece)
    const demonstrationTrack = trackForPracticeVoice(
      piece,
      sourceMidi,
      demonstrationVoice,
      tracks,
    )

    if (demonstrationTrack === undefined) {
      return new Set<string>()
    }

    const bindings = keyboardBindingsForOctaveLevel(keyboardOctaveLevel)

    return new Set(
      sourceMidi.notes
        .filter(
          (note) =>
            note.track === demonstrationTrack &&
            note.start <= currentTime + 0.0001 &&
            note.end > currentTime - 0.0001,
        )
        .flatMap((note) => {
        const binding = bindings.find((item) => item.pitch === note.pitch)

        return binding ? [binding.code] : []
        }),
    )
  }, [currentTime, demonstrationPiece, keyboardOctaveLevel, sourceMidi])

  useEffect(() => {
    const transport = transportRef.current

    if (!midi || isPlaying || isPreparing) {
      transport?.releaseKeyboardNotes()
      practicePressedKeysRef.current.clear()
      practiceMatchedPitchesRef.current.clear()
      setPressedKeyboardPitches(new Set())
      setPressedKeyboardCodes(new Set())
      return
    }

    const releaseAll = () => {
      transport?.releaseKeyboardNotes()
      practicePressedKeysRef.current.clear()
      pendingPracticeInputRef.current?.codes.clear()
      practiceMatchedPitchesRef.current.clear()
      setPressedKeyboardPitches(new Set())
      setPressedKeyboardCodes(new Set())
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        isEditableKeyboardTarget(event.target)
      ) {
        return
      }

      const activeOctaveLevel = keyboardOctaveLevelRef.current

      const octaveStep = keyboardOctaveStepForCode(event.code)

      if (octaveStep !== undefined) {
        event.preventDefault()

        if (event.repeat) {
          return
        }

        if (practiceRef.current) {
          return
        }

        const nextOctaveLevel = clampKeyboardOctaveLevel(
          activeOctaveLevel + octaveStep,
        )

        if (nextOctaveLevel !== activeOctaveLevel) {
          releaseAll()
          keyboardOctaveLevelRef.current = nextOctaveLevel
          setKeyboardOctaveLevel(nextOctaveLevel)
          void transport?.prepareKeyboardOctave(
            nextOctaveLevel,
            transposeSemitones,
          )
        }

        return
      }

      const octaveLevel = keyboardOctaveLevelForCode(event.code)

      if (octaveLevel !== undefined) {
        event.preventDefault()

        if (event.repeat) {
          return
        }

        if (practiceRef.current) {
          return
        }

        if (octaveLevel !== activeOctaveLevel) {
          releaseAll()
          keyboardOctaveLevelRef.current = octaveLevel
          setKeyboardOctaveLevel(octaveLevel)
          void transport?.prepareKeyboardOctave(
            octaveLevel,
            transposeSemitones,
          )
        }

        return
      }

      const activePractice = practiceRef.current
      const pending = pendingPracticeInputRef.current
      let playOctave = activeOctaveLevel
      let isEarlyMatch = false
      if (activePractice && pending?.runId === activePractice.runId) {
        const targetOctave = practiceOctaveForGate(activePractice, pending.gateIndex, activeOctaveLevel)
        const targetPitch = keyboardPitchForCode(event.code, targetOctave, transposeSemitones)
        if (activePractice.events[pending.gateIndex]?.notes.some((note) => note.pitch === targetPitch)) {
          playOctave = targetOctave
          isEarlyMatch = true
        }
      }
      const pitch = keyboardPitchForCode(event.code, playOctave, transposeSemitones)

      if (pitch === undefined) {
        return
      }

      event.preventDefault()

      if (event.repeat) {
        return
      }

      if (isEarlyMatch) pending?.codes.add(event.code)
      if (activePractice) practicePressedKeysRef.current.set(event.code, pitch)

      if (activePractice?.status === 'waiting') {
        const activeEvent = activePractice.events[activePractice.gateIndex]

        if (activeEvent?.notes.some((note) => note.pitch === pitch)) {
          practiceMatchedPitchesRef.current.add(pitch)
        }
      }
      setPressedKeyboardPitches((current) => {
        if (current.has(pitch)) {
          return current
        }

        return new Set(current).add(pitch)
      })
      setPressedKeyboardCodes((current) => {
        if (current.has(event.code)) {
          return current
        }

        return new Set(current).add(event.code)
      })
      const isDuetThree = activePractice?.piece === 'contrapunctus'

      void transport?.previewKeyDown(
        pitch,
        playOctave,
        isDuetThree
          ? {
              velocity: 0.93,
              useFullPiano: true,
              transposeSemitones,
            }
          : { transposeSemitones },
      )
      advancePractice()
    }

    const handleKeyUp = (event: KeyboardEvent) => {
      const pressedKeys = practicePressedKeysRef.current
      const pitch = practiceRef.current
        ? pressedKeys.get(event.code)
        : keyboardPitchForCode(event.code, keyboardOctaveLevelRef.current, transposeSemitones)

      if (pitch === undefined) {
        return
      }

      event.preventDefault()
      pressedKeys.delete(event.code)
      const pitchStillHeld = [...pressedKeys.values()].includes(pitch)
      if (!pitchStillHeld) transport?.previewKeyUp(pitch)
      setPressedKeyboardPitches((current) => {
        if (!current.has(pitch) || pitchStillHeld) {
          return current
        }

        const next = new Set(current)
        next.delete(pitch)
        return next
      })
      setPressedKeyboardCodes((current) => {
        if (!current.has(event.code)) {
          return current
        }

        const next = new Set(current)
        next.delete(event.code)
        return next
      })
    }

    const handleVisibilityChange = () => {
      if (document.hidden) {
        releaseAll()
      }
    }

    window.addEventListener('keydown', handleKeyDown)
    window.addEventListener('keyup', handleKeyUp)
    window.addEventListener('blur', releaseAll)
    document.addEventListener('visibilitychange', handleVisibilityChange)

    return () => {
      window.removeEventListener('keydown', handleKeyDown)
      window.removeEventListener('keyup', handleKeyUp)
      window.removeEventListener('blur', releaseAll)
      document.removeEventListener('visibilitychange', handleVisibilityChange)
      transport?.releaseKeyboardNotes()
      practicePressedKeysRef.current.clear()
      practiceMatchedPitchesRef.current.clear()
    }
  }, [
    advancePractice,
    isPlaying,
    isPreparing,
    keyboardListenerOctave,
    midi,
    transposeSemitones,
  ])

  useEffect(() => {
    const handleGoldInkToggle = (event: KeyboardEvent) => {
      if (
        event.code !== 'Digit0' ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        isEditableKeyboardTarget(event.target) ||
        sourceKind !== 'midi' ||
        !midi ||
        practiceRef.current ||
        demonstrationPieceRef.current
      ) {
        return
      }

      event.preventDefault()

      if (!event.repeat) {
        setGoldInkMode((active) => !active)
        setLiquidScoreMode(false)
      }
    }

    window.addEventListener('keydown', handleGoldInkToggle)

    return () => {
      window.removeEventListener('keydown', handleGoldInkToggle)
    }
  }, [midi, sourceKind])

  useEffect(() => {
    const handleLiquidScoreToggle = (event: KeyboardEvent) => {
      if (
        event.code !== 'Digit9' ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        isEditableKeyboardTarget(event.target) ||
        sourceKind !== 'midi' ||
        !midi ||
        practiceRef.current ||
        demonstrationPieceRef.current
      ) {
        return
      }

      event.preventDefault()

      if (!event.repeat) {
        setLiquidScoreMode((active) => !active)
        setGoldInkMode(false)
      }
    }

    window.addEventListener('keydown', handleLiquidScoreToggle)

    return () => {
      window.removeEventListener('keydown', handleLiquidScoreToggle)
    }
  }, [midi, sourceKind])

  useEffect(() => {
    const root = document.documentElement

    root.classList.toggle('gold-ink-mode', goldInkModeActive)

    return () => {
      root.classList.remove('gold-ink-mode')
    }
  }, [goldInkModeActive])

  useEffect(() => {
    const root = document.documentElement

    root.classList.toggle('liquid-score-mode', liquidScoreModeActive)

    return () => {
      root.classList.remove('liquid-score-mode')
    }
  }, [liquidScoreModeActive])

  useEffect(() => {
    const handleFullscreenChange = () => {
      setIsZen(Boolean(document.fullscreenElement))
    }

    document.addEventListener('fullscreenchange', handleFullscreenChange)
    return () => {
      document.removeEventListener('fullscreenchange', handleFullscreenChange)
    }
  }, [])

  const handleMidiFile = useCallback(async (file: File, handle?: FilePickerHandle) => {
    const requestId = ++loadRequestIdRef.current

    setError(null)

    try {
      const parsed = await parseMidi(file.name, await file.arrayBuffer())

      if (requestId !== loadRequestIdRef.current) {
        return
      }

      loadParsedMidi(parsed, 'midi', { handle: handle ?? 'reselect' })
    } catch (caughtError) {
      if (requestId !== loadRequestIdRef.current) {
        return
      }

      setError(
        caughtError instanceof Error
          ? caughtError.message
          : 'Could not parse this MIDI file.',
      )
    }
  }, [loadParsedMidi])

  const handleCsvFile = useCallback(async (file: File) => {
    const requestId = ++loadRequestIdRef.current

    setError(null)

    try {
      const parsed = parseGwCsv(file.name, await file.text())

      if (requestId !== loadRequestIdRef.current) {
        return
      }

      loadParsedMidi(parsed, 'csv')
    } catch (caughtError) {
      if (requestId !== loadRequestIdRef.current) {
        return
      }

      setError(
        caughtError instanceof Error
          ? caughtError.message
          : 'Could not parse this CSV file.',
      )
    }
  }, [loadParsedMidi])

  const handleCustomDuetFile = async (file: File) => {
    if (customDuetLoading) return

    setCustomDuetError(null)
    if (!isMidiFile(file)) {
      setCustomDuetError('Choose a MIDI file.')
      return
    }

    setCustomDuetLoading(true)
    try {
      setCustomDuetMidi(await parseCustomDuetMidi(file))
      setCustomDuetTrack(null)
    } catch {
      setCustomDuetError('Could not read playable notes from this MIDI file.')
    } finally {
      setCustomDuetLoading(false)
    }
  }

  const handleGameButton = useCallback((pieceId: PracticeSessionPiece) => {
    if (practiceRef.current) {
      clearPracticeSession()
      setCurrentTime(0)
      setIsPreparing(false)
      setIsOverview(false)
      return
    }

    setError(null)
    setActiveGameMenu((current) => (current === pieceId ? null : pieceId))
  }, [clearPracticeSession])

  const handleStartGame = useCallback(
    async (selection: PracticeSelection) => {
      const { pieceId, parsedOverride } = selection
      const piece = practicePieces[pieceId]
      const parsed = parsedOverride ?? sourceMidi
      const transport = transportRef.current

      if (
        !parsed ||
        !transport ||
        (!parsedOverride && sourceKind !== 'midi') ||
        (!parsedOverride && sourcePreset !== pieceId) ||
        (!parsedOverride && isPreparing)
      ) {
        return
      }

      let playerTrack: number
      let voice: PracticeVoice | null = null
      let initialOctaveLevel = DEFAULT_KEYBOARD_OCTAVE_LEVEL
      let companionTracks: number[] = []

      if (selection.pieceId === 'custom') {
        playerTrack = selection.playerTrack
      } else {
        const preset = practicePresets[selection.pieceId]
        voice = selection.voice
        const tracks = practiceTracksForPiece(preset, parsed)

        if (!tracks) {
          setError(
            `${preset.label} requires a ${preset.trackLayout === 'all' ? 'four' : 'two'}-voice MIDI file.`,
          )
          return
        }

        const track = trackForPracticeVoice(preset, parsed, voice, tracks)
        if (track === undefined) {
          setError(`Could not find ${practiceVoiceLabel(voice)}.`)
          return
        }

        playerTrack = track
        initialOctaveLevel = defaultOctaveLevelForVoice(preset, voice)
        const companionTrack = voice === 'upper' ? tracks.lower : tracks.upper
        companionTracks = preset.trackLayout === 'all'
          ? parsed.tracks.map(({ track }) => track).filter((track) => track !== playerTrack)
          : [companionTrack]
      }

      const fixedOctaveLevel = piece.automaticallySwitchOctaves
        ? null
        : initialOctaveLevel
      const practiceMidi = transposeMidi(parsed, transposeSemitones)
      let practice: Pick<PracticeSession, 'events' | 'octaveLevels' | 'companionNotes'>

      if (pieceId === 'custom') {
        practice = createCustomDuetPractice(
          practiceMidi.notes, playerTrack, initialOctaveLevel, transposeSemitones,
        )
      } else {
        const playerNotes = parsed.notes.filter((note) => note.track === playerTrack)
        const originalEvents = createPracticeEvents(playerNotes)
        if (originalEvents.length === 0) {
          setError('No playable notes were found for this voice.')
          return
        }

        if (
          transposeSemitones !== 0 && playerNotes.some(({ pitch }) =>
            pitch + transposeSemitones < KEYBOARD_MIN_MIDI ||
            pitch + transposeSemitones > KEYBOARD_MAX_MIDI,
          )
        ) {
          setError('This transposition puts notes outside the keyboard range.')
          return
        }

        practice = {
          events: practiceMidi === parsed
            ? originalEvents
            : createPracticeEvents(practiceMidi.notes.filter((note) => note.track === playerTrack)),
          octaveLevels: piece.automaticallySwitchOctaves
            ? choosePracticeOctaveLevels(originalEvents, initialOctaveLevel)
            : [],
          companionNotes: practiceMidi.notes.filter((note) => companionTracks.includes(note.track)),
        }
      }

      leaveGeneralMidi()
      if (parsedOverride) {
        loadParsedMidi(parsed, 'midi', {
          preset: pieceId === 'custom' ? undefined : pieceId,
          practice: true,
        })
      }
      setDemonstrationPiece(null)

      const { events, octaveLevels } = practice
      const firstEvent = events[0]
      const needsAccompanimentLeadIn =
        piece.playAccompanimentLeadIn &&
        firstEvent !== undefined &&
        firstEvent.start > 0
      const runId = ++practiceRunIdRef.current
      const nextVisibleTracks = new Set(parsed.tracks.map((track) => track.track))
      const nextOctaveLevel = octaveLevels[0] ?? initialOctaveLevel
      const session: PracticeSession = {
        runId,
        piece: pieceId,
        voice,
        playerTrack,
        transposeSemitones,
        fixedOctaveLevel,
        ...practice,
        duration: parsed.duration,
        gateIndex: 0,
        status: 'preparing',
      }

      if (practiceFrameRef.current !== null) {
        window.cancelAnimationFrame(practiceFrameRef.current)
        practiceFrameRef.current = null
      }

      playRequestIdRef.current += 1
      if (piece.usesIndependentAccompaniment) {
        transport.beginSeek()
      }
      transport.stop()
      transport.setPieceGain(
        pieceId === 'contrapunctus' ? CONTRAPUNCTUS_PLAYBACK_GAIN : 1,
      )
      transport.setTrackSoundOverrides(trackSoundOverridesForMidi(parsed))
      transport.load(practiceMidi.notes, practiceMidi.duration, nextVisibleTracks)
      transport.setVisibleTracks(nextVisibleTracks)
      practiceRef.current = session
      practicePressedKeysRef.current.clear()
      pendingPracticeInputRef.current = null
      practiceMatchedPitchesRef.current.clear()
      setPracticeHiddenTracks(new Set())
      setPracticeSession(session)
      setActiveGameMenu(null)
      setError(null)
      setTransposeSemitones(transposeSemitones)
      setReversePlayback(false)
      setVisibleTracks(nextVisibleTracks)
      setCurrentTime(needsAccompanimentLeadIn ? 0 : (firstEvent?.start ?? 0))
      setIsPlaying(false)
      setIsPreparing(true)
      setIsOverview(false)
      setKeyName(null)
      keyboardOctaveLevelRef.current = nextOctaveLevel
      setKeyboardOctaveLevel(nextOctaveLevel)
      setPressedKeyboardPitches(new Set())
      setPressedKeyboardCodes(new Set())

      try {
        await Promise.all([
          piece.usesIndependentAccompaniment
            ? Promise.all([
                transport.preparePractice(),
                transport.prepareTrackPianoBank(session.companionNotes),
              ]).then(() => undefined)
            : transport.preparePractice(),
          piece.automaticallySwitchOctaves
            ? transport.prepareKeyboardOctaves(octaveLevels, transposeSemitones)
            : transport.prepareKeyboardOctave(nextOctaveLevel, transposeSemitones),
        ])

        if (practiceRef.current?.runId !== runId) {
          return
        }

        if (pieceId === 'custom' && !firstEvent) {
          const pausedSession: PracticeSession = { ...session, status: 'paused' }
          currentTimeRef.current = 0
          practiceRef.current = pausedSession
          resumePracticeFromPause()
          return
        }

        if (needsAccompanimentLeadIn && firstEvent) {
          preparePracticeInput(session, session.gateIndex)
          duetTwoLeadInRef.current = true
          setIsDuetTwoLeadIn(true)
          if (piece.usesIndependentAccompaniment) {
            transport.playTrackPianoBank(
              session.companionNotes,
              0,
              firstEvent.start,
            )
          } else {
            await transport.playPracticeNotes(
              session.companionNotes,
              0,
              firstEvent.start,
            )
          }

          if (practiceRef.current?.runId !== runId) {
            return
          }

          const startedAt = performance.now()
          const durationMs = Math.max(
            1,
            (firstEvent.start / playbackRate) * 1000,
          )

          const advanceDuetTwoLeadIn = (now: number) => {
            if (
              practiceRef.current?.runId !== runId ||
              !duetTwoLeadInRef.current
            ) {
              return
            }

            const progress = Math.min(
              Math.max((now - startedAt) / durationMs, 0),
              1,
            )
            const nextTime = firstEvent.start * progress
            currentTimeRef.current = nextTime

            if (
              progress >= 1 ||
              now - lastPracticeUiUpdateRef.current >= 100
            ) {
              lastPracticeUiUpdateRef.current = now
              setCurrentTime(nextTime)
            }

            if (progress < 1) {
              duetTwoLeadInFrameRef.current = window.requestAnimationFrame(
                advanceDuetTwoLeadIn,
              )
              return
            }

            duetTwoLeadInFrameRef.current = null
            duetTwoLeadInRef.current = false
            setIsDuetTwoLeadIn(false)
            const readySession: PracticeSession = {
              ...session,
              status: 'waiting',
            }
            practiceRef.current = readySession
            matchEarlyPracticeInput(readySession)
            setPracticeSession(readySession)
            window.setTimeout(() => {
              if (practiceRef.current === readySession) advancePractice()
            }, 0)
          }

          currentTimeRef.current = 0
          lastPracticeUiUpdateRef.current = startedAt
          duetTwoLeadInFrameRef.current = window.requestAnimationFrame(
            advanceDuetTwoLeadIn,
          )
          return
        }

        const readySession: PracticeSession = {
          ...session,
          status: 'waiting',
        }

        practiceRef.current = readySession
        setPracticeSession(readySession)
      } catch (caughtError) {
        if (practiceRef.current?.runId === runId) {
          transport.stop()
          practiceRef.current = null
          setPracticeSession(null)
          setError(
            caughtError instanceof Error
              ? caughtError.message
              : 'Could not start Duet.',
          )
        }
      } finally {
        if (!practiceRef.current || practiceRef.current.runId === runId) {
          setIsPreparing(false)
        }
      }
    },
    [advancePractice, isPreparing, leaveGeneralMidi, loadParsedMidi, matchEarlyPracticeInput, playbackRate, preparePracticeInput, resumePracticeFromPause, sourceKind, sourceMidi, sourcePreset, transposeSemitones],
  )

  const handlePlay = useCallback(async (
    forcedStartAt?: number,
    midiOverride?: ParsedMidi,
    demonstration = demonstrationPieceRef.current !== null,
  ) => {
    if (practiceRef.current) {
      resumePracticeFromPause()
      return
    }

    const transport = transportRef.current
    const playableMidi = midiOverride ?? midi

    if (
      !playableMidi ||
      !transport ||
      (!midiOverride && isPreparing)
    ) {
      return
    }

    const startAt =
      forcedStartAt ??
      (isOverview || currentTime >= playableMidi.duration ? 0 : currentTime)
    const requestId = ++playRequestIdRef.current
    if (midiOverride) {
      const nextVisibleTracks = new Set(playableMidi.tracks.map((track) => track.track))
      transport.load(
        playableMidi.notes,
        playableMidi.duration,
        nextVisibleTracks,
      )
      setVisibleTracks(nextVisibleTracks)
    }

    setIsPreparing(true)
    setIsOverview(false)
    setKeyName(null)
    setCurrentTime(startAt)

    try {
      setError(null)
      const started = await transport.play(startAt, !demonstration && sourceKind === 'midi')

      if (requestId === playRequestIdRef.current) setIsPlaying(started)
    } catch (caughtError) {
      if (requestId === playRequestIdRef.current) {
        setIsPlaying(false)
        setError(
          caughtError instanceof Error
            ? caughtError.message
            : 'Could not start playback.',
        )
      }
    } finally {
      if (requestId === playRequestIdRef.current) {
        setIsPreparing(false)
      }
    }
  }, [currentTime, isOverview, isPreparing, midi, resumePracticeFromPause, sourceKind])

  const applyRefresh = useRef<(parsed: ParsedMidi) => void>(() => {})
  useLayoutEffect(() => {
    applyRefresh.current = (parsed) => {
      const transport = transportRef.current
      if (!transport || !sourceMidi || isPreparing || practiceActive || isDemonstration) return
      const transposed = transposeMidi(parsed, transposeSemitones)
      const next = reversePlayback ? reverseMidi(transposed) : transposed
      const time = Math.min(transport.getCurrentTime(), next.duration)
      const hidden = new Set(sourceMidi.tracks.map(t => t.track).filter(id => !visibleTracks.has(id)))
      const tracks = new Set(next.tracks.map(t => t.track).filter(id => !hidden.has(id)))
      transport.load(next.notes, next.duration, tracks)
      transport.seek(time)
      setSourceMidi(parsed)
      setVisibleTracks(tracks)
      setCurrentTime(time)
      setError(null)
      if (keyName) setKeyName(analyzeLocalKey(next.notes, time, next.duration)?.label ?? null)
      if (isPlaying) setIsPlaying(false)
      if (isPlaying && time < next.duration) void handlePlay(time)
      else transport.preloadCurrentSound()
    }
  })

  const refreshMidi = async (selected?: File) => {
    if (!refreshSource || !sourceMidi) return
    const request = ++loadRequestIdRef.current
    const playRequest = playRequestIdRef.current
    try {
      let buffer: ArrayBuffer
      if (refreshSource === 'default') {
        const response = await fetch(defaultMidiUrl, { cache: 'no-store' })
        if (!response.ok) throw new Error('Could not refresh the default MIDI file.')
        buffer = await response.arrayBuffer()
      } else {
        const file = refreshSource === 'reselect' ? selected : await refreshSource.getFile()
        if (!file || file.name !== sourceMidi.fileName) throw new Error('Select the current MIDI file.')
        buffer = await file.arrayBuffer()
      }
      const parsed = await parseMidi(sourceMidi.fileName, buffer)
      if (request === loadRequestIdRef.current && playRequest === playRequestIdRef.current) {
        applyRefresh.current(parsed)
      }
    } catch (error) {
      if (request === loadRequestIdRef.current && playRequest === playRequestIdRef.current) {
        setError(error instanceof Error ? error.message : 'Could not refresh the MIDI file.')
      }
    }
  }

  const handleInstrumentChange = useCallback((choice: InstrumentChoice) => {
    const transport = transportRef.current
    const useGeneralMidi = choice === 'generalMidi'
    if (!transport || isPreparing || choice === (generalMidiSelected ? 'generalMidi' : soundPreset) ||
        (useGeneralMidi && !generalMidiAvailable)) return

    const resumeAt = isPlaying && !midiOutputId ? transport.getCurrentTime() : undefined
    transport.setGeneralMidiPlayback(useGeneralMidi)
    setGeneralMidiSelected(useGeneralMidi)
    setError(null)
    if (choice !== 'generalMidi') {
      transport.setSoundPreset(choice)
      setSoundPreset(choice)
    }
    if (resumeAt !== undefined) {
      setIsPlaying(false)
      void handlePlay(resumeAt)
    } else {
      transport.preloadCurrentSound()
    }
  }, [generalMidiAvailable, generalMidiSelected, handlePlay, isPlaying, isPreparing, midiOutputId, soundPreset])

  const handleStartDemonstration = useCallback((
    pieceId: PracticePieceId,
    parsed?: ParsedMidi,
  ) => {
    const piece = practicePieces[pieceId]
    const demonstrationMidi = parsed ?? sourceMidi
    const tracks = demonstrationMidi
      ? practiceTracksForPiece(piece, demonstrationMidi)
      : null
    const demonstrationVoice = demonstrationVoiceForPiece(piece)
    const demonstrationTrack =
      tracks && demonstrationMidi
        ? trackForPracticeVoice(
            piece,
            demonstrationMidi,
            demonstrationVoice,
            tracks,
          )
        : undefined
    const events =
      demonstrationMidi && demonstrationTrack !== undefined
        ? createPracticeEvents(
            demonstrationMidi.notes.filter(
              (note) => note.track === demonstrationTrack,
            ),
          )
        : []
    const initialOctaveLevel = defaultOctaveLevelForVoice(
      piece,
      demonstrationVoice,
    )
    const octaveLevels = piece.automaticallySwitchOctaves
      ? choosePracticeOctaveLevels(events, initialOctaveLevel)
      : []
    const nextOctaveLevel = piece.automaticallySwitchOctaves
      ? (octaveLevels[0] ?? initialOctaveLevel)
      : initialOctaveLevel

    leaveGeneralMidi()
    setActiveGameMenu(null)
    setCompletedContrapunctusDemo(false)
    setDemonstrationPiece(piece.id)
    transportRef.current?.setPieceGain(
      piece.id === 'contrapunctus' ? CONTRAPUNCTUS_PLAYBACK_GAIN : 1,
    )
    if (demonstrationMidi) {
      transportRef.current?.setTrackSoundOverrides(
        trackSoundOverridesForMidi(demonstrationMidi),
      )
    }
    keyboardOctaveLevelRef.current = nextOctaveLevel
    setKeyboardOctaveLevel(nextOctaveLevel)
    void handlePlay(0, parsed, true)
  }, [handlePlay, leaveGeneralMidi, sourceMidi])

  const handleDuetChoice = useCallback(
    async (pieceId: PracticePieceId, mode: DuetMode) => {
      if (isPreparing) {
        return
      }

      const piece = practicePieces[pieceId]
      setActiveGameMenu(null)
      if (sourcePreset === piece.id) {
        if (mode === 'demonstration') {
          handleStartDemonstration(piece.id)
        } else {
          void handleStartGame({ pieceId: piece.id, voice: mode })
        }
        return
      }

      setError(null)
      setIsPreparing(true)
      const requestId = ++loadRequestIdRef.current
      let startedMode = false

      try {
        const response = await fetch(
          `${import.meta.env.BASE_URL}${piece.fileName}`,
        )

        if (!response.ok) {
          throw new Error(`Could not load ${piece.fileName}.`)
        }

        const parsed = await parseMidi(
          piece.fileName,
          await response.arrayBuffer(),
        )

        if (requestId !== loadRequestIdRef.current) {
          return
        }

        if (mode === 'demonstration') {
          leaveGeneralMidi()
          loadParsedMidi(parsed, 'midi', { preset: piece.id })
          startedMode = true
          handleStartDemonstration(piece.id, parsed)
        } else {
          await handleStartGame({ pieceId: piece.id, voice: mode, parsedOverride: parsed })
        }
      } catch (caughtError) {
        if (requestId === loadRequestIdRef.current) {
          setError(
              caughtError instanceof Error
              ? caughtError.message
              : `Could not load ${piece.fileName}.`,
          )
        }
      } finally {
        if (requestId === loadRequestIdRef.current && !startedMode) {
          setIsPreparing(false)
        }
      }
    },
    [
      handleStartDemonstration,
      handleStartGame,
      isPreparing,
      leaveGeneralMidi,
      loadParsedMidi,
      sourcePreset,
    ],
  )

  const handlePause = useCallback(() => {
    const transport = transportRef.current

    if (practiceRef.current) {
      const session = practiceRef.current
      const nextGateIndex =
        session.status === 'running'
          ? Math.min(session.gateIndex + 1, session.events.length)
          : session.gateIndex
      const pausedSession: PracticeSession = {
        ...session,
        runId: ++practiceRunIdRef.current,
        gateIndex: nextGateIndex,
        status: 'paused',
      }

      if (practiceFrameRef.current !== null) {
        window.cancelAnimationFrame(practiceFrameRef.current)
        practiceFrameRef.current = null
      }

      if (duetTwoLeadInFrameRef.current !== null) {
        window.cancelAnimationFrame(duetTwoLeadInFrameRef.current)
        duetTwoLeadInFrameRef.current = null
      }

      duetTwoLeadInRef.current = false
      setIsDuetTwoLeadIn(false)
      practicePressedKeysRef.current.clear()
      pendingPracticeInputRef.current = null
      practiceMatchedPitchesRef.current.clear()
      setPressedKeyboardPitches(new Set())
      setPressedKeyboardCodes(new Set())
      practiceRef.current = pausedSession
      setPracticeSession(pausedSession)
      transport?.beginSeek({
        preserveMainPiano:
          practicePieces[session.piece].usesIndependentAccompaniment,
      })
      setCurrentTime(currentTimeRef.current)
      setIsPlaying(false)
      setIsPreparing(false)
      setIsOverview(false)
      return
    }

    if (!transport) {
      return
    }

    playRequestIdRef.current += 1
    transport.pause()
    setCurrentTime(transport.getCurrentTime())
    setIsPlaying(false)
    setIsPreparing(false)
  }, [clearPracticeSession])

  useEffect(() => {
    const handlePlaybackShortcut = (event: KeyboardEvent) => {
      if (
        event.code !== 'Backspace' ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        !midi ||
        isPreparing
      ) {
        return
      }

      event.preventDefault()

      if (event.repeat) {
        return
      }

      if (isPlaying || isPracticeAnimating) {
        handlePause()
        return
      }

      void handlePlay()
    }

    window.addEventListener('keydown', handlePlaybackShortcut)

    return () => {
      window.removeEventListener('keydown', handlePlaybackShortcut)
    }
  }, [handlePause, handlePlay, isPlaying, isPracticeAnimating, isPreparing, midi])

  const handleStop = useCallback(() => {
    seekWasPlayingRef.current = false
    if (isPreparing) loadRequestIdRef.current += 1
    if (practiceRef.current) {
      clearPracticeSession()
      setCurrentTime(0)
      setIsPlaying(false)
      setIsPreparing(false)
      setIsOverview(false)
      return
    }

    playRequestIdRef.current += 1
    if (
      demonstrationPiece &&
      practicePieces[demonstrationPiece].usesIndependentAccompaniment
    ) {
      transportRef.current?.clearTrackPianoBank()
    }
    transportRef.current?.stop()
    setCurrentTime(0)
    setIsPlaying(false)
    setIsPreparing(false)
    setIsOverview(false)
    setDemonstrationPiece(null)
    setCompletedContrapunctusDemo(false)
  }, [clearPracticeSession, demonstrationPiece, isPreparing])

  const handleSeekStart = useCallback(() => {
    const session = practiceRef.current
    playRequestIdRef.current += 1
    seekWasPlayingRef.current = isPlaying

    if (session) {
      const pausedSession: PracticeSession = {
        ...session,
        runId: ++practiceRunIdRef.current,
        status: 'paused',
      }

      if (practiceFrameRef.current !== null) {
        window.cancelAnimationFrame(practiceFrameRef.current)
        practiceFrameRef.current = null
      }

      if (duetTwoLeadInFrameRef.current !== null) {
        window.cancelAnimationFrame(duetTwoLeadInFrameRef.current)
        duetTwoLeadInFrameRef.current = null
      }

      duetTwoLeadInRef.current = false
      setIsDuetTwoLeadIn(false)
      practicePressedKeysRef.current.clear()
      pendingPracticeInputRef.current = null
      practiceMatchedPitchesRef.current.clear()
      practiceRef.current = pausedSession
      setPracticeSession(pausedSession)
      setPressedKeyboardPitches(new Set())
      setPressedKeyboardCodes(new Set())
    }

    transportRef.current?.beginSeek({
      preserveMainPiano:
        session !== null &&
        practicePieces[session.piece].usesIndependentAccompaniment,
    })
    setIsPlaying(false)
  }, [isPlaying])

  const handleSeekPreview = useCallback((time: number) => {
    currentTimeRef.current = time
    setCurrentTime(time)
    setIsOverview(false)
  }, [])

  const handleSeekCommit = useCallback((time: number) => {
    const session = practiceRef.current

    if (session) {
      const nextGateIndex = session.events.findIndex(
        (event) => event.start >= time,
      )
      const nextEvent =
        nextGateIndex === -1 ? undefined : session.events[nextGateIndex]
      const isAtGate =
        nextEvent !== undefined && Math.abs(nextEvent.start - time) < 0.02
      const nextStatus: PracticeStatus =
        nextGateIndex === -1 && time >= session.duration
          ? 'complete'
          : isAtGate
            ? 'waiting'
            : 'paused'
      const nextSession: PracticeSession = {
        ...session,
        gateIndex:
          nextGateIndex === -1 ? session.events.length : nextGateIndex,
        status: nextStatus,
      }

      const needsTrackPianoBank =
        practicePieces[session.piece].usesIndependentAccompaniment &&
        nextStatus !== 'complete'
      const activeSession: PracticeSession = needsTrackPianoBank
        ? { ...nextSession, status: 'preparing' }
        : nextSession

      practiceRef.current = activeSession
      setPracticeSession(activeSession)

      const finalizeSeek = () => {
        if (practiceRef.current?.runId !== activeSession.runId) {
          return
        }

        practiceRef.current = nextSession
        setPracticeSession(nextSession)

        if (
          nextStatus === 'waiting' &&
          practicePieces[nextSession.piece].automaticallySwitchOctaves
        ) {
          applyKeyboardOctave(
            nextSession.octaveLevels[nextSession.gateIndex] ??
              keyboardOctaveLevelRef.current,
            false,
          )
        }

        if (nextStatus === 'paused') {
          resumePracticeFromPause()
        }
      }

      if (needsTrackPianoBank) {
        setIsPreparing(true)
        void transportRef.current
          ?.prepareTrackPianoBank(activeSession.companionNotes)
          .then(finalizeSeek)
          .catch((caughtError) => {
            if (practiceRef.current?.runId !== activeSession.runId) {
              return
            }

            setError(
              caughtError instanceof Error
                ? caughtError.message
                : 'Could not prepare accompaniment.',
            )
            clearPracticeSession()
          })
          .finally(() => {
            if (practiceRef.current?.runId === activeSession.runId) {
              setIsPreparing(false)
            }
          })
      } else {
        finalizeSeek()
      }
    }

    setCurrentTime(time)
    setIsOverview(false)
    const resumePlayback = !session && seekWasPlayingRef.current
    seekWasPlayingRef.current = false
    transportRef.current?.seek(time)
    if (resumePlayback) void handlePlay(time)
  }, [applyKeyboardOctave, clearPracticeSession, handlePlay, resumePracticeFromPause])

  const handlePlaybackRateChange = useCallback((rate: PlaybackRate) => {
    if (
      practiceRef.current?.status === 'running' ||
      practiceRef.current?.status === 'resuming'
    ) {
      return
    }

    const nextRate = normalizePlaybackRate(rate)
    setPlaybackRate(nextRate)
    transportRef.current?.setPlaybackRate(nextRate)
  }, [])

  const handleToggleReversePlayback = useCallback(() => {
    if (!sourceMidi || isPlaying || isPreparing || practiceRef.current) {
      return
    }

    const nextReversePlayback = !reversePlayback
    const transposed = transposeMidi(sourceMidi, transposeSemitones)
    const nextMidi = nextReversePlayback ? reverseMidi(transposed) : transposed

    playRequestIdRef.current += 1
    transportRef.current?.load(nextMidi.notes, nextMidi.duration, visibleTracks)
    transportRef.current?.preloadCurrentSound()
    transportRef.current?.seek(0)
    setReversePlayback(nextReversePlayback)
    setCurrentTime(0)
    setIsPlaying(false)
    setIsPreparing(false)
    setIsOverview(false)
    setKeyName(null)
  }, [
    isPlaying,
    isPreparing,
    reversePlayback,
    sourceMidi,
    transposeSemitones,
    visibleTracks,
  ])

  const handleTransposeChange = useCallback(
    (semitones: number) => {
      if (practiceRef.current) {
        return
      }

      const nextTranspose = clampTranspose(semitones)
      setTransposeSemitones(nextTranspose)
      setKeyName(null)

      if (!sourceMidi) {
        return
      }

      const transposed = transposeMidi(sourceMidi, nextTranspose)
      const nextMidi = reversePlayback ? reverseMidi(transposed) : transposed
      const transport = transportRef.current
      const wasOverview = isOverview && !isPlaying
      const transportTime = transport?.getCurrentTime() ?? currentTime
      const nextTime = wasOverview
        ? nextMidi.duration
        : Math.min(Math.max(transportTime, 0), nextMidi.duration)

      transport?.load(nextMidi.notes, nextMidi.duration, visibleTracks)
      transport?.preloadCurrentSound()
      void transport?.prepareKeyboardOctave(
        keyboardOctaveLevelRef.current,
        nextTranspose,
      )
      transport?.seek(nextTime)

      if (isPlaying) {
        setIsOverview(false)
        setIsPlaying(false)
        void handlePlay(nextTime)
      } else {
        setIsOverview(wasOverview)
      }

      setCurrentTime(nextTime)
    },
    [
      currentTime,
      handlePlay,
      isOverview,
      isPlaying,
      reversePlayback,
      sourceMidi,
      visibleTracks,
    ],
  )

  const handleToggleTrack = useCallback((track: number) => {
    const session = practiceRef.current
    if (session) {
      if (track !== session.playerTrack) {
        setPracticeHiddenTracks((previous) => {
          const next = new Set(previous)
          if (!next.delete(track)) next.add(track)
          return next
        })
      }
      return
    }

    setVisibleTracks((previous) => {
      const next = new Set(previous)

      if (next.has(track)) {
        next.delete(track)
      } else {
        next.add(track)
      }

      return next
    })
  }, [])

  const handleToggleZen = useCallback(() => {
    const app = appRef.current

    if (!app) {
      return
    }

    if (document.fullscreenElement) {
      void document.exitFullscreen().finally(() => setIsZen(false))
      return
    }

    void app.requestFullscreen().catch(() => setIsZen(false))
  }, [])

  const handleToggleKeyAnalysis = useCallback(() => {
    if (!midi || isPlaying || isPreparing || practiceRef.current) {
      return
    }

    setKeyName((current) => {
      if (current) {
        return null
      }

      return analyzeLocalKey(midi.notes, currentTime, midi.duration)?.label ?? null
    })
  }, [currentTime, isPlaying, isPreparing, midi])

  const closeDuetMenu = useCallback(() => {
    setDuetMenuOpen(false)
    setActiveGameMenu(null)
  }, [])

  const customDuetActive = practiceSession?.piece === 'custom'
  const customDuetExpanded = activeGameMenu === 'custom'
  const customDuetVoice = customDuetMidi?.voices.find(({ track }) => track === customDuetTrack)

  useEffect(() => {
    if (!duetMenuOpen) return

    const closeOutside = (event: PointerEvent) => {
      if (event.target instanceof Node && !duetMenuRef.current?.contains(event.target)) {
        closeDuetMenu()
      }
    }

    document.addEventListener('pointerdown', closeOutside)
    return () => document.removeEventListener('pointerdown', closeOutside)
  }, [closeDuetMenu, duetMenuOpen])

  const getTransportTime = useCallback(() => {
    if (practiceRef.current || duetTwoLeadInRef.current) {
      return currentTimeRef.current
    }

    return transportRef.current?.getCurrentTime() ?? 0
  }, [])

  return (
    <main
      className={
        goldInkModeActive
          ? isZen
            ? 'app-shell is-zen is-gold-ink-mode'
            : 'app-shell is-gold-ink-mode'
          : liquidScoreModeActive
            ? isZen
              ? 'app-shell is-zen is-liquid-score-mode'
              : 'app-shell is-liquid-score-mode'
            : isZen
              ? 'app-shell is-zen'
              : 'app-shell'
      }
      ref={appRef}
    >
      <header className="topbar">
        <div
          className="game-controls"
          ref={duetMenuRef}
          onKeyDown={(event) => {
            if (duetMenuOpen && event.key === 'Escape') {
              event.stopPropagation()
              closeDuetMenu()
              duetButtonRef.current?.focus()
            }
          }}
          onBlur={(event) => {
            if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) {
              closeDuetMenu()
            }
          }}
        >
          <button
            ref={duetButtonRef}
            className={duetMenuOpen || practiceSession || demonstrationPiece ? 'game-button is-active' : 'game-button'}
            type="button"
            aria-expanded={duetMenuOpen}
            onClick={() => duetMenuOpen ? closeDuetMenu() : setDuetMenuOpen(true)}
          >
            Duets <ChevronDown size={15} aria-hidden="true" />
          </button>
          {duetMenuOpen ? (
            <div className="game-menu" role="group" aria-label="Duets">
              {Object.values(practicePresets).map((piece) => {
                const expanded = activeGameMenu === piece.id
                const active = practiceSession?.piece === piece.id || demonstrationPiece === piece.id
                const choose = (mode: DuetMode) => {
                  closeDuetMenu()
                  duetButtonRef.current?.focus()
                  void handleDuetChoice(piece.id, mode)
                }

                return (
                  <div className="game-menu__piece" key={piece.id}>
                    <button
                      type="button"
                      className={active ? 'is-active' : undefined}
                      aria-expanded={practiceSession ? undefined : expanded}
                      disabled={practiceSession !== null && practiceSession.piece !== piece.id}
                      title={practiceSession?.piece === piece.id ? `End ${piece.label}` : `Play ${piece.fileName}`}
                      onClick={() => {
                        handleGameButton(piece.id)
                        if (practiceSession) {
                          closeDuetMenu()
                          duetButtonRef.current?.focus()
                        }
                      }}
                    >
                      {practiceSession?.piece === piece.id ? `End ${piece.label}` : piece.label}
                      {!practiceSession ? <ChevronDown size={13} aria-hidden="true" /> : null}
                    </button>
                    {expanded ? (
                      <div className="game-menu__voices" role="group" aria-label={`${piece.label} voice`}>
                        {practiceVoiceOptions(piece).map(({ id, label }) => (
                          <button key={id} type="button" onClick={() => choose(id)}>
                            {label}
                          </button>
                        ))}
                        <button type="button" onClick={() => choose('demonstration')}>
                          Demonstration
                        </button>
                      </div>
                    ) : null}
                  </div>
                )
              })}
              <div className="game-menu__piece game-menu__custom">
                <button
                  type="button"
                  className={customDuetActive ? 'is-active' : undefined}
                  aria-expanded={customDuetMidi && !practiceSession ? customDuetExpanded : undefined}
                  disabled={practiceSession ? !customDuetActive : customDuetLoading}
                  onClick={() => {
                    if (customDuetActive) {
                      handleGameButton('custom')
                      closeDuetMenu()
                      duetButtonRef.current?.focus()
                    } else if (customDuetMidi) {
                      handleGameButton('custom')
                    } else {
                      setActiveGameMenu('custom')
                      customDuetInputRef.current?.click()
                    }
                  }}
                >
                  <span>
                    {customDuetActive
                      ? `End ${customDuetVoice?.label ?? 'Custom Duet'}`
                      : customDuetVoice?.label ?? (customDuetMidi ? 'Select Voice' : 'Import MIDI...')}
                  </span>
                  {customDuetMidi && !practiceSession ? <ChevronDown size={13} aria-hidden="true" /> : null}
                </button>
                {customDuetExpanded && !practiceSession ? (
                  <div className="game-menu__voices" role="group" aria-label="Custom MIDI voices">
                    {customDuetMidi?.voices.map(({ track, label }) => (
                      <button
                        key={track}
                        type="button"
                        disabled={customDuetLoading || isPreparing}
                        onClick={() => {
                          if (practiceRef.current) return
                          setCustomDuetTrack(track)
                          closeDuetMenu()
                          duetButtonRef.current?.focus()
                          void handleStartGame({ pieceId: 'custom', playerTrack: track, parsedOverride: customDuetMidi.midi })
                        }}
                      >
                        <span>{label}</span>
                      </button>
                    ))}
                    {customDuetMidi ? (
                      <button type="button" disabled={customDuetLoading} onClick={() => customDuetInputRef.current?.click()}>
                        Replace MIDI...
                      </button>
                    ) : null}
                    {customDuetError ? <p className="error-line" role="alert">{customDuetError}</p> : null}
                  </div>
                ) : null}
              </div>
            </div>
          ) : null}
          <input
            ref={customDuetInputRef}
            type="file"
            accept=".mid,.midi"
            hidden
            onChange={(event) => {
              const file = event.currentTarget.files?.[0]
              event.currentTarget.value = ''
              if (file) void handleCustomDuetFile(file)
            }}
          />
        </div>
        <div className="topbar__sources">
        <MidiDropzone
          accept=".mid,.midi"
          defaultFileName={defaultMidiFileName}
          emptyHint=".mid / .midi"
          emptyLabel="MIDI"
          fileName={sourceKind === 'midi' ? sourceMidi?.fileName ?? null : null}
          isActive={sourceKind === 'midi'}
          isSupportedFile={isMidiFile}
          kind="midi"
          noteCount={sourceKind === 'midi' ? sourceMidi?.notes.length ?? 0 : 0}
          onFile={handleMidiFile}
          onRefresh={refreshSource && !isPreparing && !practiceActive && !isDemonstration ? refreshMidi : undefined}
          reselectOnRefresh={refreshSource === 'reselect'}
          onLoadDefault={() => {
            void loadDefaultMidi()
          }}
        />
        <MidiDropzone
          accept="text/csv"
          defaultFileName={defaultCsvFileName}
          emptyHint={
            <>
              .csv (h = h<sub>+</sub> − i h<sub>×</sub>)
            </>
          }
          emptyLabel="GW CSV"
          fileName={sourceKind === 'csv' ? sourceMidi?.fileName ?? null : null}
          isActive={sourceKind === 'csv'}
          isSupportedFile={isCsvFile}
          kind="csv"
          noteCount={sourceKind === 'csv' ? sourceMidi?.notes.length ?? 0 : 0}
          onFile={handleCsvFile}
          onLoadDefault={() => {
            void loadDefaultCsv()
          }}
        />
        </div>
      </header>

      <CanvasView
            midi={midi}
            currentTime={currentTime}
            isAnimating={isPlaying || isPracticeAnimating}
            isOverview={isOverview}
            getCurrentTime={getTransportTime}
            visibleTracks={displayedTracks}
            motifGroups={motifGroups}
            motifTraceEnabled={motifTraceEnabled && sourceKind === 'midi'}
            subjectTraces={duetThreeSubjectTraces}
            symmetryGroups={symmetryGroups}
            axisSymmetryEnabled={axisSymmetryEnabled && sourceKind === 'midi'}
            centerSymmetryEnabled={centerSymmetryEnabled && sourceKind === 'midi'}
            showChromaticLines={showChromaticLines}
            showStaffLines={showStaffLines}
            goldInkMode={goldInkModeActive}
            liquidScoreMode={liquidScoreModeActive}
            highlightedPitches={pressedKeyboardPitches}
            keyboardOctaveLevel={keyboardOctaveLevel}
            transposeSemitones={transposeSemitones}
            pressedKeyboardCodes={
              isDemonstration
                ? demonstrationPressedKeyboardCodes
                : pressedKeyboardCodes
            }
            keyboardIndexVisible={
              Boolean(midi) && (!isPlaying || isDemonstration) && !isPreparing
            }
            keyName={keyName}
            cutoffTime={
              sourcePreset === 'contrapunctus'
                ? BACH_CUTOFF_SECONDS
                : null
            }
      />

      {error ? <p className="error-line">{error}</p> : null}

      <div className="controls-anchor" ref={controlsAnchorRef}>
        <Controls
            disabled={!midi}
            practiceActive={practiceActive}
            practicePlayerTrack={practiceSession?.playerTrack}
            practicePaused={practiceSession?.status === 'paused'}
            demonstrationActive={isDemonstration}
            practiceRateLocked={isPracticeAnimating}
            isPlaying={isPlaying}
            isPreparing={isPreparing}
            keyAnalysisVisible={Boolean(keyName)}
            isZen={isZen}
            currentTime={currentTime}
            duration={midi?.duration ?? 0}
            progressMarkers={
              demonstrationPiece === 'contrapunctus'
                ? CONTRAPUNCTUS_SUBJECT_ENTRY_MARKERS
                : []
            }
            soundPreset={generalMidiSelected ? 'generalMidi' : soundPreset}
            generalMidiAvailable={generalMidiAvailable && !isPreparing}
            reversePlayback={reversePlayback}
            playbackRate={playbackRate}
            volume={volume}
            transposeSemitones={transposeSemitones}
            midiOutputPorts={midiOutputPorts}
            midiOutputId={midiOutputId}
            midiOutputState={midiOutputState}
            motifTraceEnabled={motifTraceEnabled}
            motifOccurrenceCount={motifOccurrenceCount}
            midiAnalysisAvailable={sourceKind === 'midi'}
            axisSymmetryEnabled={axisSymmetryEnabled}
            centerSymmetryEnabled={centerSymmetryEnabled}
            showChromaticLines={showChromaticLines}
            showStaffLines={showStaffLines}
            tracks={midi?.tracks ?? []}
            visibleTracks={displayedTracks}
            onPlay={handlePlay}
            onPause={handlePause}
            onStop={handleStop}
            onToggleReversePlayback={handleToggleReversePlayback}
            onSeekStart={handleSeekStart}
            onSeekPreview={handleSeekPreview}
            onSeekCommit={handleSeekCommit}
            onSoundPresetChange={handleInstrumentChange}
            onPlaybackRateChange={handlePlaybackRateChange}
            onVolumeChange={setVolume}
            onTransposeChange={handleTransposeChange}
            onRequestMidiOutputs={requestMidiOutputPorts}
            onMidiOutputChange={handleMidiOutputChange}
            onToggleMotifTrace={() =>
              setMotifTraceEnabled((enabled) => !enabled)
            }
            onToggleAxisSymmetry={() =>
              setAxisSymmetryEnabled((enabled) => !enabled)
            }
            onToggleCenterSymmetry={() =>
              setCenterSymmetryEnabled((enabled) => !enabled)
            }
            onToggleChromaticLines={() =>
              setShowChromaticLines((enabled) => !enabled)
            }
            onToggleStaffLines={() => setShowStaffLines((enabled) => !enabled)}
            onToggleKeyAnalysis={handleToggleKeyAnalysis}
            onToggleTrack={handleToggleTrack}
            onToggleZen={handleToggleZen}
        />
        {activeSequence && practiceSequencePosition ? (
          <PracticeSequence
            sequence={activeSequence}
            position={practiceSequencePosition}
          />
        ) : null}
      </div>
    </main>
  )
}

export default App
