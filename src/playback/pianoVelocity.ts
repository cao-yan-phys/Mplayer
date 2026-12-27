const LAYER_SCALE = 4.99
const layerStepsDb: Record<number, number[]> = {
  21: [8.6, 3.9, 2.5, 3.3],
  24: [5.4, 2.3, 1.9, 3.2],
  27: [5.7, 3.6, 2.4, 3.4],
  30: [11.8, 3.6, 1.7, 3.6],
  33: [9.4, 2.6, 2.5, 3.3],
  36: [11.2, 3.0, 2.7, 4.3],
  39: [6.2, 2.3, 1.8, 4.5],
  42: [9.1, 3.5, 1.8, 4.4],
  45: [8.7, 2.5, 2.9, 5.4],
  48: [8.0, 3.3, 2.1, 4.6],
  51: [7.9, 1.9, 1.9, 4.6],
  54: [7.4, 4.2, 2.4, 5.6],
  57: [10.8, 4.1, 4.1, 4.7],
  60: [7.6, 3.4, 4.3, 1.9],
  63: [8.8, 4.3, 2.3, 4.8],
  66: [9.1, 3.8, 3.4, 6.2],
  69: [8.0, 4.8, 3.3, 4.5],
  72: [9.3, 2.9, 4.0, 4.9],
  75: [4.0, 2.6, 4.1, 6.8],
  78: [9.5, 3.4, 3.6, 5.7],
  81: [12.1, 5.6, 3.5, 5.2],
  84: [6.0, 4.9, 7.3, 3.9],
  87: [11.6, 7.1, 2.8, 5.2],
  90: [12.1, 5.6, 5.1, 5.3],
  93: [7.8, 4.5, 6.1, 6.8],
  96: [9.8, 7.0, 4.5, 7.2],
  99: [11.3, 8.2, 6.3, 8.4],
  102: [7.4, 4.1, 5.8, 7.5],
  105: [16.1, 6.6, 7.0, 9.8],
  108: [6.3, 4.6, 4.3, 7.9],
}

export const midiPianoVelocity = (pitch: number, velocity: number) => {
  const position = velocity * LAYER_SCALE
  const boundary = Math.round(position)
  if (boundary === 0 || boundary === 5) return velocity

  const rootPitch = Math.min(108, Math.max(21, Math.round(pitch / 3) * 3))
  const stepDb = layerStepsDb[rootPitch][boundary - 1]
  const ratio = 10 ** (stepDb / 20)
  const slope = Math.min(1, 2 * (ratio - 1) / (ratio + 1))
  const center = Math.floor(position) + 0.5
  return (center + (position - center) * slope) / LAYER_SCALE
}
