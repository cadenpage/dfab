export type Point = { x: number; y: number }
export type PathOp =
  | { type: 'move' | 'line'; to: Point }
  | { type: 'curve'; to: Point; cp1: Point; cp2: Point }
  | { type: 'close' | 'noop' }

export function pathData(ops: readonly PathOp[]): string {
  const xy = (p: Point) => `${p.x} ${p.y}`
  return ops.map((op) => {
    switch (op.type) {
      case 'move': return `M ${xy(op.to)}`
      case 'line': return `L ${xy(op.to)}`
      case 'curve': return `C ${xy(op.cp1)} ${xy(op.cp2)} ${xy(op.to)}`
      case 'close': return 'Z'
      case 'noop': return ''
    }
  }).join(' ')
}

export function distanceToSegment(point: Point, start: Point, end: Point): number {
  const dx = end.x - start.x
  const dy = end.y - start.y
  const lengthSquared = dx * dx + dy * dy
  const t = lengthSquared === 0 ? 0 : Math.max(0, Math.min(1,
    ((point.x - start.x) * dx + (point.y - start.y) * dy) / lengthSquared,
  ))
  return Math.hypot(point.x - start.x - t * dx, point.y - start.y - t * dy)
}

/** The control polygon bounds a Bézier curve's distance from its chord. */
export function flattenOutline(ops: readonly PathOp[], tolerance = 0.249): Point[] {
  const points: Point[] = []
  const midpoint = (a: Point, b: Point): Point => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 })
  function cubic(a: Point, b: Point, c: Point, d: Point, depth = 0) {
    if (Math.max(distanceToSegment(b, a, d), distanceToSegment(c, a, d)) <= tolerance) {
      points.push(d)
      return
    }
    if (depth === 24) throw new Error('The cut curve could not be flattened to print tolerance.')
    const ab = midpoint(a, b)
    const bc = midpoint(b, c)
    const cd = midpoint(c, d)
    const abc = midpoint(ab, bc)
    const bcd = midpoint(bc, cd)
    const middle = midpoint(abc, bcd)
    cubic(a, ab, abc, middle, depth + 1)
    cubic(middle, bcd, cd, d, depth + 1)
  }

  let closed = false
  const finitePoint = (point: Point) => Number.isFinite(point.x) && Number.isFinite(point.y)
  for (const op of ops) {
    if (op.type === 'noop') continue
    if ('to' in op && !finitePoint(op.to)) throw new Error('Invalid cut coordinates.')
    if (closed || (op.type === 'move' && points.length > 0) || (op.type !== 'move' && !points.length)) {
      throw new Error('Expected one closed cutting outline per piece.')
    }
    if (op.type === 'move' || op.type === 'line') points.push(op.to)
    if (op.type === 'curve') {
      if (!finitePoint(op.cp1) || !finitePoint(op.cp2)) throw new Error('Invalid cut coordinates.')
      cubic(points.at(-1)!, op.cp1, op.cp2, op.to)
    }
    if (op.type === 'close') closed = true
  }
  if (!closed || points.length < 3) throw new Error('Expected one closed cutting outline per piece.')
  const clean = points.filter((point, i) => i === 0 || Math.hypot(point.x - points[i - 1].x, point.y - points[i - 1].y) > 0.001)
  if (Math.hypot(clean[0].x - clean.at(-1)!.x, clean[0].y - clean.at(-1)!.y) <= 0.001) clean.pop()
  if (clean.length < 3) throw new Error('The cutting outline has too few distinct points.')
  return clean
}

export function pointBounds(points: readonly Point[]) {
  return {
    minX: Math.min(...points.map((p) => p.x)), minY: Math.min(...points.map((p) => p.y)),
    maxX: Math.max(...points.map((p) => p.x)), maxY: Math.max(...points.map((p) => p.y)),
  }
}
