import jscad from '@jscad/modeling'
import { containsFootprint, fromInt } from './frame.ts'
import type { Segment } from './frame.ts'
import { pointBounds } from './geometry.ts'
import type { Point } from './geometry.ts'

export const ENGRAVING_DEPTH = 0.4
const STROKE_RADIUS = 0.375
const EDGE_MARGIN = 0.55
const pieceCodes: Record<string, string> = { front: 'F', back: 'B', waistband: 'W', pocket: 'P', strap: 'S' }

export function segmentLabel(pieceId: string, id: number): string {
  const suffix = String(id).padStart(2, '0')
  return pieceCodes[pieceId] ? `${pieceCodes[pieceId]}${suffix}` : `${pieceId.replace('piece-', 'P')}-${suffix}`
}

export type Engraving = { text: string; at: Point; angle: number; height: number }

export function engravingPaths(text: string, height: number) {
  const lines = jscad.text.vectorText({ input: text, height, letterSpacing: 1.1 })
  const bounds = pointBounds(lines.flat().map(([x, y]) => ({ x, y })))
  const cx = (bounds.minX + bounds.maxX) / 2
  const cy = (bounds.minY + bounds.maxY) / 2
  return {
    halfWidth: (bounds.maxX - bounds.minX) / 2 + STROKE_RADIUS + EDGE_MARGIN,
    halfHeight: (bounds.maxY - bounds.minY) / 2 + STROKE_RADIUS + EDGE_MARGIN,
    lines: lines.map((line) => line.map(([x, y]): [number, number] => [x - cx, y - cy])),
  }
}

export function locateEngraving(segment: Segment, text: string, joints: Point[]): Engraving | undefined {
  const loops = [segment.region.outer, ...segment.region.holes].map((loop) => loop.map(fromInt))
  const edges = loops.flatMap((loop) => loop.map((from, i) => {
    const to = loop[(i + 1) % loop.length]
    const dx = to.x - from.x
    const dy = to.y - from.y
    return { from, dx, dy, length: Math.hypot(dx, dy) }
  })).filter(({ length }) => length > 0.35).sort((a, b) => b.length - a.length)
  const candidates = edges.flatMap(({ from, dx, dy, length }) => {
    const heading = Math.atan2(dy, dx)
    const angle = heading > Math.PI / 2 ? heading - Math.PI : heading < -Math.PI / 2 ? heading + Math.PI : heading
    return [0.5, 0.4, 0.6, 0.3, 0.7, 0.2, 0.8].flatMap((fraction) => [6, 4.5, 7.5, 3].map((offset) => ({
      at: { x: from.x + dx * fraction - dy / length * offset, y: from.y + dy * fraction + dx / length * offset }, angle,
    })))
  })
  for (const avoidJoints of [true, false]) {
    for (const height of [4.5, 3.7, 3, 2.7]) {
      const { halfWidth: w, halfHeight: h } = engravingPaths(text, height)
      for (const { at, angle } of candidates) {
        if (avoidJoints && joints.some((joint) => Math.hypot(at.x - joint.x, at.y - joint.y) < w + 7)) continue
        const cos = Math.cos(angle)
        const sin = Math.sin(angle)
        const corners = [[-w, -h], [w, -h], [w, h], [-w, h]].map(([x, y]) => ({
          x: at.x + x * cos - y * sin, y: at.y + x * sin + y * cos,
        }))
        if (containsFootprint(segment.region, corners)) return { text, at, angle, height }
      }
    }
  }
}

export function engravingShape(mark: Engraving, minX: number, maxY: number) {
  const { lines } = engravingPaths(mark.text, mark.height)
  const shapes = lines.map((line) => jscad.expansions.expand({ delta: STROKE_RADIUS, corners: 'round', segments: 8 },
    jscad.geometries.path2.fromPoints({}, line)))
  return jscad.transforms.translate([mark.at.x - minX, maxY - mark.at.y],
    jscad.transforms.rotateZ(-mark.angle, jscad.booleans.union(...shapes)))
}
