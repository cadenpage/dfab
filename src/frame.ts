import ClipperLib from 'clipper-lib'
import type { ExPolygon, IntPoint, Path, Paths } from 'clipper-lib'
import { distanceToSegment, flattenOutline } from './geometry.ts'
import type { PathOp, Point } from './geometry.ts'

export const PRINT_LIMIT = 220
export const FRAME_HEIGHT = 1.5
export const JOINT_FITS = [-0.1, -0.05, 0, 0.05, 0.1, 0.15, 0.2, 0.3] as const
export const JOINT_TEST_FITS = [-0.1, -0.05, 0, 0.05] as const
export const DEFAULT_JOINT_FIT = -0.05
export function jointFitLabel(fit: number) {
  if (fit === 0) return 'Line to line · 0 mm'
  return fit < 0 ? `Press fit · −${Math.abs(fit).toFixed(2)} mm` : `Clearance · +${fit.toFixed(2)} mm`
}
const FRAME_WIDTH = 12
const PRESS_FIT_RELIEF = 0.05
const CELL = 200
const SCALE = 1_000
const { ClipType, PolyType, PolyFillType, JoinType, EndType, Clipper, ClipperOffset, PolyTree, JS } = ClipperLib

export type FrameInput = { outline: PathOp[]; notches: Point[] }
export type Segment = { id: number; region: ExPolygon }
export type Joint = { tabId: number; socketId: number; at: Point; tongue: Path }
export type Frame = { segments: Segment[]; joints: Joint[] }
type IndexedRegion = Segment & { regions: Paths }
type Span = { segment: IndexedRegion; from: number; to: number }
type Axis = 'X' | 'Y'
type CornerSeam = { axis: Axis; edge: IntPoint; inside: IntPoint; cornerOnPositiveSide: boolean }

const int = (mm: number) => Math.round(mm * SCALE)
const toInt = (p: Point): IntPoint => ({ X: int(p.x), Y: int(p.y) })
export const fromInt = (p: IntPoint): Point => ({ x: p.X / SCALE, y: p.Y / SCALE })
const paths = (p: ExPolygon): Paths => [p.outer, ...p.holes]

function perimeter(loops: Paths) {
  return loops.reduce((sum, loop) => sum + loop.reduce((length, p, i) => {
    const previous = loop.at(i - 1)!
    return length + Math.hypot(p.X - previous.X, p.Y - previous.Y)
  }, 0), 0)
}

function rectangle(left: number, top: number, right: number, bottom: number): Path {
  return [{ X: left, Y: top }, { X: right, Y: top }, { X: right, Y: bottom }, { X: left, Y: bottom }]
}

function boolean(operation: number, subject: Paths, clip: Paths): ExPolygon[] {
  const engine = new Clipper()
  engine.StrictlySimple = true
  engine.AddPaths(subject, PolyType.ptSubject, true)
  engine.AddPaths(clip, PolyType.ptClip, true)
  const out = new PolyTree()
  engine.Execute(operation, out, PolyFillType.pftNonZero, PolyFillType.pftNonZero)
  return JS.PolyTreeToExPolygons(out)
}

function buffered(pathsToOffset: Paths, mm: number): Paths {
  const engine = new ClipperOffset(2, int(0.06))
  engine.AddPaths(pathsToOffset, JoinType.jtRound, EndType.etClosedPolygon)
  const result: Paths = []
  engine.Execute(result, int(mm))
  return result
}

function fits(region: ExPolygon): boolean {
  const { left, right, top, bottom } = JS.BoundsOfPath(region.outer)
  return right - left <= int(PRINT_LIMIT) && bottom - top <= int(PRINT_LIMIT)
}

export function segmentDimensions({ region }: Segment) {
  const { left, right, top, bottom } = JS.BoundsOfPath(region.outer)
  return { width: (right - left) / SCALE, height: (bottom - top) / SCALE }
}

function area(regions: ExPolygon[]): number {
  return regions.reduce((total, region) => total + paths(region).reduce((sum, loop) => sum + Clipper.Area(loop), 0), 0) / SCALE ** 2
}

export function containsFootprint(region: ExPolygon, corners: Point[]): boolean {
  return area(boolean(ClipType.ctDifference, [corners.map(toInt)], paths(region))) < 0.001
}

function splitLines(low: number, high: number, phase: number, cell: number): number[] {
  const lines = [low - 1]
  if (high - low > int(PRINT_LIMIT)) {
    for (let line = low + int(phase || cell); line < high; line += int(cell)) lines.push(line)
  }
  return [...lines, high + 1]
}

function spansAt(regions: IndexedRegion[], axis: Axis, coordinate: number): Span[] {
  const along = axis === 'X' ? 'Y' : 'X'
  return regions.flatMap((segment) => paths(segment.region).flatMap((loop) => loop.flatMap((a, i) => {
    const b = loop[(i + 1) % loop.length]
    if (a[axis] !== coordinate || b[axis] !== coordinate) return []
    return [{ segment, from: Math.min(a[along], b[along]), to: Math.max(a[along], b[along]) }]
  })))
}

function railSlope(band: Paths, axis: Axis, coordinate: number, mid: number): number {
  const across = coordinate + int(5)
  const along = axis === 'X' ? 'Y' : 'X'
  const crossings = band.flatMap((loop) => loop.flatMap((a, i) => {
    const b = loop[(i + 1) % loop.length]
    if ((a[axis] > across) === (b[axis] > across)) return []
    return [a[along] + (b[along] - a[along]) * (across - a[axis]) / (b[axis] - a[axis])]
  })).sort((a, b) => a - b)
  let nearest = Infinity
  for (let i = 0; i + 1 < crossings.length; i += 2) {
    const delta = (crossings[i] + crossings[i + 1]) / 2 - mid
    if (Math.abs(delta) < Math.abs(nearest)) nearest = delta
  }
  return Math.abs(nearest) <= int(15) ? nearest / int(5) : 0
}

function jointProfile(axis: Axis, coordinate: number, mid: number, slope: number, profile: [number, number][]): Path {
  const point = (u: number, v: number): IntPoint => axis === 'X'
    ? { X: coordinate + int(u), Y: mid + int(v + u * slope) }
    : { X: mid + int(v + u * slope), Y: coordinate + int(u) }
  const outline = profile.map(([u, v]) => point(u, v))
  if (!Clipper.Orientation(outline)) outline.reverse()
  return outline
}

const tabProfile: [number, number][] = [[-1.5, -2], [0, -2], [5, -3.4], [5, 3.4], [0, 2], [-1.5, 2]]

function pressFitSocket(axis: Axis, coordinate: number, mid: number, slope: number, fit: number): Path {
  // Pinch the middle of each flank and leave room at the mouth and nose for alignment.
  const side = (sign: number): [number, number][] => {
    const normal = Math.hypot(1, slope + sign * 0.28)
    return [-1.5, 0, 1, 1.7, 3.3, 4, 5.08].map((u) => {
      const width = 2 + Math.max(0, Math.min(5, u)) * 0.28
      const offset = u === 1.7 || u === 3.3 ? fit : PRESS_FIT_RELIEF
      return [u, sign * (width + offset * normal)]
    })
  }
  return jointProfile(axis, coordinate, mid, slope, [...side(-1), ...side(1).reverse()])
}

function joinSpans(a: Span, b: Span, axis: Axis, coordinate: number, band: Paths, protectedPoints: Point[], clearance: number): Joint | undefined {
  const from = Math.max(a.from, b.from)
  const to = Math.min(a.to, b.to)
  if (to - from < int(10)) return
  const midpoint = Math.round((from + to) / 2)
  const at = fromInt(axis === 'X' ? { X: coordinate, Y: midpoint } : { X: midpoint, Y: coordinate })
  if (protectedPoints.some((p) => Math.hypot(p.x - at.x, p.y - at.y) < 11)) return

  // Keep the pocket and tab inside the original rail, including at oblique seams.
  const adjoining = [...a.segment.regions, ...b.segment.regions]
  const slope = railSlope(band, axis, coordinate, midpoint)
  const options = slope === 0 ? [0] : [0, slope, slope * 0.75]
  const fit = Math.max(clearance, PRESS_FIT_RELIEF)
  const joint = options.map((direction) => ({ direction, tab: jointProfile(axis, coordinate, midpoint, direction, tabProfile) }))
    .find(({ tab }) => area(boolean(ClipType.ctDifference, buffered([tab], fit + 1.25), adjoining)) <= 0.015)
  if (!joint) return
  const { direction, tab } = joint
  const socket = clearance < 0 ? [pressFitSocket(axis, coordinate, midpoint, direction, clearance)] : buffered([tab], clearance)
  const receiver = boolean(ClipType.ctIntersection, [tab], paths(b.segment.region))
  if (receiver.length !== 1 || area(receiver) < 20) return

  const male = boolean(ClipType.ctUnion, a.segment.regions, [tab])
  const female = boolean(ClipType.ctDifference, b.segment.regions, socket)
  if (male.length !== 1 || female.length !== 1 || !fits(male[0]) || !fits(female[0])) return
  const overlap = boolean(ClipType.ctIntersection, paths(male[0]), paths(female[0]))
  const unexpectedOverlap = clearance < 0 ? boolean(ClipType.ctDifference, overlap.flatMap(paths), [receiver[0].outer]) : overlap
  if (area(unexpectedOverlap) > 0.005) return
  if (area(boolean(ClipType.ctDifference, paths(receiver[0]), paths(male[0]))) > 0.005) return
  a.segment.regions = paths(male[0])
  b.segment.regions = paths(female[0])
  return { tabId: a.segment.id, socketId: b.segment.id, at, tongue: receiver[0].outer }
}

function joinedRegion({ id, regions }: IndexedRegion): Segment {
  return { id, region: { outer: regions[0], holes: regions.slice(1) } }
}

function cutGrid(band: Paths, xs: number[], ys: number[], protectedPoints: Point[], clearance: number): Frame | undefined {
  const segments: IndexedRegion[] = []
  const tiles = ys.slice(1).map((bottom, row) => xs.slice(1).map((right, col) => {
    const box = rectangle(xs[col], ys[row], right, bottom)
    return boolean(ClipType.ctIntersection, band, [box]).map((region) => {
      const segment = { id: segments.length + 1, region, regions: paths(region) }
      segments.push(segment)
      return segment
    })
  }))
  if (segments.length === 0 || segments.some((segment) => area([segment.region]) < 80)) return

  const joints: Joint[] = []
  function connect(negative: IndexedRegion[], positive: IndexedRegion[], axis: Axis, coordinate: number) {
    for (const a of spansAt(negative, axis, coordinate)) {
      for (const b of spansAt(positive, axis, coordinate)) {
        if (Math.min(a.to, b.to) - Math.max(a.from, b.from) <= 1) continue
        const joint = joinSpans(a, b, axis, coordinate, band, protectedPoints, clearance)
        if (!joint) return false
        joints.push(joint)
      }
    }
    return true
  }

  for (const [row, tilesInRow] of tiles.entries()) {
    for (const [col, tile] of tilesInRow.entries()) {
      if (col + 1 < tilesInRow.length && !connect(tile, tilesInRow[col + 1], 'X', xs[col + 1])) return
      if (row + 1 < tiles.length && !connect(tile, tiles[row + 1][col], 'Y', ys[row + 1])) return
    }
  }
  const connected = new Set([1])
  for (const id of connected) {
    for (const joint of joints) {
      if (joint.tabId === id) connected.add(joint.socketId)
      if (joint.socketId === id) connected.add(joint.tabId)
    }
  }
  if (connected.size !== segments.length) return
  return {
    joints,
    segments: segments.map(joinedRegion),
  }
}

function sharpCorners(points: Point[]): number[] {
  return points.flatMap((p, i) => {
    const a = points.at(i - 1)!
    const b = points[(i + 1) % points.length]
    const ax = p.x - a.x
    const ay = p.y - a.y
    const bx = b.x - p.x
    const by = b.y - p.y
    return ax * bx + ay * by < Math.cos(Math.PI / 5) * Math.hypot(ax, ay) * Math.hypot(bx, by) ? [i] : []
  })
}

function alongOutline(boundary: Point[], corner: number, direction: -1 | 1, distance: number) {
  const vertices: IntPoint[] = []
  for (let step = 0; step < boundary.length - 1; step++) {
    const index = (corner + step * direction + boundary.length) % boundary.length
    const a = boundary[index]
    const b = boundary[(index + direction + boundary.length) % boundary.length]
    const dx = b.x - a.x
    const dy = b.y - a.y
    const length = Math.hypot(dx, dy)
    if (length >= distance) {
      const edge = toInt({ x: a.x + dx * distance / length, y: a.y + dy * distance / length })
      // Use the dominant axis so this local cut can use the same dovetails as the grid.
      const axis = Math.abs(dx) >= Math.abs(dy) ? 'X' : 'Y'
      const inside = axis === 'X' ? { X: edge.X, Y: edge.Y + int(30) * Math.sign(dx * direction) }
        : { X: edge.X - int(30) * Math.sign(dy * direction), Y: edge.Y }
      const seam: CornerSeam = { axis, edge, inside, cornerOnPositiveSide: (axis === 'X' ? dx : dy) < 0 }
      return { vertices, seam }
    }
    distance -= length
    vertices.push(toInt(b))
  }
}

function nearRegion(at: Point, region: ExPolygon) {
  return region.outer.some((vertex, index, outer) =>
    distanceToSegment(at, fromInt(vertex), fromInt(outer[(index + 1) % outer.length])) <= 6)
}

function splitCorner(frame: Frame, segment: Segment, boundary: Point[], corner: number, beforeMm: number, afterMm: number,
  protectedPoints: Point[], clearance: number): Frame | undefined {
  const before = alongOutline(boundary, corner, -1, beforeMm)
  const after = alongOutline(boundary, corner, 1, afterMm)
  if (!before || !after) return
  const mask = [before.seam.inside, before.seam.edge, ...before.vertices.reverse(), toInt(boundary[corner]),
    ...after.vertices, after.seam.edge, after.seam.inside]
  if (!Clipper.Orientation(mask)) mask.reverse()
  return splitByMask(frame, segment, mask, [before.seam, after.seam], protectedPoints, clearance)
}

function cutOnOneArm(frame: Frame, segment: Segment, seam: CornerSeam, protectedPoints: Point[], clearance: number) {
  const { axis, edge, cornerOnPositiveSide } = seam
  const { left, right, top, bottom } = JS.BoundsOfPath(segment.region.outer)
  const mask = axis === 'X'
    ? rectangle(cornerOnPositiveSide ? edge.X : left - 1, top - 1, cornerOnPositiveSide ? right + 1 : edge.X, bottom + 1)
    : rectangle(left - 1, cornerOnPositiveSide ? edge.Y : top - 1, right + 1, cornerOnPositiveSide ? bottom + 1 : edge.Y)
  return splitByMask(frame, segment, mask, [seam], protectedPoints, clearance)
}

function splitByMask(frame: Frame, segment: Segment, mask: Path, seams: CornerSeam[],
  protectedPoints: Point[], clearance: number): Frame | undefined {
  const rail = paths(segment.region)
  const inside = boolean(ClipType.ctIntersection, rail, [mask])
  const outside = boolean(ClipType.ctDifference, rail, [mask])
  if (inside.length !== 1 || !outside.length || outside.length > 2 ||
      [...inside, ...outside].some((region) => region.holes.length || area([region]) < 120)) return

  let nextId = Math.max(...frame.segments.map(({ id }) => id)) + 1
  const index = (region: ExPolygon, id: number): IndexedRegion => ({ id, region, regions: paths(region) })
  const turn = index(inside[0], nextId++)
  const remaining = outside.map((region, i) => index(region, i === 0 ? segment.id : nextId++))
  const parts = [turn, ...remaining]
  const newCutLength = (perimeter(parts.flatMap(({ regions }) => regions)) - perimeter(rail)) / 2
  const areaOfBoxes = parts.reduce((sum, part) => {
    const { width, height } = segmentDimensions(part)
    return sum + width * height
  }, 0)
  const { width, height } = segmentDimensions(segment)
  if (areaOfBoxes >= width * height * 0.98) return

  // A previous tab or socket belongs to exactly one of the resulting links.
  const joints: Joint[] = []
  for (const joint of frame.joints) {
    if (joint.tabId !== segment.id && joint.socketId !== segment.id) {
      joints.push(joint)
      continue
    }
    const owners = parts.filter((part) => nearRegion(joint.at, part.region))
    if (owners.length !== 1) return
    joints.push({ ...joint, tabId: joint.tabId === segment.id ? owners[0].id : joint.tabId,
      socketId: joint.socketId === segment.id ? owners[0].id : joint.socketId })
  }

  const connected = new Set<number>()
  let matchedLength = 0
  for (const { axis, edge, inside: inner, cornerOnPositiveSide } of seams) {
    const along = axis === 'X' ? 'Y' : 'X'
    const low = Math.min(edge[along], inner[along]) - 1
    const high = Math.max(edge[along], inner[along]) + 1
    const atCut = (spans: Span[]) => spans.filter(({ from, to }) => from >= low && to <= high)
    for (const a of atCut(spansAt([turn], axis, edge[axis]))) {
      for (const b of atCut(spansAt(remaining, axis, edge[axis]))) {
        const length = Math.min(a.to, b.to) - Math.max(a.from, b.from)
        if (length <= 1) continue
        const [negative, positive] = cornerOnPositiveSide ? [b, a] : [a, b]
        const joint = joinSpans(negative, positive, axis, edge[axis], rail, protectedPoints, clearance)
        if (!joint || connected.has(b.segment.id)) return
        joints.push(joint)
        connected.add(b.segment.id)
        matchedLength += length
      }
    }
  }
  // Reject masks that cut any rail outside the intended dovetail seams.
  if (connected.size !== remaining.length || Math.abs(newCutLength - matchedLength) > int(0.02)) return
  const segments = frame.segments.flatMap((part) => part.id === segment.id ? parts.map(joinedRegion) : [part])
  return { segments, joints }
}

function turnGeometry(piece: FrameInput) {
  const outline = flattenOutline(piece.outline).map(toInt)
  if (!Clipper.Orientation(outline)) outline.reverse()
  const boundary = outline.map(fromInt)
  const corners = sharpCorners(boundary)
  const protectedTrace = [...corners.map((i) => boundary[i]), ...piece.notches]
  return { outline, boundary, corners, protectedTrace }
}

function cornerOptions(frame: Frame, geometry: ReturnType<typeof turnGeometry>, corner: number, clearance: number, oneArm: boolean) {
  const { outline, boundary, protectedTrace } = geometry
  const segment = frame.segments.find(({ region }) => Clipper.PointInPolygon(outline[corner], region.outer) !== 0)
  if (!segment) return []
  const { width, height } = segmentDimensions(segment)
  if (Math.min(width, height) < 34 || width * height < 2600) return []
  const protectedPoints = [...protectedTrace, ...frame.joints.map(({ at }) => at)]
  const options: Frame[] = []
  for (const [before, after] of [[23, 23], [32, 32], [18, 27], [27, 18], [39, 39]]) {
    const split = splitCorner(frame, segment, boundary, corner, before, after, protectedPoints, clearance)
    if (split) {
      options.push(split)
      break
    }
  }
  if (oneArm) {
    for (const direction of [-1, 1] as const) {
      for (const distance of [23, 32, 18, 39]) {
        const sample = alongOutline(boundary, corner, direction, distance)
        if (!sample) continue
        const split = cutOnOneArm(frame, segment, sample.seam, protectedPoints, clearance)
        if (split) {
          options.push(split)
          break
        }
      }
    }
  }
  return options
}

/** Separate every turn that can be made substantially smaller. */
export function splitFrameTurns(frame: Frame, piece: FrameInput, clearance: number): Frame {
  if (frame.segments.length < 2) return frame
  const geometry = turnGeometry(piece)
  return geometry.corners.reduce((current, corner) => cornerOptions(current, geometry, corner, clearance, false)[0] ?? current, frame)
}

/** Retain alternatives with different link counts, including turns left intact. */
export function frameTurnVariants(frame: Frame, piece: FrameInput, clearance: number, spacing: number): Frame[] {
  if (frame.segments.length < 2) return [frame]
  const geometry = turnGeometry(piece)
  const rank = (frame: Frame) => ({ frame, area: frame.segments.reduce((sum, segment) => {
    const { width, height } = segmentDimensions(segment)
    return sum + (width + spacing) * (height + spacing)
  }, 0) })
  let layouts = [rank(frame)]
  for (const corner of geometry.corners) {
    const alternatives = layouts.flatMap(({ frame }) => cornerOptions(frame, geometry, corner, clearance, true).map(rank))
    const counts = new Map<number, number>()
    layouts = [...layouts, ...alternatives].sort((a, b) => a.area - b.area).filter(({ frame }) => {
      const count = frame.segments.length
      const retained = counts.get(count) ?? 0
      if (retained === 8) return false
      counts.set(count, retained + 1)
      return true
    })
  }
  return layouts.map(({ frame }) => frame)
}

export function buildFrame(piece: FrameInput, clearance = DEFAULT_JOINT_FIT): Frame {
  const boundary = flattenOutline(piece.outline)
  const outer = boundary.map(toInt)
  if (!Clipper.Orientation(outer)) outer.reverse()
  const isolated = boolean(ClipType.ctUnion, [outer], [])
  if (isolated.length !== 1 || isolated[0].holes.length || area(isolated) < 1 ||
    Math.abs(area(isolated) - Clipper.Area(outer) / SCALE ** 2) > 0.02) {
    throw new Error('The cut outline crosses itself or has no printable area.')
  }
  const band = boolean(ClipType.ctDifference, [outer], buffered([outer], -FRAME_WIDTH))
  if (band.length !== 1) throw new Error('The cut outline could not form a connected tracing frame.')
  if (fits(band[0])) return { segments: [{ id: 1, region: band[0] }], joints: [] }
  const { left, right, top, bottom } = JS.BoundsOfPath(outer)
  const shifts = [0, 100, 50, 150, 25, 75, 125, 175, 12, 37, 62, 87, 112, 137, 162, 187]
  const xShifts = right - left > int(PRINT_LIMIT) ? shifts : [0]
  const yShifts = bottom - top > int(PRINT_LIMIT) ? shifts : [0]
  const protectedPoints = [...sharpCorners(boundary).map((index) => boundary[index]), ...piece.notches]
  for (const cell of [CELL, 210, 185]) {
    for (const y of yShifts) {
      for (const x of xShifts) {
        const frame = cutGrid(paths(band[0]), splitLines(left, right, x, cell), splitLines(top, bottom, y, cell), protectedPoints, clearance)
        if (frame) return frame
      }
    }
  }
  throw new Error('No split kept the joints clear of the tracing edge and markings within the P1S size limit.')
}

export function buildJointCoupon(clearance: number): Frame {
  // A curved, 12 mm rail across a forced seam at the midpoint of a 100 mm span.
  const curve = (x: number) => 9 * Math.sin(x * Math.PI / 100)
  const edge = Array.from({ length: 51 }, (_, i) => ({ x: 2 * i, y: curve(2 * i) }))
  const outline = [...edge, ...edge.slice().reverse().map((p) => ({ ...p, y: p.y + FRAME_WIDTH }))].map(toInt)
  const frame = cutGrid([outline], [-1, int(50), int(100) + 1], [-1, int(22)], [], clearance)
  if (!frame) throw new Error('Could not build the curved joint test.')
  return frame
}
