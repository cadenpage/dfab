import jscad from '@jscad/modeling'
import stl from '@jscad/stl-serializer'
import { strToU8, zipSync } from 'fflate'
import { assemblySVG, cutInstructions } from './drawing.ts'
import { ENGRAVING_DEPTH, engravingShape, locateEngraving, segmentLabel } from './engraving.ts'
import type { Engraving } from './engraving.ts'
import { buildJointCoupon, FRAME_HEIGHT, frameTurnVariants, fromInt, JOINT_TEST_FITS, jointFitLabel, PRINT_LIMIT, splitFrameTurns } from './frame.ts'
import type { Frame, Segment } from './frame.ts'
import type { PatternPiece } from './draft.ts'
import { pointBounds } from './geometry.ts'
import { estimatePlateCount, packingFootprint, packPlates, P1S_PRINT_AREA, PLATE_SPACING, plate3MF } from './plates.ts'
import type { Printable } from './plates.ts'
import { engraveLoft } from './mesh.ts'

export type PieceFrame = { piece: PatternPiece; frame: Frame }
export type LayoutPreference = 'balanced' | 'plates'
type Footprint = ReturnType<typeof packingFootprint>
type PieceLayout = { item: PieceFrame; footprints: Footprint[]; area: number; links: number }
type Layout = { parts: PieceLayout[]; area: number; links: number }

function segmentFootprint({ region }: Segment) {
  const points = region.outer.map(fromInt)
  const { minX, maxY } = pointBounds(points)
  // Allow for the final STL coordinate rounding and use the same dimensions during export.
  return packingFootprint(points.map(({ x, y }) => ({ x: x - minX, y: maxY - y })), 0.01)
}

const plateArea = P1S_PRINT_AREA.width * P1S_PRINT_AREA.height
const countPlates = (layout: Layout) => estimatePlateCount(layout.parts.flatMap(({ footprints }) => footprints))

function combineLayouts(groups: PieceLayout[][], maxArea: number, maxLinks: number, retained: number): Layout[] {
  const minimumRemaining = [0]
  for (const group of groups.slice().reverse()) {
    minimumRemaining.push(minimumRemaining.at(-1)! + Math.min(...group.map(({ area }) => area)))
  }
  let layouts: Layout[] = [{ parts: [], area: 0, links: 0 }]
  for (const [index, group] of groups.entries()) {
    const byLinkCount = new Map<number, Layout[]>()
    for (const layout of layouts) {
      for (const part of group) {
        const links = layout.links + part.links
        const area = layout.area + part.area
        if (links > maxLinks || area + minimumRemaining[groups.length - index - 1] > maxArea) continue
        const candidates = byLinkCount.get(links) ?? []
        candidates.push({ parts: [...layout.parts, part], area, links })
        byLinkCount.set(links, candidates)
      }
    }
    layouts = [...byLinkCount.values()].flatMap((candidates) => candidates.sort((a, b) => a.area - b.area).slice(0, retained))
  }
  return layouts.sort((a, b) => a.links - b.links || a.area - b.area)
}

function firstFitWithin(candidates: Layout[], plates: number, maxLinks: number) {
  let attempts = 0
  for (const layout of candidates) {
    if (layout.links > maxLinks || attempts === 720) break
    if (layout.area > plates * plateArea) continue
    attempts++
    if (countPlates(layout) <= plates) return layout
  }
}

export function compactFrameLayout(items: PieceFrame[], clearance: number, preference: LayoutPreference = 'balanced'): PieceFrame[] {
  const footprints = new WeakMap<Segment, Footprint>()
  const prepare = (item: PieceFrame): PieceLayout => {
    const sizes = item.frame.segments.map((segment) => {
      const cached = footprints.get(segment) ?? segmentFootprint(segment)
      footprints.set(segment, cached)
      return cached
    })
    const area = sizes.reduce((sum, { tight: { width, height } }) => sum + (width + PLATE_SPACING) * (height + PLATE_SPACING), 0)
    return { item, footprints: sizes, area, links: sizes.length }
  }
  const layoutOf = (parts: PieceLayout[]): Layout => ({ parts, area: parts.reduce((sum, part) => sum + part.area, 0),
    links: parts.reduce((sum, part) => sum + part.links, 0) })

  const base = layoutOf(items.map(prepare))
  const basePlates = countPlates(base)
  if (basePlates < 2 || (basePlates === 2 && preference === 'balanced')) return items
  const full = layoutOf(items.map(({ piece, frame }) => prepare({ piece, frame: splitFrameTurns(frame, piece, clearance) })))
  const fullPlates = countPlates(full)
  const known = fullPlates < basePlates ? full : base
  const knownPlates = Math.min(basePlates, fullPlates)
  const relaxedLimit = preference === 'balanced' && knownPlates <= 3 ? 3 : knownPlates
  const groups = items.map(({ piece, frame }) => frameTurnVariants(frame, piece, clearance, PLATE_SPACING)
    .map((option) => prepare({ piece, frame: option })))
  const candidates = combineLayouts(groups, relaxedLimit * plateArea, full.links, preference === 'balanced' ? 32 : 96)

  // If three plates can save a fifth of the assembly, use that headroom.
  const smallestArea = Math.min(known.area, ...candidates.map(({ area }) => area))
  let compact = known
  for (let plates = Math.ceil(smallestArea / plateArea); plates <= knownPlates; plates++) {
    const candidate = firstFitWithin(candidates, plates, plates === knownPlates ? known.links : full.links)
    if (candidate) {
      compact = candidate
      break
    }
  }
  if (preference === 'balanced' && countPlates(compact) === 2) {
    const maxLinks = compact.links - Math.max(4, Math.ceil(compact.links / 5))
    const easier = firstFitWithin(candidates, 3, maxLinks)
    if (easier) return easier.parts.map(({ item }) => item)
  }
  return compact.parts.map(({ item }) => item)
}

export function exportSegment({ region }: Segment, mark?: Engraving): Uint8Array {
  const outer = region.outer.map(fromInt)
  const minX = Math.min(...outer.map((p) => p.x))
  const maxY = Math.max(...outer.map((p) => p.y))
  const loops = [region.outer, ...region.holes].map((loop) => loop.map((vertex): [number, number] => {
    const { x, y } = fromInt(vertex)
    // SVG coordinates point down; map them to a top view with Y pointing up.
    return [x - minX, maxY - y]
  }).reverse())
  const solid = mark
    ? engraveLoft(loops, engravingShape(mark, minX, maxY), FRAME_HEIGHT, ENGRAVING_DEPTH)
    : jscad.extrusions.extrudeLinear({ height: FRAME_HEIGHT }, jscad.primitives.polygon({ points: loops }))
  const bounds = jscad.measurements.measureBoundingBox(solid)
  if (bounds[1][0] - bounds[0][0] > PRINT_LIMIT + 0.00001 || bounds[1][1] - bounds[0][1] > PRINT_LIMIT + 0.00001) {
    throw new Error('An STL segment exceeds the P1S size limit.')
  }
  jscad.geometries.geom3.validate(solid)
  const buffers = stl.serialize({ binary: true }, solid)
  const bytes = new Uint8Array(buffers.reduce((sum, buffer) => sum + buffer.byteLength, 0))
  let offset = 0
  for (const buffer of buffers) {
    bytes.set(new Uint8Array(buffer), offset)
    offset += buffer.byteLength
  }
  return bytes
}

export async function exportFrames(items: PieceFrame[], title = 'Shale shorts', renderImage?: (svg: string) => Promise<Uint8Array>) {
  const files: Record<string, Uint8Array> = {}
  const errors = new Map<string, string>()
  const warnings: string[] = []
  const printables: Printable[] = []
  const engravings = new Map<string, Map<number, Engraving>>()
  const notes = [
    `${title.toUpperCase()} — TRACING FRAMES`,
    `Frame thickness is ${FRAME_HEIGHT} mm.`,
    'In Bambu Studio, select your P1S profile and choose File > Import > Import File. Import one 3MF from the plates folder per empty plate to load the positioned parts. Verify the layout before printing, especially if adding a brim.',
    'With a 0.4 mm nozzle, try the 0.28 mm Extra Draft preset. Print flat without supports and use the filament profile for your material.',
    'The loose STL files are also included for manual placement at 100% scale in millimeters.',
    'Place the segments with their IDs facing up. Lower each tab into its matching socket. The assembly maps mark mating joints, grain direction, and fold lines.',
    'Trace the outer edge with chalk. For a piece cut on the fold, align the marked edge with the fabric fold and leave that edge uncut.',
  ]
  for (const { piece, frame } of items) {
    const prefix = piece.id
    const marks = new Map<number, Engraving>()
    const skipped: string[] = []
    let meshes: Printable[]
    try {
      meshes = frame.segments.map((segment) => {
        const label = segmentLabel(prefix, segment.id)
        const mark = locateEngraving(segment, label, frame.joints.map((joint) => joint.at))
        if (mark) {
          try {
            const stl = exportSegment(segment, mark)
            marks.set(segment.id, mark)
            return { label, stl, footprint: segmentFootprint(segment) }
          } catch {
            // Keep a usable mesh if this rail cannot support a valid engraved version.
          }
        }
        skipped.push(label)
        return { label, stl: exportSegment(segment), footprint: segmentFootprint(segment) }
      })
      if (!meshes.length) throw new Error('Empty frame.')
    } catch {
      errors.set(prefix, `${piece.label}: the tracing frame could not be converted into a printable mesh.`)
      continue
    }
    for (const { label, stl } of meshes) files[`${label}.stl`] = stl
    printables.push(...meshes)
    engravings.set(prefix, marks)
    if (skipped.length) warnings.push(`Engraving unavailable for ${skipped.join(', ')}. Match those segments by filename and shape on the assembly map.`)
    const map = assemblySVG(piece, frame, marks, true)
    files[`${prefix}-assembly.svg`] = strToU8(map)
    if (renderImage) {
      try {
        files[`${prefix}-assembly.png`] = await renderImage(map)
      } catch {
        warnings.push(`The ${piece.label.toLowerCase()} map is included as an SVG.`)
      }
    }
    notes.push('', `${piece.label} — ${cutInstructions(piece)}`)
    if (frame.joints.length === 0) notes.push('Print as one frame.')
    for (const { tabId, socketId } of frame.joints) {
      notes.push(`${segmentLabel(prefix, tabId)} tab → ${segmentLabel(prefix, socketId)} socket`)
    }
  }
  const plates = packPlates(printables)
  notes.push('', `P1S layout · ${plates.length} ${plates.length === 1 ? 'plate' : 'plates'}`)
  for (const [index, placements] of plates.entries()) {
    const name = `plate-${String(index + 1).padStart(2, '0')}.3mf`
    files[`plates/${name}`] = plate3MF(placements)
    notes.push(`${name}   ${placements.map(({ mesh }) => mesh.label).join(', ')}`)
  }
  if (warnings.length) notes.push('', ...warnings)
  files['assembly.txt'] = strToU8(notes.join('\n') + '\n')
  return { zip: printables.length ? zipSync(files, { level: 3 }) : undefined, errors, warnings, engravings, plateCount: plates.length }
}

export function exportJointTests() {
  const files: Record<string, Uint8Array> = {}
  const printables: Printable[] = []
  for (const [index, clearance] of JOINT_TEST_FITS.entries()) {
    const frame = buildJointCoupon(clearance)
    for (const segment of frame.segments) {
      const label = `${index + 1}${segment.id === frame.joints[0].tabId ? 'A' : 'B'}`
      const mark = locateEngraving(segment, label, [frame.joints[0].at])
      const mesh = exportSegment(segment, mark)
      files[`${label}.stl`] = mesh
      printables.push({ label, stl: mesh, footprint: segmentFootprint(segment) })
    }
  }
  const plates = packPlates(printables)
  for (const [index, plate] of plates.entries()) files[`plates/joint-test-${index + 1}.3mf`] = plate3MF(plate)
  files['joint-test.txt'] = strToU8([
    'CURVED DOVETAIL JOINT TEST',
    `Each test is ${FRAME_HEIGHT} mm thick.`,
    'Each pair has a nominal 100 mm assembled span. Import at 100% in Bambu Studio and print flat.',
    'Import the arranged 3MF or place the loose STLs flat. Match each A tab to the B socket with the same number.',
    ...JOINT_TEST_FITS.map((fit, index) => `Pair ${index + 1}: ${jointFitLabel(fit)} per side.`),
    'Press the tab into the socket from above. Pick the pair that seats flat by hand and holds alignment while tracing.',
    'Use the same filament and print settings for the frames, then select your fit in DFAB.',
    'With a 0.4 mm nozzle, try the 0.28 mm Extra Draft preset in Bambu Studio.',
  ].join('\n') + '\n')
  return zipSync(files, { level: 3 })
}
