import type { MotifGroup } from '../midi/motifAnalysis'
import type { SubjectTrace } from '../midi/contrapunctusSubjects'
import type { ParsedMidi, PitchRange } from '../midi/noteTypes'
import type { SymmetryGroups } from '../midi/symmetryAnalysis'
import { GoldMeteorRenderer } from './goldMeteorRenderer'
import { getInkCoordinates, renderInkFlow } from './inkRenderer'
import { LiquidScoreRenderer } from './liquidRenderer'
import { renderMotifTrace } from './motifRenderer'
import { renderSubjectTraces } from './subjectRenderer'
import { renderGrandStaff } from './staffRenderer'
import { renderSymmetryTrace } from './symmetryRenderer'
import { renderGwWaveform } from './waveformRenderer'

interface DrawFrameOptions {
  ctx: CanvasRenderingContext2D
  width: number
  height: number
  midi: ParsedMidi | null
  currentTime: number
  overviewProgress?: number
  visibleTracks: ReadonlySet<number>
  motifGroups?: MotifGroup[]
  motifTraceEnabled?: boolean
  subjectTraces?: SubjectTrace[]
  symmetryGroups?: SymmetryGroups
  axisSymmetryEnabled?: boolean
  centerSymmetryEnabled?: boolean
  showChromaticLines?: boolean
  showStaffLines?: boolean
  goldInkMode?: boolean
  liquidScoreMode?: boolean
  goldMeteorRenderer: GoldMeteorRenderer
  liquidScoreRenderer: LiquidScoreRenderer
  isAnimating?: boolean
  highlightedPitches?: ReadonlySet<number>
  keyboardRange?: PitchRange
  keyName?: string | null
  cutoffTime?: number | null
  showEmptyState?: boolean
}

const clamp = (value: number, min: number, max: number) =>
  Math.min(Math.max(value, min), max)

export const drawPaperBackground = (
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
) => {
  ctx.fillStyle = '#fbfaf4'
  ctx.fillRect(0, 0, width, height)

  const paperGrain = ctx.createLinearGradient(0, 0, width, height)
  paperGrain.addColorStop(0, 'rgba(255,255,255,0.22)')
  paperGrain.addColorStop(0.48, 'rgba(226,216,194,0.08)')
  paperGrain.addColorStop(1, 'rgba(188,179,156,0.09)')
  ctx.fillStyle = paperGrain
  ctx.fillRect(0, 0, width, height)
}

export const drawVisualizationFrame = ({
  ctx,
  width,
  height,
  midi,
  currentTime,
  overviewProgress = 0,
  visibleTracks,
  motifGroups = [],
  motifTraceEnabled = false,
  subjectTraces = [],
  symmetryGroups = { axis: [], center: [] },
  axisSymmetryEnabled = false,
  centerSymmetryEnabled = false,
  showChromaticLines = true,
  showStaffLines = true,
  goldInkMode = false,
  liquidScoreMode = false,
  goldMeteorRenderer,
  liquidScoreRenderer,
  isAnimating = false,
  highlightedPitches = new Set<number>(),
  keyboardRange,
  keyName = null,
  cutoffTime = null,
}: DrawFrameOptions) => {
  ctx.clearRect(0, 0, width, height)

  if (liquidScoreMode && midi) {
    liquidScoreRenderer.render({
      ctx,
      width,
      height,
      midi,
      currentTime,
      visibleTracks,
      isAnimating,
      keyboardPitches: highlightedPitches,
    })
    return
  }

  if (goldInkMode && midi) {
    goldMeteorRenderer.render({
      ctx,
      width,
      height,
      notes: midi.notes,
      duration: midi.duration,
      pitchRange: midi.pitchRange,
      currentTime,
      visibleTracks,
      isAnimating,
      keyboardPitches: highlightedPitches,
    })
    return
  }

  drawPaperBackground(ctx, width, height)

  if (!midi) {
    return
  }

  const waveformHeight = midi.gwWaveform
    ? clamp(height * 0.24, 96, 158)
    : 0
  const inkHeight = Math.max(1, height - waveformHeight)
  const options = {
    ctx,
    width,
    height: inkHeight,
    notes: midi.notes,
    duration: midi.duration,
    currentTime,
    overviewProgress,
    keyboardRange,
    visibleTracks,
  }

  const coordinates = getInkCoordinates({
    width,
    height: inkHeight,
    notes: midi.notes,
    duration: midi.duration,
    currentTime,
    overviewProgress,
    keyboardRange,
  })
  renderGrandStaff({
    ctx,
    width,
    height: inkHeight,
    coordinates,
    showChromaticLines,
    showStaffLines,
    highlightedPitches,
  })

  if (cutoffTime !== null) {
    const cutoffX = coordinates.timeToX(cutoffTime)

    if (cutoffX >= -1 && cutoffX <= width + 1) {
      ctx.save()
      ctx.strokeStyle = 'rgba(47, 44, 39, 0.52)'
      ctx.lineWidth = 1
      ctx.beginPath()
      ctx.moveTo(cutoffX, 0)
      ctx.lineTo(cutoffX, inkHeight)
      ctx.stroke()
      ctx.restore()
    }
  }

  if (keyName) {
    ctx.save()
    ctx.fillStyle = 'rgba(47, 44, 39, 0.76)'
    ctx.font = '600 14px "Courier New", "Courier Prime", Courier, monospace'
    ctx.textAlign = 'right'
    ctx.textBaseline = 'top'
    ctx.fillText(keyName, width - 20, 18)
    ctx.restore()
  }

  const inkMetrics = renderInkFlow(options)

  if (subjectTraces.length > 0) {
    renderSubjectTraces({
      ctx,
      traces: subjectTraces,
      notes: midi.notes,
      currentTime,
      coordinates: inkMetrics.coordinates,
      visibleTracks,
    })
  }

  if (motifTraceEnabled && motifGroups.length > 0) {
    renderMotifTrace({
      ctx,
      groups: motifGroups,
      notes: midi.notes,
      currentTime,
      coordinates: inkMetrics.coordinates,
      visibleTracks,
    })
  }

  if (axisSymmetryEnabled && symmetryGroups.axis.length > 0) {
    renderSymmetryTrace({
      ctx,
      occurrences: symmetryGroups.axis,
      notes: midi.notes,
      currentTime,
      coordinates: inkMetrics.coordinates,
      visibleTracks,
    })
  }

  if (centerSymmetryEnabled && symmetryGroups.center.length > 0) {
    renderSymmetryTrace({
      ctx,
      occurrences: symmetryGroups.center,
      notes: midi.notes,
      currentTime,
      coordinates: inkMetrics.coordinates,
      visibleTracks,
    })
  }

  if (midi.gwWaveform) {
    renderGwWaveform({
      ctx,
      width,
      top: inkHeight,
      height: waveformHeight,
      waveform: midi.gwWaveform,
      duration: midi.duration,
      currentTime,
      overviewProgress,
      visibleTracks,
    })
  }
}
