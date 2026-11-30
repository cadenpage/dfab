import { strToU8, zipSync } from 'fflate'
import { escapeXML } from './drawing.ts'
import { PRINT_LIMIT } from './frame.ts'
import type { Point } from './geometry.ts'

export type Printable = { label: string; stl: Uint8Array; footprint?: Footprint }
type Vertex = [number, number, number]
type Triangle = [number, number, number]
type Mesh = { label: string; vertices: Vertex[]; triangles: Triangle[] }
type Slot = { x: number; y: number; width: number; height: number }
type Orientation = Slot & { cos: number; sin: number }
type Footprint = { original: Orientation; tight: Orientation }
type Placement = Slot & { index: number; orientation: Orientation; rotated: boolean }
export type PlatePlacement = Placement & { mesh: Mesh }

// Keep material inside the P1S plate and to the right of its front-left exclusion zone.
export const P1S_PRINT_AREA = { x: 24, y: 16, width: 224.5, height: 224.5 }
export const PLATE_SPACING = 4

function readPrintable({ label, stl }: Printable): Mesh {
  const data = new DataView(stl.buffer, stl.byteOffset, stl.byteLength)
  const count = data.getUint32(80, true)
  if (!count || 84 + count * 50 !== data.byteLength) throw new Error('Invalid binary STL.')
  const vertices: Vertex[] = []
  const triangles: Triangle[] = []
  const indexed = new Map<string, number>()
  const min = [Infinity, Infinity, Infinity]
  for (let face = 0; face < count; face++) {
    const triangle: number[] = []
    for (let corner = 0; corner < 3; corner++) {
      const offset = 96 + 50 * face + 12 * corner
      const point: Vertex = [data.getFloat32(offset, true), data.getFloat32(offset + 4, true), data.getFloat32(offset + 8, true)]
      const key = point.join(',')
      let index = indexed.get(key)
      if (index === undefined) {
        index = vertices.length
        vertices.push(point)
        indexed.set(key, index)
        for (const axis of [0, 1, 2]) min[axis] = Math.min(min[axis], point[axis])
      }
      triangle.push(index)
    }
    triangles.push(triangle as Triangle)
  }
  for (const point of vertices) for (const axis of [0, 1, 2]) point[axis] -= min[axis]
  return { label, vertices, triangles }
}

export function packingFootprint(points: Point[], margin = 0): Footprint {
  const project = (radians: number) => {
    const cos = Math.cos(radians)
    const sin = Math.sin(radians)
    let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity
    for (const { x, y } of points) {
      const u = cos * x - sin * y
      const v = sin * x + cos * y
      left = Math.min(left, u)
      right = Math.max(right, u)
      top = Math.min(top, v)
      bottom = Math.max(bottom, v)
    }
    return { x: left - margin, y: top - margin, width: right - left + margin * 2, height: bottom - top + margin * 2, cos, sin }
  }
  const original = project(0)
  let tight = original
  for (let degrees = 5; degrees < 90; degrees += 5) {
    const option = project(degrees * Math.PI / 180)
    if (Math.max(option.width, option.height) <= PRINT_LIMIT &&
        (option.width + PLATE_SPACING) * (option.height + PLATE_SPACING) <
        (tight.width + PLATE_SPACING) * (tight.height + PLATE_SPACING) - 1) tight = option
  }
  return { original, tight }
}

function remainingSlots(slots: Slot[], x: number, y: number, w: number, h: number): Slot[] {
  const right = x + w
  const bottom = y + h
  const free = slots.flatMap((slot) => {
    const slotRight = slot.x + slot.width
    const slotBottom = slot.y + slot.height
    if (slotRight <= x || slotBottom <= y || slot.x >= right || slot.y >= bottom) return [slot]
    return [
      { ...slot, width: x - slot.x }, { ...slot, x: right, width: slotRight - right },
      { ...slot, height: y - slot.y }, { ...slot, y: bottom, height: slotBottom - bottom },
    ].filter(({ width, height }) => width > PLATE_SPACING && height > PLATE_SPACING)
  })
  return free.filter((slot, index) => !free.some((other, i) => i !== index &&
    other.x <= slot.x && other.y <= slot.y &&
    other.x + other.width >= slot.x + slot.width && other.y + other.height >= slot.y + slot.height &&
    (other.width > slot.width || other.height > slot.height || i < index)))
}

function arrange(models: { index: number; orientation: Orientation }[], preferArea: boolean): Placement[][] {
  const plates: { slots: Slot[]; placements: Placement[] }[] = []
  for (const { index, orientation } of models) {
    const nextPlate = { slots: [P1S_PRINT_AREA], placements: [] as Placement[] }
    for (const plate of [...plates, nextPlate]) {
      const fitting = plate.slots.flatMap((slot) => [false, true].flatMap((rotated) => {
        const width = rotated ? orientation.height : orientation.width
        const height = rotated ? orientation.width : orientation.height
        const dw = slot.width - width - PLATE_SPACING
        const dh = slot.height - height - PLATE_SPACING
        const area = slot.width * slot.height
        const score = preferArea ? area - (width + PLATE_SPACING) * (height + PLATE_SPACING) : Math.min(dw, dh)
        return dw >= 0 && dh >= 0 ? [{ slot, rotated, width, height, score }] : []
      })).sort((a, b) => a.score - b.score || a.slot.width * a.slot.height - b.slot.width * b.slot.height ||
        a.slot.y - b.slot.y || a.slot.x - b.slot.x)
      const choice = fitting[0]
      if (!choice) {
        if (plate === nextPlate) throw new Error('A segment exceeds the P1S arrangement area.')
        continue
      }
      const { slot: { x, y }, width, height, rotated } = choice
      plate.placements.push({ index, orientation, x, y, width, height, rotated })
      plate.slots = remainingSlots(plate.slots, x, y, width + PLATE_SPACING, height + PLATE_SPACING)
      if (plate === nextPlate) plates.push(plate)
      break
    }
  }
  return plates.map(({ placements }) => placements)
}

function plateLayout(footprints: Footprint[]): Placement[][] {
  const scores = [({ width, height }: Orientation) => Math.max(width, height),
    ({ width, height }: Orientation) => width * height, ({ width, height }: Orientation) => Math.min(width, height),
    ({ width, height }: Orientation) => width + height]
  const plateArea = P1S_PRINT_AREA.width * P1S_PRINT_AREA.height
  let best: Placement[][] | undefined
  for (const kind of ['tight', 'original'] as const) {
    const models = footprints.map((footprint, index) => ({ index, orientation: footprint[kind] }))
    const space = models.reduce((total, { orientation: { width, height } }) => total + (width + PLATE_SPACING) * (height + PLATE_SPACING), 0)
    const minimum = Math.ceil(space / plateArea)
    if (best && best.length <= minimum) continue
    for (const score of scores) {
      models.sort((a, b) => score(b.orientation) - score(a.orientation) || a.index - b.index)
      for (const preferArea of [false, true]) {
        const plates = arrange(models, preferArea)
        if (!best || plates.length < best.length) best = plates
        if (best.length <= minimum) break
      }
      if (best && best.length <= minimum) break
    }
    // A fixed sequence of slightly different orders can close gaps left by the greedy pack.
    let seed = 123
    for (let attempt = 0; kind === 'tight' && best && best.length > minimum && attempt < 32; attempt++) {
      const score = scores[attempt % scores.length]
      const order = footprints.map(({ tight }, index) => {
        seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0
        const rank = score(tight) * (0.7 + 0.6 * seed / 2 ** 32)
        return { index, orientation: tight, rank }
      }).sort((a, b) => b.rank - a.rank)
      const plates = arrange(order, attempt % 2 === 1)
      if (plates.length < best.length) best = plates
    }
  }
  return best ?? []
}

export function estimatePlateCount(footprints: Footprint[]) {
  return plateLayout(footprints).length
}

export function packPlates(printables: Printable[]): PlatePlacement[][] {
  const meshes = printables.map(readPrintable)
  const layout = plateLayout(meshes.map(({ vertices }, i) =>
    printables[i].footprint ?? packingFootprint(vertices.map(([x, y]) => ({ x, y }))),
  ))
  return layout.map((plate) => plate.map((placement) => ({ ...placement, mesh: meshes[placement.index] })))
}

export function plate3MF(placements: PlatePlacement[]): Uint8Array {
  const format = (number: number) => Number(number.toFixed(9)).toString()
  const objects = placements.map(({ mesh }, index) => {
    const vertices = mesh.vertices.map(([x, y, z]) => `<vertex x="${format(x)}" y="${format(y)}" z="${format(z)}"/>`).join('')
    const triangles = mesh.triangles.map(([a, b, c]) => `<triangle v1="${a}" v2="${b}" v3="${c}"/>`).join('')
    return `<object id="${index + 1}" name="${escapeXML(mesh.label)}" type="model"><mesh><vertices>${vertices}</vertices><triangles>${triangles}</triangles></mesh></object>`
  })
  const build = placements.map(({ orientation, x, y, rotated }, index) => {
    const { cos, sin } = orientation
    const transform = (rotated
      ? [-sin, cos, 0, -cos, -sin, 0, 0, 0, 1, x + orientation.y + orientation.height, y - orientation.x, 0]
      : [cos, sin, 0, -sin, cos, 0, 0, 0, 1, x - orientation.x, y - orientation.y, 0]).map(format).join(' ')
    return `<item objectid="${index + 1}" transform="${transform}"/>`
  })
  const xml = '<?xml version="1.0" encoding="UTF-8"?>'
  return zipSync({
    '[Content_Types].xml': strToU8(`${xml}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/></Types>`),
    '_rels/.rels': strToU8(`${xml}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rel-1" Target="/3D/3dmodel.model" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>`),
    '3D/3dmodel.model': strToU8(`${xml}<model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"><resources>${objects.join('')}</resources><build>${build.join('')}</build></model>`),
  }, { level: 3 })
}
