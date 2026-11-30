import { flattenOutline, pathData, pointBounds } from './geometry.ts'
import type { Point } from './geometry.ts'
import type { PatternPiece } from './draft.ts'
import { fromInt } from './frame.ts'
import type { Frame } from './frame.ts'
import { segmentLabel } from './engraving.ts'
import type { Engraving } from './engraving.ts'

export function cutInstructions(piece: PatternPiece): string {
  if (piece.quantity === undefined) return 'Imported cut outline'
  if (piece.cutOnFold) return `Cut ${piece.quantity} on the fold`
  return `Cut ${piece.quantity}${piece.mirrored ? ', mirrored' : ''}`
}

export function escapeXML(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;')
}

export function pieceBounds(piece: PatternPiece) {
  return pointBounds(flattenOutline(piece.outline))
}

const line = ([a, b]: [Point, Point], css: string) => `<path class="${css}" d="M ${a.x} ${a.y} L ${b.x} ${b.y}"/>`
const patternDefs = `<defs>
  <marker id="grain-arrow" viewBox="0 0 8 10" refX="8" refY="5" markerWidth="7" markerHeight="8" orient="auto-start-reverse" markerUnits="userSpaceOnUse"><path d="M8 5L1 0M8 5L1 10" fill="none" stroke="#285b8f" stroke-width="1.3"/></marker>
</defs>`
const patternCSS = `<style>
  .cut{fill:#e8eef5;fill-opacity:.45;stroke:#285b8f;stroke-width:1.4}
  .seam{fill:none;stroke:#6d84a0;stroke-width:.8;stroke-dasharray:4 3}
  .fold,.on-fold{fill:none;stroke:#a87053;stroke-width:1.1;stroke-dasharray:6 4}
  .grain{fill:none;stroke:#285b8f;stroke-width:1.25;marker-start:url(#grain-arrow);marker-end:url(#grain-arrow)}
  .piece-name{font:600 15px system-ui,sans-serif;fill:#285b8f}
  .cut-instruction,.fold-label{font:11px system-ui,sans-serif;fill:#5c5049}
  .mark{fill:#b1633f;stroke:white;stroke-width:.6}
  .guide-print{fill:none;stroke:#4a3328;stroke-width:.7}
</style>`

function marks(piece: PatternPiece): string {
  return `${piece.grainline ? line(piece.grainline, 'grain') : ''}
    ${piece.cutOnFold ? line(piece.cutOnFold, 'on-fold') : ''}
    ${piece.fold ? `<path class="fold" d="${pathData(piece.fold)}"/>` : ''}
    ${(piece.guides ?? []).map((ops) => `<path class="fold" d="${pathData(ops)}"/>`).join('')}
    ${piece.notches.map(({ x, y }) => `<circle class="mark" cx="${x}" cy="${y}" r="2.8"/>`).join('')}`
}

function titlePosition(piece: PatternPiece): Point {
  const { minX, maxX, minY, maxY } = pieceBounds(piece)
  return { x: (minX + maxX) / 2, y: piece.id === 'waistband' ? minY + 26 : minY + (maxY - minY) * 0.68 }
}

function pieceDrawing(piece: PatternPiece) {
  const { x, y } = titlePosition(piece)
  return `<g data-piece="${piece.id}">
    <path class="cut" d="${pathData(piece.outline)}"/>${piece.seam ? `<path class="seam" d="${pathData(piece.seam)}"/>` : ''}
    ${marks(piece)}
    <text class="piece-name" x="${x}" y="${y}" text-anchor="middle">${escapeXML(piece.label)}</text>
    <text class="cut-instruction" x="${x}" y="${y + 17}" text-anchor="middle">${cutInstructions(piece)}</text>
  </g>`
}

export function fullPatternSVG(pieces: PatternPiece[], includeTestSquare = true, title = 'Shale shorts', columns = 2): string {
  const margin = 28
  const placements: string[] = []
  let width = 170
  let y = margin
  for (let i = 0; i < pieces.length; i += columns) {
    let x = margin
    let rowHeight = 0
    for (const piece of pieces.slice(i, i + columns)) {
      const { minX, maxX, minY, maxY } = pieceBounds(piece)
      placements.push(`<g transform="translate(${x - minX} ${y - minY})">${pieceDrawing(piece)}</g>`)
      x += maxX - minX + margin
      rowHeight = Math.max(rowHeight, maxY - minY)
    }
    width = Math.max(width, x)
    y += rowHeight + margin
  }
  width = Math.ceil(width)
  const gaugeY = y
  const height = Math.ceil(y + (includeTestSquare ? margin + 102 : 0))
  const titleText = escapeXML(title)
  const size = includeTestSquare ? ` width="${width}mm" height="${height}mm"` : ''
  return `<svg xmlns="http://www.w3.org/2000/svg" role="img" aria-label="${includeTestSquare ? 'Full-scale ' : ''}${titleText} pattern"${size} viewBox="0 0 ${width} ${height}" preserveAspectRatio="xMidYMid meet">
    <title>${titleText}</title>${patternDefs}${patternCSS}${placements.join('')}
    ${includeTestSquare ? `<rect class="guide-print" x="${margin}" y="${gaugeY}" width="100" height="100"/>
    <text class="cut-instruction" x="${margin + 7}" y="${gaugeY + 54}">100 mm test square</text>` : ''}
  </svg>`
}

export function patternThumbnail(pieces: PatternPiece[]): string {
  const shapes = pieces.map((piece) => ({ piece, ...pieceBounds(piece) }))
  const gap = 24
  const width = shapes.reduce((sum, { minX, maxX }) => sum + maxX - minX + gap, -gap)
  const height = Math.max(...shapes.map(({ minY, maxY }) => maxY - minY))
  const pad = Math.max(width, height) * 0.085
  let x = 0
  const paths = shapes.map(({ piece, minX, maxX, minY }) => {
    const transform = `translate(${x - minX} ${-minY})`
    x += maxX - minX + gap
    return `<g transform="${transform}"><path class="thumb-outline" d="${pathData(piece.outline)}"/>${piece.seam ? `<path class="thumb-seam" d="${pathData(piece.seam)}"/>` : ''}</g>`
  }).join('')
  return `<svg aria-hidden="true" viewBox="${-pad} ${-pad} ${width + pad * 2} ${height + pad * 2}" xmlns="http://www.w3.org/2000/svg">${paths}</svg>`
}

export function previewSVG(piece: PatternPiece) {
  const { minX, maxX, minY, maxY } = pieceBounds(piece)
  const pad = 22
  return `<svg xmlns="http://www.w3.org/2000/svg" role="img" aria-label="${escapeXML(piece.label)} pattern preview" viewBox="${minX - pad} ${minY - pad} ${maxX - minX + 2 * pad} ${maxY - minY + 2 * pad}" preserveAspectRatio="xMidYMid meet">${patternDefs}${patternCSS}${pieceDrawing(piece)}</svg>`
}

export function assemblySVG(piece: PatternPiece, frame: Frame, engravings?: Map<number, Engraving>, includeJointList = false) {
  const { minX, maxX, minY, maxY } = pieceBounds(piece)
  const palette = ['#a8bfda', '#bdcde1', '#e8c6ab', '#b2cbd7', '#d4bfae', '#aebecf']
  const loopPath = (loop: Point[]) => `M ${loop.map(({ x, y }) => `${x} ${y}`).join(' L ')} Z`
  const segmentMarkup = frame.segments.map(({ id, region }) => {
    const loops = [region.outer, ...region.holes].map((loop) => loop.map(fromInt))
    // The midpoint of the longest rail edge keeps labels near their physical segment.
    const edge = loops[0].reduce<Point & { length: number }>((best, p, i, loop) => {
      const q = loop[(i + 1) % loop.length]
      const length = Math.hypot(p.x - q.x, p.y - q.y)
      return length > best.length ? { x: (p.x + q.x) / 2, y: (p.y + q.y) / 2, length } : best
    }, { x: 0, y: 0, length: -1 })
    const { x, y } = engravings?.get(id)?.at ?? edge
    const segment = escapeXML(segmentLabel(piece.id, id))
    const textWidth = 6 * segment.length + 8
    return `<path d="${loops.map(loopPath).join(' ')}" fill="${palette[(id - 1) % palette.length]}" fill-rule="evenodd" stroke="#4c6280" stroke-width=".75"/>
      <g class="segment-label"><rect x="${x - textWidth / 2}" y="${y - 7}" width="${textWidth}" height="14" rx="3"/><text x="${x}" y="${y}">${segment}</text></g>`
  }).join('')
  const jointMarkup = frame.joints.map(({ at: { x, y }, tabId, socketId }, i) => `<g class="joint-label">
      <title>${escapeXML(segmentLabel(piece.id, tabId))} tab fits ${escapeXML(segmentLabel(piece.id, socketId))} socket</title>
      <circle cx="${x}" cy="${y}" r="6.4"/><text x="${x}" y="${y}">${i + 1}</text>
    </g>`).join('')
  const legendY = maxY + 42
  const hasLegend = includeJointList && frame.joints.length > 0
  const width = Math.max(maxX - minX + 56, hasLegend ? 305 : 0)
  const columns = width >= 350 ? 2 : 1
  const height = maxY - minY + 74 + (hasLegend ? 38 + 17 * Math.ceil(frame.joints.length / columns) : 0)
  const legend = hasLegend ? `<text class="cut-instruction" x="${minX}" y="${legendY}">IDs up. Lower each tab into its matching socket.</text>
    ${frame.joints.map(({ tabId, socketId }, i) => `<text class="cut-instruction" x="${minX + i % columns * ((width - 56) / columns)}" y="${legendY + 20 + Math.floor(i / columns) * 17}">${i + 1} · ${escapeXML(segmentLabel(piece.id, tabId))} tab → ${escapeXML(segmentLabel(piece.id, socketId))} socket</text>`).join('')}` : ''
  const label = escapeXML(piece.label)
  return `<svg xmlns="http://www.w3.org/2000/svg" role="img" aria-label="${label} assembly map" viewBox="${minX - 28} ${minY - 45} ${width} ${height}" preserveAspectRatio="xMidYMid meet">
    ${patternDefs}${patternCSS}<style>.segment-label rect{fill:#285b8f;stroke:white;stroke-width:.8}.joint-label circle{fill:#9d4d29;stroke:white;stroke-width:.8}.segment-label text,.joint-label text{fill:white;font:700 9px system-ui,sans-serif;dominant-baseline:central;text-anchor:middle}</style>
    <text class="piece-name" x="${minX}" y="${minY - 20}">${label}</text>
    ${segmentMarkup}${marks(piece)}${jointMarkup}${legend}
  </svg>`
}

export async function assemblyPNG(svg: string): Promise<Uint8Array> {
  const range = svg.match(/viewBox="([^"]+)"/)?.[1].split(' ').map(Number)
  if (!range) throw new Error('Assembly map is missing its viewBox.')
  const [, , width, height] = range
  const scale = 2000 / Math.max(width, height)
  const canvas = document.createElement('canvas')
  canvas.width = Math.ceil(width * scale)
  canvas.height = Math.ceil(height * scale)
  const context = canvas.getContext('2d')
  if (!context) throw new Error('Image rendering is unavailable.')
  const sizedSvg = svg.replace('<svg ', `<svg width="${canvas.width}" height="${canvas.height}" `)
  const url = URL.createObjectURL(new Blob([sizedSvg], { type: 'image/svg+xml' }))
  try {
    const image = new Image()
    image.src = url
    await image.decode()
    context.fillStyle = '#ffffff'
    context.fillRect(0, 0, canvas.width, canvas.height)
    context.drawImage(image, 0, 0, canvas.width, canvas.height)
    const png = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'))
    if (!png) throw new Error('The assembly map could not be rendered.')
    return new Uint8Array(await png.arrayBuffer())
  } finally {
    URL.revokeObjectURL(url)
  }
}
