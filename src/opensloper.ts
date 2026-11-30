import svgpath from 'svgpath'
import { isValidMeasurement, toMillimeters } from './draft.ts'
import type { PatternPiece } from './draft.ts'
import { distanceToSegment, flattenOutline, pointBounds } from './geometry.ts'
import type { PathOp, Point } from './geometry.ts'
import { localShorts, matchesLocalShorts } from './local-design.ts'
import { isMeasurementKey } from './profiles.ts'
import type { Profile } from './profiles.ts'

export const OPEN_SLOPER_DESIGN = 'https://www.opensloper.com/design/'
export const OPEN_SLOPER_EXAMPLES = 'https://docs.opensloper.com/getting-started/examples/'
export type OpenSloperDesign = { source: string; filename: string; measurementKeys: string[] }
export type ImportedPattern = {
  id: string; title: string; piecesByProfile: Record<string, PatternPiece[]>
  design?: OpenSloperDesign; designVersion?: string; linkedLocalDesign?: true
}
type SloperPiece = { type: 'piece'; id: number; cut?: { count?: number; mirrored?: boolean }; foldEdge?: number }
type SloperVariable = { id?: number; name: string; formula: string | number; description?: string }
type SloperObject = { type: string; id?: number; x?: string; length2?: string }
type SloperSource = {
  format: 'pattern'; version: number; units?: 'mm' | 'cm' | 'in'; objects: (SloperObject | SloperPiece)[]
  variables?: SloperVariable[]; measurementFile?: string; view?: unknown; identity?: string; nextId?: number
}

const legOpeningId = 'leg_opening_adjustment'
const frontRoomId = 'front_crotch_extension'
const shortsPieceIds: Record<string, string> = { 29: 'front', 42: 'back', 54: 'waistband' }
const shortsAdjustments = [
  { id: 'inseam', label: 'Inseam length', min: -50.8, max: 127, showTotal: true,
    hint: 'Finished length from crotch to hem.' },
  { id: 'seat_ease', label: 'Seat ease', min: -50.8, max: 76.2, showTotal: true,
    hint: 'Extra circumference at the seat.' },
  { id: 'rise_ease', label: 'Crotch rise', min: -38.1, max: 38.1, showTotal: false,
    hint: 'Positive values lower the crotch on both panels.' },
  { id: frontRoomId, label: 'Front crotch room', min: -12.7, max: 12.7, showTotal: true, showSign: true,
    hint: 'Extra depth through the front crotch seam.' },
  { id: legOpeningId, label: 'Leg opening', min: -50.8, max: 50.8, showTotal: true, showSign: true,
    hint: 'Change the circumference of each finished leg opening.' },
]

const measurementNames: Record<string, [string, string]> = {
  waist: ['waist_circumference', 'Waist circumference'],
  hips: ['high_hip_circumference', 'Circumference at the top of the hip bones'],
  seat: ['hip_circumference', 'Circumference at the fullest part of the seat'],
  seatBack: ['hip_back_arc', 'Seat across the back, side to side'],
  upperLeg: ['thigh_circumference', 'Upper leg circumference'],
  knee: ['knee_circumference', 'Knee circumference'],
  waistToHips: ['waist_to_high_hip', 'Waist to the top of the hip bone'],
  waistToSeat: ['waist_to_hip_side', 'Waist to the fullest part of the seat, at the side'],
  waistToUpperLeg: ['waist_to_upper_leg', 'Waist to upper leg'],
  waistToKnee: ['waist_to_knee', 'Waist to knee'],
  crotchDepth: ['rise', 'Crotch depth measured sitting'],
  crossSeam: ['crotch_length', 'Front waist through the crotch to back waist'],
  crossSeamFront: ['crotch_length_front', 'Front waist to crotch point'],
  chest: ['bust_circumference', 'Chest circumference'],
  hpsToWaistBack: ['neck_side_to_waist_back', 'Shoulder point at the side of the neck to the back waist'],
}

const defaultMeasurementKeys = Object.values(measurementNames).map(([key]) => key)
const profileKeys = new Map(Object.entries(measurementNames).map(([profileKey, [key]]) => [key, profileKey]))
profileKeys.set('waist', 'waist')
profileKeys.set('hip', 'seat')
for (const key of Object.keys(measurementNames)) profileKeys.set(key.toLowerCase(), key)
const estimateLabel = 'Estimated. '

export function profileKeyForMeasurement(key: string): string | undefined {
  const normalized = key.toLowerCase()
  return profileKeys.get(normalized) ?? (isMeasurementKey(normalized) ? normalized : undefined)
}

export function measurementFile(profile: Profile, keys?: string[]): string {
  const storedKeys = Object.keys(profile.measurements).filter((key) => !Object.hasOwn(measurementNames, key))
  const measurements = (keys ?? [...defaultMeasurementKeys, ...storedKeys]).flatMap((key) => {
    const profileKey = profileKeyForMeasurement(key)
    const value = profileKey && Object.hasOwn(profile.measurements, profileKey) ? profile.measurements[profileKey] : undefined
    if (!profileKey || !isValidMeasurement(value)) return []
    const description = (Object.hasOwn(measurementNames, profileKey) ? measurementNames[profileKey][1] : key.replaceAll('_', ' '))
    return [{ key, value, description: profile.estimates?.includes(profileKey) ? estimateLabel + description : description }]
  })
  return JSON.stringify({ format: 'measurements', version: 1, units: 'mm', name: profile.name, measurements }, null, 2) + '\n'
}

export function readMeasurementFile(source: string, id: string, filename: string): Profile {
  let contents
  try { contents = JSON.parse(source) } catch { throw new Error('Choose a valid OpenSloper .slm profile.') }
  const { format, version, units, name, measurements } = contents ?? {}
  if (format !== 'measurements' || version !== 1 || !['mm', 'cm', 'in'].includes(units) || !Array.isArray(measurements)) {
    throw new Error('Choose a valid OpenSloper .slm profile.')
  }
  const values = new Map<string, number>()
  const estimates = new Set<string>()
  for (const measurement of measurements) {
    const key = typeof measurement?.key === 'string' ? profileKeyForMeasurement(measurement.key) : undefined
    if (!key || typeof measurement.value !== 'number') continue
    const mm = units === 'mm' ? measurement.value : toMillimeters(measurement.value, units)
    if (!isValidMeasurement(mm)) continue
    values.set(key, mm)
    if (typeof measurement.description === 'string' && measurement.description.startsWith(estimateLabel)) estimates.add(key)
    else estimates.delete(key)
  }
  const title = typeof name === 'string' && name.trim() ? name.trim() : filename.replace(/\.slm$/i, '')
  return { id, name: title.slice(0, 60), measurements: Object.fromEntries(values), ...(estimates.size ? { estimates: [...estimates] } : {}) }
}

export function readSloperSource(source: string): SloperSource {
  let design: SloperSource
  try { design = JSON.parse(source) } catch { throw new Error('Choose a valid OpenSloper .sloper design.') }
  if (!design || design.format !== 'pattern' || !Number.isInteger(design.version) || !Array.isArray(design.objects)) {
    throw new Error('Choose an OpenSloper .sloper design file.')
  }
  return design
}

export function createEditableDesign(pieces: readonly PatternPiece[] = []): string {
  const objects: SloperSource['objects'] = []
  const pieceNames = new Set<string>()
  let nextId = 1
  for (const piece of pieces) {
    const boundary = flattenOutline(piece.outline)
    const points = boundary.map(({ x, y }) => ({
      name: `DFAB_P${nextId}`, id: nextId++, type: 'freePoint', x: x.toFixed(3), y: y.toFixed(3),
    }))
    const edges = points.map(({ id }, index) => ({
      name: `DFAB_E${nextId}`, id: nextId++, type: 'line', start: id, end: points[(index + 1) % points.length].id, role: 'outline',
    }))
    const notches = piece.notches.map((notch) => {
      let nearest = 0
      let distance = Infinity
      for (const [index, point] of boundary.entries()) {
        const candidate = distanceToSegment(notch, point, boundary[(index + 1) % boundary.length])
        if (candidate < distance) { distance = candidate; nearest = index }
      }
      const start = boundary[nearest]
      const end = boundary[(nearest + 1) % boundary.length]
      const dx = end.x - start.x
      const dy = end.y - start.y
      const length = Math.hypot(dx, dy)
      const position = ((notch.x - start.x) * dx + (notch.y - start.y) * dy) / length
      return { edge: edges[nearest].id, position: String(Math.max(0, Math.min(length, position))) }
    })
    const fold = piece.cutOnFold
    const foldIndex = fold ? boundary.findIndex((point, index) => {
      const end = boundary[(index + 1) % boundary.length]
      const near = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y) < 0.4
      return (near(fold[0], point) && near(fold[1], end)) || (near(fold[1], point) && near(fold[0], end))
    }) : -1
    const grain = piece.grainline
    const grainline = grain && { angle: String(Math.atan2(grain[1].y - grain[0].y, grain[1].x - grain[0].x) * 180 / Math.PI) }
    const label = piece.label.replace(/[^a-z0-9_]+/gi, '_').slice(0, 60)
    const base = /^[a-z]/i.test(label) && !/^dfab_[pe]\d+$/i.test(label) ? label : `Piece_${nextId}`
    let name = base
    for (let suffix = 2; pieceNames.has(name.toLowerCase()); suffix++) name = `${base}_${suffix}`
    pieceNames.add(name.toLowerCase())
    const outline = {
      id: nextId++, type: 'piece', name, path: edges.map(({ id }) => ({ edge: id, reversed: false })),
      allowance: '0', cut: { count: piece.quantity ?? 1, mirrored: piece.mirrored }, notches,
      ...(grainline && { grainline }), ...(foldIndex >= 0 && { foldEdge: edges[foldIndex].id }),
    }
    objects.push(...points, ...edges, outline)
  }
  return JSON.stringify({ format: 'pattern', version: 1, units: 'mm', identity: crypto.randomUUID(),
    nextId, measurementFile: '', variables: [], objects })
}

function shortsVariables(design: SloperSource) {
  const variables = new Map<string, SloperVariable>()
  if (Array.isArray(design.variables)) {
    for (const variable of design.variables) {
      if (typeof variable?.name === 'string' && (typeof variable.formula === 'string' || typeof variable.formula === 'number')) {
        variables.set(variable.name.toLowerCase(), variable)
      }
    }
  }
  if (!variables.has(legOpeningId)) return []
  return shortsAdjustments.flatMap((adjustment) => {
    const variable = variables.get(adjustment.id)
    return variable ? [{ adjustment, variable }] : []
  })
}

function authoredLength(formula: SloperVariable['formula'], units: SloperSource['units']): number | undefined {
  const literal = /^([+-]?(?:\d+(?:\.\d*)?|\.\d+))\s*(mm|cm|in)?$/i.exec(String(formula).trim())
  if (!literal) return
  const unit = literal[2]?.toLowerCase() ?? units ?? 'mm'
  const value = Number(literal[1]) * ({ mm: 1, cm: 10, in: 25.4 }[unit] ?? NaN)
  return Number.isFinite(value) ? value : undefined
}

function upgradeShortsFit(design: SloperSource) {
  const { variables, objects } = design
  if (design.identity !== localShorts.identity || design.units !== 'mm' || !Array.isArray(variables) ||
    variables.some((v) => v?.name === frontRoomId)) return false

  const inset = variables.find((v) => v?.id === 15 && v.name === 'hem_inset')
  const fork = objects.find((o): o is SloperObject => o?.id === 20 && o.type === 'freePoint')
  const hem = objects.find((o): o is SloperObject => o?.id === 21 && o.type === 'freePoint')
  const curve = objects.find((o): o is SloperObject => o?.id === 25 && o.type === 'curve')
  const compact = (formula?: string | number) => String(formula ?? '').replace(/\s+/g, '')
  // Apply the new formulas only while these parts still use the starter geometry.
  if (!inset || !fork || !hem || !curve || compact(inset.formula) !== 'max(-0.6*{1},min(0.6*{1},15-{2}/2))' ||
    compact(fork.x) !== '0+{12}+{13}*0.37' || compact(hem.x) !== '0+{12}+{13}*0.37-{15}' ||
    compact(curve.length2) !== '({13}*0.37)*0.65') return false

  const id = [...objects, ...variables].reduce((next, item) => Math.max(next, (item?.id ?? 0) + 1), design.nextId ?? 1)
  const room = `{${id}}`
  variables.push({ id, name: frontRoomId, formula: '12.7',
    description: 'Extra horizontal depth at the front crotch. Both inseams retain their finished length.' })
  design.nextId = id + 1
  const seat = variables.find((v) => v?.name === 'seat_ease')
  const opening = variables.find((v) => v?.name === legOpeningId)
  if (seat && authoredLength(seat.formula, design.units) === 70) seat.formula = '107.95'
  if (opening && authoredLength(opening.formula, design.units) === 0) opening.formula = '50.8'
  fork.x = `${fork.x} + ${room}`
  hem.x = `0 + {12} + {13} * 0.37 + ${room} - {15}`
  curve.length2 = `({13} * 0.37 + ${room}) * 0.65`
  inset.formula = `max(-0.6 * {1}, min(0.6 * {1}, 15 - {2} / 2 + ${room} / 2))`
  return true
}

export function sloperFitControls(design?: OpenSloperDesign) {
  if (!design) return []
  try {
    const source = readSloperSource(design.source)
    upgradeShortsFit(source)
    return shortsVariables(source).map(({ adjustment: { showTotal, ...adjustment }, variable }) => ({
      ...adjustment, unit: 'length' as const, initial: 0, step: 6.35,
      authoredMm: showTotal ? authoredLength(variable.formula, source.units) : undefined,
    }))
  } catch {
    return []
  }
}

export function draftingSource(source: string, offsets: Readonly<Record<string, number>> = {}) {
  const { view, ...design } = readSloperSource(source)
  upgradeShortsFit(design)
  for (const { adjustment, variable } of shortsVariables(design)) {
    const offset = offsets[adjustment.id] ?? 0
    if (offset === 0) continue
    if (!(offset >= adjustment.min && offset <= adjustment.max)) throw new Error(`${adjustment.label} adjustment is outside the displayed range.`)
    variable.formula = `(${variable.formula}) + (${offset}mm)`
  }
  return JSON.stringify({ ...design, measurementFile: '' })
}

export async function refreshLocalShorts(design?: OpenSloperDesign, signal?: AbortSignal): Promise<OpenSloperDesign> {
  const response = await fetch(localShorts.endpoint, { cache: 'no-store', signal, redirect: 'error' })
  if (!response.ok || response.headers.get(localShorts.header) !== localShorts.filename) {
    throw new Error('DFAB could not read the linked Shorts file. Make sure the file is available on this Mac.')
  }
  const source = await response.text()
  if (!matchesLocalShorts(source)) throw new Error('The linked file does not contain the Shorts design.')
  return source === design?.source && design.filename === localShorts.filename ? design : inspectSloperDesign(source, localShorts.filename, signal)
}

export async function inspectSloperDesign(source: string, filename: string, signal?: AbortSignal): Promise<OpenSloperDesign> {
  const design = readSloperSource(source)
  if (upgradeShortsFit(design)) source = JSON.stringify(design)
  const clean = draftingSource(source)
  const { withOpenSloper } = await import('./opensloper-engine.ts')
  const measurementKeys = await withOpenSloper(clean, async (call) => {
    const { missing } = await call('missing_measurements') as { missing?: { key: string }[] }
    if (!Array.isArray(missing) || missing.some((item) => typeof item?.key !== 'string')) {
      throw new Error('OpenSloper could not identify the design’s measurements.')
    }
    return [...new Set(missing.map(({ key }) => key))]
  }, signal)
  return { source, filename, measurementKeys }
}

export async function draftSloperDesign(design: OpenSloperDesign, profile: Profile, signal: AbortSignal, offsets: Readonly<Record<string, number>>): Promise<PatternPiece[]> {
  const { withOpenSloper } = await import('./opensloper-engine.ts')
  return withOpenSloper(draftingSource(design.source, offsets), async (call) => {
    if (design.measurementKeys.length) {
      await call('use_measurements', { text: measurementFile(profile, design.measurementKeys) })
      const { missing } = await call('missing_measurements') as { missing?: { key: string }[] }
      if (missing?.length) throw new Error(`Measurements still needed: ${missing.map(({ key }) => key.replaceAll('_', ' ')).join(', ')}.`)
    }
    const { blocked, problems } = await call('evaluate')
    if (typeof blocked === 'number' && blocked > 0) {
      const issue = Array.isArray(problems) && problems.find((entry) => typeof entry?.message === 'string')
      throw new Error(issue?.message ?? 'Some pattern objects could not be drafted. Check the Problems tab in OpenSloper.')
    }
    const { svg } = await call('render')
    if (typeof svg !== 'string') throw new Error('OpenSloper could not draw this design.')
    return importOpenSloperSVG(svg, readSloperSource(design.source))
  }, signal)
}

function absoluteMillimeters(text: string | null) {
  const match = /^([\d.]+)\s*(mm|cm|in|pt)$/i.exec(text?.trim() ?? '')
  if (!match) return NaN
  return Number(match[1]) * ({ mm: 1, cm: 10, in: 25.4, pt: 25.4 / 72 }[match[2].toLowerCase()] ?? NaN)
}

export function readSVGPath(data: string, transforms: string[], scaleX: number, scaleY: number): PathOp[] {
  const path = svgpath(data).abs().unshort().unarc()
  if ((path as typeof path & { err?: string }).err) throw new Error('A cutting path contains invalid SVG geometry.')
  for (const transform of transforms) path.transform(transform)
  path.scale(scaleX, scaleY)
  const operations: PathOp[] = []
  path.iterate((segment, _index, x, y) => {
    switch (segment[0]) {
      case 'M': operations.push({ type: 'move', to: { x: segment[1], y: segment[2] } }); break
      case 'L': operations.push({ type: 'line', to: { x: segment[1], y: segment[2] } }); break
      case 'H': operations.push({ type: 'line', to: { x: segment[1], y } }); break
      case 'V': operations.push({ type: 'line', to: { x, y: segment[1] } }); break
      case 'C': operations.push({ type: 'curve', cp1: { x: segment[1], y: segment[2] }, cp2: { x: segment[3], y: segment[4] }, to: { x: segment[5], y: segment[6] } }); break
      case 'Q': {
        const [, cx, cy, endX, endY] = segment
        operations.push({ type: 'curve', cp1: { x: x + (cx - x) * 2 / 3, y: y + (cy - y) * 2 / 3 },
          cp2: { x: endX + (cx - endX) * 2 / 3, y: endY + (cy - endY) * 2 / 3 }, to: { x: endX, y: endY } })
        break
      }
      case 'Z': operations.push({ type: 'close' }); break
      default: throw new Error('A cutting path uses an unsupported SVG command.')
    }
  })
  if (operations.length > 16_000 || operations.some((op) => 'to' in op && ![op.to, ...('cp1' in op ? [op.cp1, op.cp2] : [])].every(validPoint))) {
    throw new Error('A path exceeds the import limits for coordinates or detail.')
  }
  return operations
}

const validPoint = (point: Point) => Number.isFinite(point?.x) && Number.isFinite(point?.y) && Math.abs(point.x) <= 50_000 && Math.abs(point.y) <= 50_000
const closes = (element: Element) => /z\s*$/i.test(element.getAttribute('d') ?? '')

/** Extract geometry only. SVG styles, scripts, links, and embedded images are never rendered. */
export function importOpenSloperSVG(svg: string, design?: SloperSource): PatternPiece[] {
  if (svg.length > 2_000_000 || /<!DOCTYPE/i.test(svg)) throw new Error('Choose an SVG under 2 MB exported from OpenSloper.')
  const document = new DOMParser().parseFromString(svg, 'image/svg+xml')
  const root = document.documentElement
  if (root.localName !== 'svg' || root.namespaceURI !== 'http://www.w3.org/2000/svg') throw new Error('The file is not a valid SVG.')
  const width = absoluteMillimeters(root.getAttribute('width'))
  const height = absoluteMillimeters(root.getAttribute('height'))
  const viewBox = root.getAttribute('viewBox')?.trim().split(/[\s,]+/).map(Number) ?? []
  if (viewBox.length !== 4 || viewBox.some((value) => !Number.isFinite(value)) ||
      ![width, height, viewBox[2], viewBox[3]].every((value) => value > 0)) {
    throw new Error('Export a full-size SVG with physical dimensions and a viewBox.')
  }
  const scaleX = width / viewBox[2]
  const scaleY = height / viewBox[3]
  if (Math.abs(scaleX / scaleY - 1) > 0.001 && root.getAttribute('preserveAspectRatio') !== 'none') {
    throw new Error('The SVG page and viewBox have different proportions. Export again at actual size.')
  }
  const read = (element: Element) => {
    const transforms: string[] = []
    for (let node: Element | null = element; node; node = node.parentElement) {
      const transform = node.getAttribute('transform')
      if (transform) transforms.push(transform)
    }
    return readSVGPath(element.getAttribute('d') ?? '', transforms, scaleX, scaleY)
  }
  const layoutCuts = [...root.querySelectorAll('g[data-name] > g.cut > path, g[data-name] > g[data-layer][class="cut"] > path')].filter(closes)
  // OpenSloper Design writes named closed paths for pieces and open paths for drafting edges.
  const designCuts = [...root.children].filter((element) => element.localName === 'path' && element.hasAttribute('data-name') && element.hasAttribute('data-id') && closes(element))
  const cuts = layoutCuts.length ? layoutCuts : designCuts
  if (!cuts.length) throw new Error('No closed cutting outlines found. Make OpenSloper pieces before exporting the SVG.')
  if (cuts.length > 50) throw new Error('Import up to 50 pieces at a time. Remove duplicate copies from the layout before exporting.')
  const sourcePieces = new Map(design?.objects.filter((item): item is SloperPiece => item?.type === 'piece')
    .map((item) => [String(item.id), item]))
  return cuts.map((element, index) => {
    const group = layoutCuts.length ? element.parentElement!.parentElement : null
    const label = (group ?? element).getAttribute('data-name')?.trim().slice(0, 100) || `Piece ${index + 1}`
    const outline = read(element)
    const boundary = flattenOutline(outline)
    const bounds = pointBounds(boundary)
    if (bounds.maxX - bounds.minX > 5000 || bounds.maxY - bounds.minY > 5000) throw new Error(`“${label}” is over 5 meters long. Check the export scale.`)
    const seam = group?.querySelector('g.seam > path')
    const markPaths = group ? [...group.querySelectorAll('g.marks > path')] : [...root.children].filter((node) => node.localName === 'path' && node.hasAttribute('data-marks') && node.getAttribute('data-id') === element.getAttribute('data-id'))
    const guides = markPaths.map(read)
    const notches = guides.flatMap((ops) => ops.flatMap((op) => op.type === 'move' && boundary.some((point, i) =>
      distanceToSegment(op.to, point, boundary[(i + 1) % boundary.length]) < 0.4,
    ) ? [op.to] : []))
    const details = sourcePieces.get(element.getAttribute('data-id') ?? '')
    const foldId = details?.foldEdge
    const fold = Number.isInteger(foldId) ? [...root.children].find((node) =>
      node.localName === 'path' && node.getAttribute('data-id') === String(foldId) && node.hasAttribute('data-name')) : undefined
    const foldOps = fold ? read(fold) : []
    const [a, b] = foldOps
    const cutOnFold: PatternPiece['cutOnFold'] = foldOps.length === 2 && a.type === 'move' && b.type === 'line' ? [a.to, b.to] : undefined
    const count = details?.cut?.count
    const linkedPieceId = design?.identity === localShorts.identity ? shortsPieceIds[element.getAttribute('data-id') ?? ''] : undefined
    return { id: linkedPieceId ?? `piece-${index + 1}`, label, outline, seam: seam ? read(seam) : undefined, guides, notches, cutOnFold,
      quantity: typeof count === 'number' && Number.isInteger(count) && count > 0 ? count : undefined,
      mirrored: details?.cut?.mirrored === true }
  })
}

export function readImportedPatterns(json: string | null): ImportedPattern[] {
  try {
    const value: unknown = JSON.parse(json ?? '[]')
    if (!Array.isArray(value)) return []
    return value.filter((item): item is ImportedPattern => item && /^custom-[a-f\d-]{36}$/.test(item.id) &&
      typeof item.title === 'string' && item.title.length > 0 && item.title.length <= 100 && item.piecesByProfile &&
      (!item.design || (typeof item.design.source === 'string' && typeof item.design.filename === 'string' &&
        Array.isArray(item.design.measurementKeys) && item.design.measurementKeys.every((key: unknown) => typeof key === 'string'))) &&
      Object.values(item.piecesByProfile).every((pieces) => Array.isArray(pieces) && pieces.length > 0 && pieces.every((piece) => {
        try {
          const boundary = flattenOutline(piece.outline)
          return /^piece-\d+$/.test(piece.id) && typeof piece.label === 'string' && Array.isArray(piece.notches) && boundary.every(validPoint)
        } catch { return false }
      })))
  } catch { return [] }
}
