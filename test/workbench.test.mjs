import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { unzipSync, strFromU8 } from 'fflate'
import { apronMeasurementKeys, designRanges, displayMeasurement, draftApron, draftShorts, measurementKeys, normalizeMeasurements, sampleMeasurements } from '../src/draft.ts'
import { fullPatternSVG, pieceBounds, previewSVG } from '../src/drawing.ts'
import { ENGRAVING_DEPTH, segmentLabel } from '../src/engraving.ts'
import { compactFrameLayout, exportFrames, exportJointTests, exportSegment } from '../src/export.ts'
import { buildFrame, buildJointCoupon, DEFAULT_JOINT_FIT, FRAME_HEIGHT, fromInt, JOINT_TEST_FITS, PRINT_LIMIT, segmentDimensions, splitFrameTurns } from '../src/frame.ts'
import { distanceToSegment, flattenOutline, pointBounds } from '../src/geometry.ts'
import { addCadenEstimates, missingMeasurements, readProfileState } from '../src/profiles.ts'
import { createEditableDesign, draftingSource, measurementFile, profileKeyForMeasurement, readImportedPatterns, readMeasurementFile,
  readSloperSource, readSVGPath, sloperFitControls } from '../src/opensloper.ts'
import { P1S_PRINT_AREA, PLATE_SPACING } from '../src/plates.ts'

const defaults = { inseam: designRanges.inseam.pct, ease: designRanges.ease.pct }
const sample = () => draftShorts(sampleMeasurements, defaults)

test('a fresh profile starts in inches and the retired example selection falls back to Caden', () => {
  const fresh = readProfileState(null)
  const [caden] = fresh.profiles
  assert.equal(fresh.unit, 'in')
  assert.equal(fresh.selectedId, 'caden')
  assert.equal(fresh.profiles.length, 1)
  assert.deepEqual(missingMeasurements(caden, measurementKeys), measurementKeys)
  const saved = { ...fresh, selectedId: 'example', profiles: [{ ...caden, measurements: { waist: 812.8 } }] }
  assert.deepEqual(readProfileState(JSON.stringify(saved)), { ...saved, selectedId: 'caden' })
})

test('the hosted workspace starts without someone else’s profile and restores saved people', () => {
  assert.deepEqual(readProfileState(null, true), { selectedId: '', unit: 'in', profiles: [] })
  const saved = { selectedId: 'person-1', unit: 'in', profiles: [{ id: 'person-1', name: 'Taylor', measurements: { waist: 800 } }] }
  assert.deepEqual(readProfileState(JSON.stringify(saved), true), saved)
})

test('the Caden starter measurements fill shorts fields without replacing saved values', () => {
  const existing = readProfileState(null)
  existing.profiles[0].measurements.waist = 840
  const samples = Object.fromEntries(measurementKeys.map((key) => [key, 20]))
  const [caden] = readProfileState(JSON.stringify(addCadenEstimates(existing, samples))).profiles
  assert.equal(caden.measurements.waist, 840)
  assert.deepEqual(missingMeasurements(caden, measurementKeys), [])
  assert.equal(caden.estimates.length, measurementKeys.length - 1)
  assert.ok(!caden.estimates.includes('waist'))
  assert.equal(caden.measurements.chest, undefined)
})

test('OpenSloper measurement export retains mm values and distinguishes high hip from seat', () => {
  const file = JSON.parse(measurementFile({ id: 'caden', name: 'Caden', measurements: { waist: 812.8, hips: 900, seat: 1012 } }))
  assert.equal(file.name, 'Caden')
  assert.equal(file.format, 'measurements')
  assert.equal(file.units, 'mm')
  assert.deepEqual(Object.fromEntries(file.measurements.map(({ key, value }) => [key, value])), {
    waist_circumference: 812.8, high_hip_circumference: 900, hip_circumference: 1012,
  })
})

test('OpenSloper imports preserve designs, and drafting sends values under the design’s measurement keys', () => {
  const source = JSON.stringify({ format: 'pattern', version: 1, objects: [{ type: 'piece', id: 1 }] })
  const design = { source, filename: 'skirt.sloper', measurementKeys: ['waist', 'hip_circumference'] }
  const item = { id: 'custom-00000000-0000-0000-0000-000000000001', title: 'Skirt', piecesByProfile: {}, design }
  assert.deepEqual(readImportedPatterns(JSON.stringify([item])), [item])
  assert.equal(readSloperSource(source).objects.length, 1)
  assert.deepEqual(readSloperSource(createEditableDesign()).objects, [])
  assert.equal(profileKeyForMeasurement('high_hip_circumference'), 'hips')
  assert.equal(profileKeyForMeasurement('ankle_circumference'), 'ankle_circumference')
  const profile = { id: 'caden', name: 'Caden', measurements: { waist: 812.8, hips: 900, seat: 1012 } }
  const { measurements } = JSON.parse(measurementFile(profile, design.measurementKeys))
  assert.deepEqual(measurements.map(({ key, value }) => [key, value]), [['waist', 812.8], ['hip_circumference', 1012]])
})

test('an .slm profile restores custom measurement keys and estimated values', () => {
  const profile = { id: 'drive-profile', name: 'Caden', measurements: { waist: 812.8, sleeve_bend: 100.5 }, estimates: ['waist'] }
  const restored = readMeasurementFile(measurementFile(profile), profile.id, 'Caden.slm')
  assert.deepEqual(restored, profile)
  const browser = readProfileState(JSON.stringify({ profiles: [restored] }), true)
  assert.deepEqual(browser.profiles[0], profile)
  assert.deepEqual(JSON.parse(measurementFile(restored, ['sleeve_bend'])).measurements.map(({ value }) => value), [100.5])
})

test('editable shorts apply all four inch-based controls to the authored formulas in a single draft', () => {
  const original = {
    format: 'pattern', version: 1, units: 'cm', objects: [{ type: 'piece', id: 1 }],
    variables: [
      { id: 2, name: 'leg_opening_adjustment', formula: '{3} / 2' },
      { id: 3, name: 'seat_ease', formula: '7' },
      { id: 4, name: 'rise_ease', formula: '0.5' },
      { id: 5, name: 'inseam', formula: '130mm' },
      { id: 6, name: 'hem_allowance', formula: '2' },
    ],
  }
  const source = JSON.stringify(original)
  const controls = sloperFitControls({ source })
  assert.deepEqual(controls.map(({ id, authoredMm }) => [id, authoredMm]), [
    ['inseam', 130], ['seat_ease', 70], ['rise_ease', undefined], ['leg_opening_adjustment', undefined],
  ])
  assert.ok(controls.every(({ initial, step }) => initial === 0 && step === 6.35))
  assert.deepEqual(JSON.parse(draftingSource(source)).variables, original.variables)
  const draft = JSON.parse(draftingSource(source, { inseam: 25.4, seat_ease: 12.7, rise_ease: -6.35, leg_opening_adjustment: 25.4, hem_allowance: 25.4 }))
  assert.deepEqual(draft.variables.map(({ formula }) => formula), [
    '({3} / 2) + (25.4mm)', '(7) + (12.7mm)', '(0.5) + (-6.35mm)', '(130mm) + (25.4mm)', '2',
  ])
  assert.throws(() => draftingSource(source, { rise_ease: 60 }), /displayed range/)
  assert.deepEqual(sloperFitControls({ source: JSON.stringify({ ...original, variables: original.variables.slice(1) }) }), [])
  const formula = JSON.stringify({ ...original, variables: original.variables.map((v) => v.name === 'inseam' ? { ...v, formula: '@inseam' } : v) })
  assert.equal(sloperFitControls({ source: formula }).find(({ id }) => id === 'inseam').authoredMm, undefined)
})

test('the original Shorts design gets the new fit controls while preserving authored edits', () => {
  const original = JSON.parse(readFileSync(new URL('../public/elastic-shorts.sloper', import.meta.url), 'utf8'))
  const controls = sloperFitControls({ source: JSON.stringify(original) })
  assert.equal(controls.find(({ id }) => id === 'seat_ease').authoredMm, 107.95)
  assert.equal(controls.find(({ id }) => id === 'front_crotch_extension').authoredMm, 12.7)
  assert.equal(controls.find(({ id }) => id === 'leg_opening_adjustment').authoredMm, 50.8)

  const legacy = structuredClone(original)
  legacy.variables.pop()
  legacy.variables.find(({ id }) => id === 2).formula = '0'
  legacy.variables.find(({ id }) => id === 3).formula = '95'
  legacy.variables.find(({ id }) => id === 15).formula = 'max(-0.6 * {1}, min(0.6 * {1}, 15 - {2} / 2))'
  legacy.objects.find(({ id }) => id === 20).x = '0 + {12} + {13} * 0.37'
  legacy.objects.find(({ id }) => id === 21).x = '0 + {12} + {13} * 0.37 - {15}'
  legacy.objects.find(({ id }) => id === 25).length2 = '({13} * 0.37) * 0.65'
  const updated = JSON.parse(draftingSource(JSON.stringify(legacy), { front_crotch_extension: 6.35 }))
  const added = updated.variables.at(-1)
  assert.equal(added.name, 'front_crotch_extension')
  assert.equal(added.formula, '(12.7) + (6.35mm)')
  assert.equal(updated.variables.find(({ id }) => id === 3).formula, '95')
  assert.ok(updated.objects.find(({ id }) => id === 20).x.includes(`{${added.id}}`))

  legacy.objects.find(({ id }) => id === 20).x = '0 + {12} + {13} * 0.45'
  assert.deepEqual(JSON.parse(draftingSource(JSON.stringify(legacy))).variables, legacy.variables)
})

test('a transformed SVG cutting path keeps its physical dimensions and can make STLs', () => {
  const outline = readSVGPath('m0,0 h150 v70 h-150 z', ['translate(5 10)'], 2, 2)
  assert.deepEqual(pointBounds(flattenOutline(outline)), { minX: 10, minY: 20, maxX: 310, maxY: 160 })
  const frame = buildFrame({ outline, notches: [] })
  assert.ok(frame.segments.length > 1)
  assert.ok(frame.segments.every((segment) => exportSegment(segment).length > 84))
})

test('a saved partial profile reopens and shares measurements across projects', () => {
  const values = Object.fromEntries(apronMeasurementKeys.map((key) => [key, sampleMeasurements[key]]))
  const saved = { selectedId: 'person', unit: 'in', profiles: [{ id: 'person', name: 'Person', measurements: values }] }
  const restored = readProfileState(JSON.stringify(saved))
  assert.deepEqual(restored, saved)
  assert.deepEqual(missingMeasurements(restored.profiles[0], apronMeasurementKeys), [])
  assert.deepEqual(missingMeasurements(restored.profiles[0], measurementKeys), measurementKeys.filter((key) => !apronMeasurementKeys.includes(key)))
})

test('the apron uses its own required measurements, fold marks and printable pieces', async () => {
  const measurements = Object.fromEntries(apronMeasurementKeys.map((key) => [key, sampleMeasurements[key]]))
  const draft = draftApron(measurements, 0)
  assert.match(draft.svg, /Full-scale Albert apron pattern/)
  assert.deepEqual(draft.pieces.map(({ id, quantity, cutOnFold }) => [id, quantity, Boolean(cutOnFold)]), [
    ['front', 1, true], ['pocket', 1, true], ['strap', 2, false],
  ])
  assert.ok(draft.pieces[0].guides?.length)
  const result = await exportFrames(draft.pieces.map((piece) => ({ piece, frame: buildFrame(piece) })), 'Albert apron')
  assert.equal(result.errors.size, 0)
  assert.deepEqual(result.warnings, [])
  assert.match(strFromU8(unzipSync(result.zip)['assembly.txt']), /ALBERT APRON/)
})

function stlDimensions(bytes) {
  const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const triangles = data.getUint32(80, true)
  assert.ok(triangles > 0)
  assert.equal(bytes.length, 84 + triangles * 50)
  const min = [Infinity, Infinity, Infinity]
  const max = [-Infinity, -Infinity, -Infinity]
  for (let triangle = 0; triangle < triangles; triangle++) {
    for (let vertex = 0; vertex < 3; vertex++) {
      for (let axis = 0; axis < 3; axis++) {
        const value = data.getFloat32(96 + 50 * triangle + 12 * vertex + 4 * axis, true)
        assert.ok(Number.isFinite(value))
        min[axis] = Math.min(min[axis], value)
        max[axis] = Math.max(max[axis], value)
      }
    }
  }
  assert.equal(min[2], 0)
  return max.map((upper, axis) => upper - min[axis])
}

function near(actual, expected) {
  assert.ok(Math.abs(actual - expected) < 0.005, `${actual} mm differs from ${expected} mm`)
}

test('centimeters and inches produce the same full-scale cut paths', () => {
  const draftFrom = (unit) => draftShorts(normalizeMeasurements(Object.fromEntries(Object.entries(sampleMeasurements)
    .map(([key, mm]) => [key, displayMeasurement(mm, unit)])), unit), defaults)
  assert.equal(draftFrom('cm').svg, draftFrom('in').svg)
})

test('the three Shale pieces preserve cut quantities, grainlines and the waistband fold', () => {
  const { pieces, svg } = sample()
  assert.deepEqual(pieces.map(({ id, quantity, mirrored, cutOnFold }) => [id, quantity, mirrored, Boolean(cutOnFold)]), [
    ['front', 2, true, false], ['back', 2, true, false], ['waistband', 1, false, true],
  ])
  for (const { grainline: [start, end], fold } of pieces) {
    assert.notDeepEqual(start, end)
    assert.ok(fold?.length)
  }
  assert.match(svg, /<svg[^>]+width="(\d+)mm" height="(\d+)mm" viewBox="0 0 \1 \2"/)
  assert.match(svg, /<rect[^>]+width="100" height="100"/)
  for (const preview of [fullPatternSVG(pieces, false), ...pieces.map(previewSVG)]) {
    const opening = preview.slice(0, preview.indexOf('>'))
    assert.doesNotMatch(opening, / width=| height=/)
    assert.match(opening, /preserveAspectRatio="xMidYMid meet"/)
  }
})

test('longer inseams move both hems and ease widens the pattern', () => {
  const standard = sample()
  const longer = draftShorts(sampleMeasurements, { ...defaults, inseam: 60 })
  const moreEase = draftShorts(sampleMeasurements, { ...defaults, ease: 15 })
  for (let i = 0; i < 2; i++) {
    assert.ok(pieceBounds(longer.pieces[i]).maxY > pieceBounds(standard.pieces[i]).maxY + 30)
    const a = pieceBounds(standard.pieces[i])
    const b = pieceBounds(moreEase.pieces[i])
    assert.ok(b.maxX - b.minX > a.maxX - a.minX)
  }
})

test('leg fit and crotch adjustments redraw the cut paths without changing body measurements', () => {
  const measurements = { ...sampleMeasurements }
  const base = draftShorts(measurements, defaults)
  for (const fit of [{ fitLegs: 30 }, { crotchLower: 5 }, { crossSeamEase: 6 }]) {
    const changed = draftShorts(measurements, { ...defaults, ...fit })
    assert.notEqual(changed.svg, base.svg)
    assert.notDeepEqual(changed.pieces[0].outline, base.pieces[0].outline)
  }
  assert.deepEqual(measurements, sampleMeasurements)
})

test('an adaptive cubic stays within 0.25 mm of its tracing polyline', () => {
  const p = (x, y) => ({ x, y })
  const polyline = flattenOutline([
    { type: 'move', to: p(0, 0) }, { type: 'curve', cp1: p(0, 150), cp2: p(160, 140), to: p(155, 0) },
    { type: 'line', to: p(0, -25) }, { type: 'close' },
  ])
  for (let step = 0; step <= 1000; step++) {
    const t = step / 1000
    const s = 1 - t
    const point = p(3 * s * t * t * 160 + t ** 3 * 155, 3 * s * s * t * 150 + 3 * s * t * t * 140)
    const distance = Math.min(...polyline.slice(1).map((end, i) => distanceToSegment(point, polyline[i], end)))
    assert.ok(distance <= 0.25)
  }
})

test('a small piece prints as one hollow frame and oversized pieces use connected segments', () => {
  const outline = [{ type: 'move', to: { x: 0, y: 0 } }, { type: 'line', to: { x: 100, y: 0 } },
    { type: 'line', to: { x: 100, y: 75 } }, { type: 'line', to: { x: 0, y: 75 } }, { type: 'close' }]
  const whole = buildFrame({ outline, notches: [] })
  assert.equal(whole.segments.length, 1)
  assert.equal(whole.segments[0].region.holes.length, 1)
  stlDimensions(exportSegment(whole.segments[0])).forEach((dimension, axis) => near(dimension, [100, 75, FRAME_HEIGHT][axis]))
  const draft = draftShorts(sampleMeasurements, { inseam: 75, ease: 20 })
  for (const piece of draft.pieces) {
    const frame = buildFrame(piece)
    assert.ok(frame.segments.length > 1)
    const ids = new Set(frame.segments.map(({ id }) => id))
    assert.ok(frame.joints.every(({ tabId, socketId }) => tabId !== socketId && ids.has(tabId) && ids.has(socketId)))
    assert.deepEqual(new Set(frame.joints.flatMap(({ tabId, socketId }) => [tabId, socketId])), ids)
    const frameBounds = pointBounds(frame.segments.flatMap(({ region }) => region.outer.map(fromInt)))
    const cutBounds = pieceBounds(piece)
    for (const axis of Object.keys(frameBounds)) assert.ok(Math.abs(frameBounds[axis] - cutBounds[axis]) < 0.002)
    for (const segment of frame.segments) {
      const [x, y, z] = stlDimensions(exportSegment(segment))
      assert.ok(x <= PRINT_LIMIT + 0.005 && y <= PRINT_LIMIT + 0.005)
      near(z, FRAME_HEIGHT)
    }
  }
})

function stlFaces(bytes) {
  const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  return Array.from({ length: data.getUint32(80, true) }, (_, face) => [0, 1, 2].map((corner) =>
    [0, 1, 2].map((axis) => data.getFloat32(96 + 50 * face + 12 * corner + 4 * axis, true))))
}

function coversAtBase(faces, segment, { x, y }) {
  const bounds = pointBounds(segment.region.outer.map(fromInt))
  const point = [x - bounds.minX, bounds.maxY - y]
  return faces.some((triangle) => {
    if (!triangle.every((v) => v[2] === 0)) return false
    const sides = triangle.map(([ax, ay], i) => {
      const [bx, by] = triangle[(i + 1) % 3]
      return (bx - ax) * (point[1] - ay) - (by - ay) * (point[0] - ax)
    })
    return sides.every((side) => side >= 0) || sides.every((side) => side <= 0)
  })
}

function verifyJoint(joint, segments, facesById) {
  const { tabId, socketId, tongue } = joint
  const point = {
    x: tongue.reduce((sum, vertex) => sum + fromInt(vertex).x, 0) / tongue.length,
    y: tongue.reduce((sum, vertex) => sum + fromInt(vertex).y, 0) / tongue.length,
  }
  const tab = segments.find(({ id }) => id === tabId)
  const socket = segments.find(({ id }) => id === socketId)
  assert.ok(coversAtBase(facesById.get(tabId), tab, point), `Tab ${tabId} must occupy the tongue.`)
  assert.ok(!coversAtBase(facesById.get(socketId), socket, point), `Socket ${socketId} needs room for the tongue.`)
}

function verifyEngravedMesh(faces) {
  assert.ok(faces.some((triangle) => triangle.every((point) => Math.abs(point[2] - (FRAME_HEIGHT - ENGRAVING_DEPTH)) < 0.005)))
  verifyWatertightMesh(faces)
}

function verifyWatertightMesh(faces) {
  const edges = new Map()
  for (const triangle of faces) {
    const keys = triangle.map((point) => point.join(','))
    assert.equal(new Set(keys).size, 3)
    for (const [index, point] of keys.entries()) {
      const key = [point, keys[(index + 1) % 3]].sort().join(':')
      edges.set(key, (edges.get(key) ?? 0) + 1)
    }
  }
  assert.ok([...edges.values()].every((count) => count === 2), 'Every mesh edge belongs to two triangles.')
}

function modelBounds(model, transform) {
  const vertices = [...model.matchAll(/<vertex x="([^"]+)" y="([^"]+)" z="([^"]+)"\/>/g)]
  assert.ok(vertices.length > 3)
  return pointBounds(vertices.map(([, x, y, z]) => ({
    x: x * transform[0] + y * transform[3] + z * transform[6] + transform[9],
    y: x * transform[1] + y * transform[4] + z * transform[7] + transform[10],
  })))
}

function verifyPlateLayouts(files, count) {
  const plates = Object.keys(files).filter((name) => name.startsWith('plates/'))
  assert.equal(plates.length, count)
  const names = []
  for (const plate of plates) {
    const model = strFromU8(unzipSync(files[plate])['3D/3dmodel.model'])
    assert.match(model, /unit="millimeter"/)
    const parts = new Map([...model.matchAll(/<object id="(\d+)" name="([^"]+)"[^>]*>(.*?)<\/object>/g)].map((match) => [match[1], match]))
    const build = [...model.matchAll(/<item objectid="(\d+)" transform="([^"]+)"/g)]
    assert.equal(build.length, parts.size)
    const positions = build.map(([, id, matrix]) => {
      const [, , name, mesh] = parts.get(id)
      names.push(`${name}.stl`)
      return modelBounds(mesh, matrix.split(' ').map(Number))
    })
    for (const [i, box] of positions.entries()) {
      assert.ok(box.minX >= P1S_PRINT_AREA.x - 0.001 && box.minY >= P1S_PRINT_AREA.y - 0.001)
      assert.ok(box.maxX <= P1S_PRINT_AREA.x + P1S_PRINT_AREA.width && box.maxY <= P1S_PRINT_AREA.y + P1S_PRINT_AREA.height)
      for (const other of positions.slice(i + 1)) {
        const gap = Math.max(other.minX - box.maxX, box.minX - other.maxX, other.minY - box.maxY, box.minY - other.maxY)
        assert.ok(gap >= PLATE_SPACING - 0.001)
      }
    }
  }
  assert.deepEqual(names.sort(), Object.keys(files).filter((name) => name.endsWith('.stl')).sort())
}

test('the ZIP contains watertight engraved models, real tabs and sockets, and arranged plate layouts', async () => {
  const items = sample().pieces.map((piece) => ({ piece, frame: buildFrame(piece) }))
  const result = await exportFrames(items, 'Shale shorts', async (svg) => {
    assert.match(svg, /Lower each tab into its matching socket/)
    return Uint8Array.of(137, 80, 78, 71)
  })
  assert.equal(result.errors.size, 0)
  assert.deepEqual(result.warnings, [])
  const files = unzipSync(result.zip)
  for (const { piece, frame } of items) {
    assert.match(strFromU8(files[`${piece.id}-assembly.svg`]), /tab → .* socket/)
    assert.ok(files[`${piece.id}-assembly.png`])
    const facesById = new Map(frame.segments.map((segment) => {
      const stl = files[`${segmentLabel(piece.id, segment.id)}.stl`]
      const [x, y, z] = stlDimensions(stl)
      assert.ok(x <= PRINT_LIMIT + 0.005 && y <= PRINT_LIMIT + 0.005)
      near(z, FRAME_HEIGHT)
      const faces = stlFaces(stl)
      verifyEngravedMesh(faces)
      return [segment.id, faces]
    }))
    for (const joint of frame.joints) verifyJoint(joint, frame.segments, facesById)
  }
  verifyPlateLayouts(files, result.plateCount)
  assert.match(strFromU8(files['assembly.txt']), /F\d\d tab → F\d\d socket/)
})

test('sharp turns get short links clear of notches and pack the shorts on fewer plates', async () => {
  const outline = readSVGPath('M0 0h340v290h-340z', [], 1, 1)
  const notch = { x: 23, y: 0 }
  const box = { outline, notches: [notch] }
  const frame = splitFrameTurns(buildFrame(box), box, 0.2)
  for (const corner of flattenOutline(outline)) {
    const segment = frame.segments.find(({ region }) => region.outer.map(fromInt).some(({ x, y }) => Math.hypot(x - corner.x, y - corner.y) < 0.002))
    assert.ok(segment)
    const { width, height } = segmentDimensions(segment)
    assert.ok(width < 50 && height < 50)
  }
  assert.ok(frame.joints.every(({ at }) => Math.hypot(at.x - notch.x, at.y - notch.y) >= 11))

  const grid = sample().pieces.map((piece) => ({ piece, frame: buildFrame(piece) }))
  const baseline = await exportFrames(grid)
  const compact = compactFrameLayout(grid, DEFAULT_JOINT_FIT)
  const packed = await exportFrames(compact)
  const platesFirst = compactFrameLayout(grid, DEFAULT_JOINT_FIT, 'plates')
  const packedPlatesFirst = await exportFrames(platesFirst)
  const countLinks = (items) => items.reduce((sum, { frame }) => sum + frame.segments.length, 0)
  assert.equal(packed.errors.size, 0)
  assert.equal(packedPlatesFirst.errors.size, 0)
  assert.equal(packed.plateCount, 3)
  assert.equal(packedPlatesFirst.plateCount, 2)
  assert.ok(packed.plateCount < baseline.plateCount)
  assert.ok(countLinks(compact) < countLinks(platesFirst))
  assert.ok(countLinks(platesFirst) < countLinks(grid.map(({ piece, frame }) => ({ frame: splitFrameTurns(frame, piece, DEFAULT_JOINT_FIT) }))))
  const files = unzipSync(packed.zip)
  verifyPlateLayouts(files, packed.plateCount)
  verifyPlateLayouts(unzipSync(packedPlatesFirst.zip), packedPlatesFirst.plateCount)
  for (const { piece, frame } of compact) {
    const facesById = new Map(frame.segments.map((segment) => {
      const mesh = files[`${segmentLabel(piece.id, segment.id)}.stl`]
      const [x, y, z] = stlDimensions(mesh)
      assert.ok(x <= PRINT_LIMIT + 0.005 && y <= PRINT_LIMIT + 0.005)
      near(z, FRAME_HEIGHT)
      const faces = stlFaces(mesh)
      verifyWatertightMesh(faces)
      return [segment.id, faces]
    }))
    for (const joint of frame.joints) verifyJoint(joint, frame.segments, facesById)
  }
})

test('an invalid mesh is reported by piece and valid pieces are still downloadable', async () => {
  const [front, back] = sample().pieces
  const good = { piece: front, frame: buildFrame(front) }
  const emptyRegion = { outer: [], holes: [] }
  const bad = { piece: back, frame: { segments: [{ id: 1, region: emptyRegion }], joints: [] } }
  const result = await exportFrames([good, bad])
  assert.deepEqual([...result.errors.keys()], ['back'])
  const files = Object.keys(unzipSync(result.zip))
  assert.ok(files.includes('F01.stl'))
  assert.ok(files.every((name) => !name.startsWith('back-')))
})

test('joint samples test four fits on one plate with side interference and nose clearance', () => {
  const files = unzipSync(exportJointTests())
  assert.equal(Object.keys(files).filter((file) => file.endsWith('.stl')).length, 8)
  verifyPlateLayouts(files, 1)
  for (const [index, clearance] of JOINT_TEST_FITS.entries()) {
    const { segments, joints } = buildJointCoupon(clearance)
    assert.equal(segments.length, 2)
    assert.equal(joints.length, 1)
    const { minX, maxX } = pointBounds(segments.flatMap(({ region }) => region.outer.map(fromInt)))
    assert.equal(maxX - minX, 100)
    const joint = joints[0]
    const facesById = new Map([['A', joint.tabId], ['B', joint.socketId]].map(([side, id]) => {
      const stl = files[`${index + 1}${side}.stl`]
      near(stlDimensions(stl)[2], FRAME_HEIGHT)
      const faces = stlFaces(stl)
      verifyEngravedMesh(faces)
      return [id, faces]
    }))
    verifyJoint(joint, segments, facesById)
    const tipX = Math.max(...joint.tongue.map((vertex) => fromInt(vertex).x))
    const tip = joint.tongue.map(fromInt).filter(({ x }) => x === tipX)
    const y = (Math.min(...tip.map((p) => p.y)) + Math.max(...tip.map((p) => p.y))) / 2
    const socket = segments.find(({ id }) => id === joint.socketId)
    const socketFaces = facesById.get(joint.socketId)
    const noseGap = clearance < 0 ? 0.08 : clearance
    assert.ok(!coversAtBase(socketFaces, socket, { x: tipX + noseGap - 0.005, y }))
    assert.ok(coversAtBase(socketFaces, socket, { x: tipX + noseGap + 0.005, y }))
    const midX = (tipX + joint.at.x) / 2
    const midY = (y + joint.at.y) / 2
    for (const side of [-1, 1]) {
      const testPoint = { x: midX, y: midY + side * (2.7 - 0.02) }
      assert.equal(coversAtBase(socketFaces, socket, testPoint), clearance < 0)
    }
  }
})

test('bad measurements and a self-crossing cut outline produce useful errors', () => {
  assert.throws(() => normalizeMeasurements({ ...sampleMeasurements, waist: '' }, 'cm'), /positive/)
  assert.throws(() => draftShorts({ ...sampleMeasurements, crossSeamFront: sampleMeasurements.crossSeam + 1 }, defaults), /front cross seam/i)
  const outline = [{ type: 'move', to: { x: 0, y: 0 } }, { type: 'line', to: { x: 100, y: 100 } },
    { type: 'line', to: { x: 100, y: 0 } }, { type: 'line', to: { x: 0, y: 100 } }, { type: 'close' }]
  assert.throws(() => buildFrame({ outline, notches: [] }), /crosses itself/)
})
