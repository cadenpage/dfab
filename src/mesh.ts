import jscad from '@jscad/modeling'
import { SweepContext } from 'poly2tri'
import ClipperLib from 'clipper-lib'
import type { Geom2 } from '@jscad/modeling/src/geometries/types'
import type { Vec2, Vec3 } from '@jscad/modeling/src/maths/types'

const signedArea = (loop: Vec2[]) => loop.reduce((area, a, i) => {
  const b = loop[(i + 1) % loop.length]
  return area + a[0] * b[1] - a[1] * b[0]
}, 0) / 2

function contains(loop: Vec2[], [x, y]: Vec2): boolean {
  let inside = false
  for (const [i, a] of loop.entries()) {
    const b = loop[(i + 1) % loop.length]
    if ((a[1] > y) !== (b[1] > y) && x < a[0] + (b[0] - a[0]) * (y - a[1]) / (b[1] - a[1])) inside = !inside
  }
  return inside
}

export function engraveLoft(base: Vec2[][], lettering: Geom2, thickness: number, depth: number) {
  const { poly3, geom2, geom3 } = jscad.geometries
  const toInteger = (loop: Vec2[]) => loop.map(([x, y]) => ({ X: Math.round(x * 1000), Y: Math.round(y * 1000) }))
  const fromInteger = (loop: ClipperLib.Path): Vec2[] => loop.map(({ X, Y }) => [X / 1000, Y / 1000])
  const baseLoops = base.map((loop) => fromInteger(ClipperLib.Clipper.CleanPolygon(toInteger(loop), 0.2)))
  const pockets = geom2.toOutlines(lettering).map((loop) => ClipperLib.Clipper.CleanPolygon(toInteger(loop), 12))
  const pocketLoops = ClipperLib.Clipper.SimplifyPolygons(pockets, ClipperLib.PolyFillType.pftNonZero).map(fromInteger)
  const cavities = pocketLoops.filter((loop) => signedArea(loop) > 0)
  const letterHoles = pocketLoops.filter((loop) => signedArea(loop) < 0)
  const polygons: ReturnType<typeof poly3.fromPoints>[] = []

  function cap(loops: Vec2[][], z: number, upward: boolean) {
    const [outer, ...holes] = loops.map((loop) => loop.map(([x, y]) => ({ x, y })))
    const surface = new SweepContext(outer).addHoles(holes).triangulate()
    for (const face of surface.getTriangles()) {
      const triangle = face.getPoints().map(({ x, y }): Vec2 => [x, y])
      if ((signedArea(triangle) > 0) !== upward) triangle.reverse()
      polygons.push(poly3.fromPoints(triangle.map(([x, y]): Vec3 => [x, y, z])))
    }
  }

  function walls(loops: Vec2[][], low: number, high: number, reverse: boolean) {
    for (const loop of loops) {
      for (const [i, [x1, y1]] of loop.entries()) {
        const [x2, y2] = loop[(i + 1) % loop.length]
        const quad: Vec3[] = [[x1, y1, low], [x2, y2, low], [x2, y2, high], [x1, y1, high]]
        polygons.push(poly3.fromPoints(reverse ? quad.reverse() : quad))
      }
    }
  }

  cap(baseLoops, 0, false)
  walls(baseLoops, 0, thickness, false)
  cap([...baseLoops, ...cavities], thickness, true)
  for (const hole of letterHoles) cap([hole], thickness, true)
  const floor = thickness - depth
  for (const cavity of cavities) cap([cavity, ...letterHoles.filter((hole) => contains(cavity, hole[0]))], floor, true)
  walls(pocketLoops, floor, thickness, true)
  return geom3.create(polygons)
}
