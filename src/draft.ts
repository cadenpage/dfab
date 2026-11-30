import { Shale } from '@freesewing/shale'
import { Albert } from '@freesewing/albert'
import { cisMaleAdult38 } from '@freesewing/models'
import { flattenOutline } from './geometry.ts'
import type { PathOp, Point } from './geometry.ts'
import { fullPatternSVG } from './drawing.ts'

export type Unit = 'cm' | 'in'
export type Measurements = Record<string, number>
export type DesignOptions = { inseam: number; ease: number; crossSeamEase?: number; crotchLower?: number; fitLegs?: number }
export type Draft = { pieces: PatternPiece[]; svg: string }
export type PatternPiece = {
  id: string
  label: string
  quantity?: number
  mirrored: boolean
  grainline?: [Point, Point]
  cutOnFold?: [Point, Point]
  outline: PathOp[]
  seam?: PathOp[]
  fold?: PathOp[]
  guides?: PathOp[][]
  notches: Point[]
}

const config = new Shale().getConfig()
const apronConfig = new Albert().getConfig()
export const measurementKeys = config.measurements
export const apronMeasurementKeys = apronConfig.measurements
export const allMeasurementKeys = [...new Set([...measurementKeys, ...apronMeasurementKeys])]
export const sampleMeasurements = Object.fromEntries(allMeasurementKeys.map((key) => [key, cisMaleAdult38[key]]))
export const designRanges = {
  inseam: config.options.inseam, ease: config.options.ease, crossSeamEase: config.options.crossSeamEase,
  crotchLower: config.options.crotchLower, fitLegs: config.options.fitLegs,
}
export const apronLengthRange = apronConfig.options.lengthBonus
const factor = { cm: 10, in: 25.4 }
export const displayMeasurement = (mm: number, unit: Unit) => Number((mm / factor[unit]).toFixed(6))
export const isValidMeasurement = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= 3000
export const toMillimeters = (value: string | number, unit: Unit) => Math.round(Number(value) * factor[unit] * 1000) / 1000

export function normalizeMeasurements(values: Record<string, string | number>, unit: Unit, keys = measurementKeys): Measurements {
  return Object.fromEntries(keys.map((key) => {
    const value = toMillimeters(values[key], unit)
    if (!isValidMeasurement(value)) throw new Error('Enter a positive value for each body measurement.')
    return [key, value]
  }))
}

const shortParts = [
  { key: 'shale.front', id: 'front', label: 'Front leg', seam: 'seamFront' },
  { key: 'shale.back', id: 'back', label: 'Back leg', seam: 'seamBack' },
  { key: 'shale.waistband-back', id: 'waistband', label: 'Waistband', seam: 'seam' },
]
const apronParts = [
  { key: 'albert.front', id: 'front', label: 'Apron front', seam: 'seam', guides: ['pocket'] },
  { key: 'albert.pocket', id: 'pocket', label: 'Pocket', seam: 'seam' },
  { key: 'albert.strap', id: 'strap', label: 'Strap', seam: 'seam' },
]

export function draftShorts(measurements: Measurements, options: DesignOptions): Draft {
  requireMeasurements(measurements, measurementKeys)
  if (measurements.seatBack >= measurements.seat) throw new Error('Seat back should be smaller than the full seat circumference.')
  if (measurements.crossSeamFront >= measurements.crossSeam) throw new Error('Front cross seam should be shorter than the full cross seam.')
  const fit = Object.fromEntries((Object.keys(designRanges) as (keyof DesignOptions)[]).map((key) => {
    const { min, max, pct } = designRanges[key]
    const value = options[key] ?? pct
    if (!(value >= min && value <= max)) throw new Error('Choose pattern adjustments within their displayed ranges.')
    return [key, value / 100]
  }))

  const pattern = new Shale({
    measurements, sa: 10, expand: true,
    options: { ...fit, elasticOnlyOnBack: false, splitParts: true, pocket: 'none' },
  }).draft()
  return collectDraft(pattern, 'Shale shorts', shortParts, 2)
}

export function draftApron(measurements: Measurements, length: number): Draft {
  requireMeasurements(measurements, apronMeasurementKeys)
  if (!(length >= apronLengthRange.min && length <= apronLengthRange.max)) throw new Error('Choose a length within the displayed range.')
  const pattern = new Albert({ measurements, sa: 10, expand: true, options: { lengthBonus: length / 100 } }).draft()
  return collectDraft(pattern, 'Albert apron', apronParts, 3)
}

function requireMeasurements(measurements: Measurements, keys: string[]) {
  if (!keys.every((key) => isValidMeasurement(measurements[key]))) throw new Error('Enter a positive value for each required body measurement.')
}

function collectDraft(pattern: Shale, title: string, parts: { key: string; id: string; label: string; seam: string; guides?: string[] }[], columns: number): Draft {
  const logs = pattern.getLogs()
  if (logs.pattern.error.length > 0 || logs.sets.some((set) => set.error.length > 0)) {
    throw new Error('This pattern could not draft these measurements. Check the body measurements and try again.')
  }
  const cutlist = pattern.setStores[0].get('cutlist')
  const upstreamSVG = pattern.render()
  const pieces = parts.map(({ key, id, label, seam: seamKey, guides }): PatternPiece => {
    const part = pattern.parts[0][key]
    const cut = part.paths.sa
    const seam = part.paths[seamKey]
    const cutting = cutlist[key]?.materials.fabric[0]
    const cutOnFold = cutlist[key]?.cutOnFold
    const grain = part.paths.__macro_grainline_grainline_line
    const grainEnds = grain?.ops.filter((op) => 'to' in op).map((op) => op.to)
    const grainline = cutOnFold ?? (grainEnds?.length === 2 ? [grainEnds[0], grainEnds[1]] as [Point, Point] : undefined)
    if (part.hidden || !cut || !seam || !cutting) throw new Error(`The ${label.toLowerCase()} did not draft completely.`)
    // A cut-on-fold piece may leave its fold edge open in the allowance path.
    if (!upstreamSVG.includes(`d="${cut.asPathstring()}"`)) throw new Error(`The ${label.toLowerCase()} cut outline was missing from the rendered pattern.`)
    const outline: PathOp[] = cut.ops.at(-1)?.type === 'close' ? cut.ops : [...cut.ops, { type: 'close' }]
    flattenOutline(outline)
    const notches = Object.values(part.snippets).filter((snippet) => snippet.def === 'notch').map(({ anchor }) => anchor)
    return {
      id, label, outline, seam: seam.ops, fold: (part.paths.fold ?? part.paths.legFold)?.ops,
      quantity: cutting.cut, mirrored: cutting.cut > 1 && !cutting.identical,
      cutOnFold, grainline, notches,
      guides: guides?.flatMap((name) => part.paths[name] ? [part.paths[name]!.ops] : []),
    }
  })
  return { pieces, svg: fullPatternSVG(pieces, true, title, columns) }
}
