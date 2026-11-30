import './style.css'
import { designBase, editorMeasurementsKey, IMPORTED_STORAGE_KEY, readBrowserEdit } from './browser-designs.ts'
import {
  allMeasurementKeys, apronLengthRange, apronMeasurementKeys, designRanges, displayMeasurement, draftApron,
  draftShorts, isValidMeasurement, measurementKeys, sampleMeasurements, toMillimeters,
} from './draft.ts'
import type { Draft, Measurements, Unit } from './draft.ts'
import { chooseDriveShorts, connectDrive, createDriveShorts, disconnectDrive, driveConfigured, driveConnected, findDriveShorts, prepareDrive, readDriveShorts, saveDriveShorts } from './drive.ts'
import type { DriveShorts } from './drive.ts'
import { assemblyPNG, assemblySVG, cutInstructions, escapeXML, fullPatternSVG, patternThumbnail, pieceBounds, previewSVG } from './drawing.ts'
import { compactFrameLayout, exportFrames, exportJointTests } from './export.ts'
import type { PieceFrame } from './export.ts'
import { buildFrame, JOINT_CLEARANCES } from './frame.ts'
import { localShorts, matchesLocalShorts } from './local-design.ts'
import { addCadenEstimates, CADEN_ESTIMATES_KEY, LEGACY_STORAGE_KEY, missingMeasurements, readProfileState, STORAGE_KEY } from './profiles.ts'
import type { Profile } from './profiles.ts'
import { draftSloperDesign, importOpenSloperSVG, inspectSloperDesign,
  measurementFile, OPEN_SLOPER_DESIGN, OPEN_SLOPER_EXAMPLES, profileKeyForMeasurement, readImportedPatterns,
  refreshLocalShorts, sloperFitControls } from './opensloper.ts'
import type { ImportedPattern } from './opensloper.ts'

const labels: Record<string, string> = {
  waist: 'Waist', hips: 'Hips', seat: 'Seat', seatBack: 'Seat back', upperLeg: 'Upper leg', knee: 'Knee',
  waistToHips: 'Waist to hips', waistToSeat: 'Waist to seat', waistToUpperLeg: 'Waist to upper leg', waistToKnee: 'Waist to knee',
  crotchDepth: 'Crotch depth', crossSeam: 'Cross seam', crossSeamFront: 'Front cross seam', chest: 'Chest', hpsToWaistBack: 'Shoulder point to back waist',
}
type FitControl = {
  id: string; label: string; hint?: string; min: number; max: number; initial: number; step: number
  unit?: 'length'; authoredMm?: number
}
function percentageControl(id: string, label: string, { min, max, pct }: { min: number; max: number; pct: number }, hint?: string): FitControl {
  return { id, label, min, max, initial: pct, step: 0.5, hint }
}
type Project = {
  id: string; title: string; category: string; description: string; guide: string; required: string[]; columns: number
  options: FitControl[]
  draft?: (measurements: Measurements, values: Record<string, number>) => Draft
  imported?: ImportedPattern
}
const builtInProjects: Project[] = [
  {
    id: 'shale', title: 'Shale shorts', category: 'Shorts', description: 'Elastic-waist shorts with separate front and back legs.',
    guide: 'https://freesewing.eu/docs/designs/shale/instructions/', required: measurementKeys, columns: 2,
    options: [
      percentageControl('inseam', 'Inseam target', designRanges.inseam),
      percentageControl('ease', 'Seat ease', designRanges.ease, 'Increase for more room around the seat.'),
      percentageControl('fitLegs', 'Leg fit', designRanges.fitLegs, 'Lower for a wider leg. Raise for a more fitted leg.'),
      percentageControl('crossSeamEase', 'Crotch seam ease', designRanges.crossSeamEase, 'Adds room through the crotch curve.'),
      percentageControl('crotchLower', 'Crotch drop', designRanges.crotchLower, 'Lowers the crotch for more vertical room.'),
    ],
    draft: (measurements, { inseam, ease, fitLegs, crossSeamEase, crotchLower }) => draftShorts(measurements, { inseam, ease, fitLegs, crossSeamEase, crotchLower }),
  },
  {
    id: 'albert', title: 'Albert apron', category: 'Apron', description: 'A bib apron with a front pocket and fabric straps.',
    guide: 'https://freesewing.eu/docs/designs/albert/instructions/', required: apronMeasurementKeys, columns: 3,
    options: [percentageControl('length', 'Length adjustment', apronLengthRange)],
    draft: (measurements: Measurements, values: Record<string, number>) => draftApron(measurements, values.length),
  },
]
type FrameResult = Partial<Pick<Awaited<ReturnType<typeof exportFrames>>, 'zip' | 'plateCount' | 'engravings'>> & {
  items: PieceFrame[]
  errors: Map<string, string>
}

function element<T extends HTMLElement = HTMLElement>(id: string): T {
  return document.getElementById(id) as T
}

const clearance = element<HTMLSelectElement>('clearance')
const plateLayout = element<HTMLSelectElement>('plate-layout')
const profileDialog = element<HTMLDialogElement>('profile-dialog')
const profileForm = element<HTMLFormElement>('profile-form')
const profileName = element<HTMLInputElement>('profile-name')
const svgButton = element<HTMLButtonElement>('download-svg')
const stlButton = element<HTMLButtonElement>('download-stl')
const canvas = element('canvas')
const pieceTabs = element('pieces')
const fitOptions = element('fit-options')
const importDialog = element<HTMLDialogElement>('import-dialog')
const importName = element<HTMLInputElement>('import-name')
const importFile = element<HTMLInputElement>('import-file')
const saveImport = element<HTMLButtonElement>('save-import')
const driveEditorDialog = element<HTMLDialogElement>('drive-editor-dialog')
const driveEditor = element<HTMLIFrameElement>('drive-editor')
clearance.innerHTML = JOINT_CLEARANCES.map((value) => `<option value="${value}" ${value === .2 ? 'selected' : ''}>${value.toFixed(2)} mm</option>`).join('')

const hostedBuild = import.meta.env.MODE === 'hosted'
element('privacy-link').hidden = !hostedBuild
let state = readProfileState(null, hostedBuild)
let importedPatterns: ImportedPattern[] = []
let importedProject: ImportedPattern | undefined
const FIT_STORAGE_KEY = 'dfab.fit.v1'
const browserEditor = ['http:', 'https:'].includes(location.protocol) && isSecureContext && 'indexedDB' in window
const localWorkbench = !hostedBuild && ['http:', 'https:'].includes(location.protocol) && ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname)
let savedFit: Record<string, Record<string, number>> = {}
let project: Project | undefined
let draftingOptions: Record<string, number> = {}
let draft: Draft | undefined
let editingProfile: Profile | undefined
let editingUnit: Unit = 'in'
let view: 'pattern' | 'assembly' = 'pattern'
let selectedPiece = 'all'
let frames: FrameResult | undefined
let busy = false
let revision = 0
let draftTimer: number | undefined
let pendingSloperDraft: AbortController | undefined
let pendingDesign: AbortController | undefined
let designLoadError = ''
let driveFile: DriveShorts | undefined
let driveEditorFile: DriveShorts | undefined
let driveBusy = false
let driveSaving = false
let driveReady = false
let driveStatus = ''
let driveError = false

function status(id: string, message: string, error = false) {
  const container = element(id)
  container.textContent = message
  container.hidden = !message
  container.classList.toggle('error', error)
}

function renderDriveControls(enabled: boolean) {
  element('drive-controls').hidden = !enabled
  if (!enabled) return
  if (!driveReady && !driveBusy && !driveStatus) {
    void runDriveAction(async () => { await prepareDrive(); driveReady = true })
    return
  }
  const connected = driveConnected()
  const connect = element<HTMLButtonElement>('connect-drive')
  connect.textContent = driveFile && connected ? 'Reload from Drive' : 'Connect Google Drive'
  connect.hidden = connected && !driveFile
  connect.disabled = driveBusy
  const choose = element<HTMLButtonElement>('choose-drive')
  const create = element<HTMLButtonElement>('create-drive')
  choose.hidden = create.hidden = !connected || Boolean(driveFile)
  choose.disabled = create.disabled = driveBusy
  element('disconnect-drive').hidden = driveBusy || !(connected || driveFile)
  status('drive-status', driveStatus || (driveFile ? 'Patterns sync to Drive. Your fit profile stays in this browser.' : ''), driveError)
}

async function runDriveAction(action: () => Promise<void>) {
  if (driveBusy) return
  driveBusy = true
  driveError = false
  driveStatus = 'Connecting to Google Drive…'
  renderDriveControls(true)
  try {
    await action()
    if (driveStatus === 'Connecting to Google Drive…') driveStatus = ''
  } catch (error) {
    driveError = true
    driveStatus = error instanceof Error ? error.message : 'Google Drive could not be reached.'
  } finally {
    driveBusy = false
    renderProfiles()
  }
}

function releaseDriveEditor() {
  if (driveSaving) return false
  if (driveEditor.contentDocument?.body?.dataset.modified === 'true' && !window.confirm('Discard the unsaved edits in OpenSloper?')) return false
  driveEditor.removeAttribute('src')
  driveEditorFile = undefined
  return true
}

element('connect-drive').addEventListener('click', () => {
  if (driveConnected() && driveFile && !releaseDriveEditor()) return
  void runDriveAction(async () => {
    if (!driveReady) {
      await prepareDrive()
      driveReady = true
      driveStatus = 'Google Drive is ready. Click Connect Google Drive.'
      return
    }
    if (!driveConnected()) await connectDrive()
    driveFile = driveFile ? await readDriveShorts(driveFile.id) : await findDriveShorts()
    if (driveFile) openRoute()
    else driveStatus = 'Choose an existing DFAB Shorts file or save a copy to My Drive.'
  })
})

element('choose-drive').addEventListener('click', () => {
  void runDriveAction(async () => {
    driveFile = await chooseDriveShorts()
    if (driveFile) openRoute()
    else driveStatus = 'Choose an existing DFAB Shorts file or save a copy to My Drive.'
  })
})

element('create-drive').addEventListener('click', () => {
  const source = project?.imported?.design?.source
  if (!source) return
  void runDriveAction(async () => {
    driveFile = await createDriveShorts(source)
    openRoute()
  })
})

element('disconnect-drive').addEventListener('click', () => {
  if (!releaseDriveEditor()) return
  disconnectDrive()
  driveFile = undefined
  driveStatus = ''
  driveError = false
  openRoute()
})

element('sewing-guide').addEventListener('click', (event) => {
  const guide = event.currentTarget as HTMLAnchorElement
  if (new URL(guide.href).searchParams.get('storage') !== 'drive') return
  event.preventDefault()
  if (!driveFile) return
  if (!driveConnected()) {
    driveStatus = 'Reconnect Google Drive to edit this file.'
    renderProfiles()
    return
  }
  if (driveEditor.src !== guide.href || driveEditorFile?.revision !== driveFile.revision) {
    if (!releaseDriveEditor()) return
    driveEditorFile = driveFile
    driveEditor.src = guide.href
  }
  element('reconnect-drive').hidden = true
  status('drive-editor-status', '')
  if (!driveEditorDialog.open) driveEditorDialog.showModal()
})

element('close-drive-editor').addEventListener('click', () => driveEditorDialog.close())
element('reconnect-drive').addEventListener('click', async () => {
  const button = element<HTMLButtonElement>('reconnect-drive')
  button.disabled = true
  try {
    await connectDrive()
    button.hidden = true
    status('drive-editor-status', 'Reconnected. Try Save again.')
  } catch (error) {
    status('drive-editor-status', error instanceof Error ? error.message : 'Could not reconnect to Drive.', true)
  } finally {
    button.disabled = false
  }
})

window.addEventListener('message', async (event) => {
  const editorWindow = driveEditor.contentWindow
  if (event.origin !== location.origin || event.source !== editorWindow || !editorWindow || !driveEditorDialog.open) return
  const { action, requestId, source } = event.data ?? {}
  if (!['dfab-drive-open', 'dfab-drive-save'].includes(action) || typeof requestId !== 'string') return
  const reply = (data: { filename?: string; source?: string; error?: string } = {}) =>
    editorWindow.postMessage({ action: 'dfab-drive-response', requestId, ...data }, location.origin)
  const current = driveEditorFile
  if (!current) return reply({ error: 'Connect Drive and reopen Shorts from DFAB.' })
  if (action === 'dfab-drive-open') return reply({ filename: current.filename, source: current.source })
  if (driveSaving || typeof source !== 'string') return reply({ error: 'The editor is already saving or did not prepare the file.' })
  driveSaving = true
  try {
    const saved = await saveDriveShorts(current, source)
    driveEditorFile = saved
    driveFile = saved
    reply()
    openRoute()
  } catch (error) {
    element('reconnect-drive').hidden = driveConnected()
    reply({ error: error instanceof Error ? error.message : 'Could not save to Drive. Use Save as to keep a copy.' })
  } finally {
    driveSaving = false
  }
})

const storageWarning = 'Browser storage is unavailable or full. Changes will last for this session.'
declare const __DFAB_LOCAL_ESTIMATES__: Record<string, number> | undefined
const starterEstimates = __DFAB_LOCAL_ESTIMATES__
let seedCadenEstimates = Boolean(starterEstimates) && (localWorkbench || location.protocol === 'file:')
try {
  const stored = localStorage.getItem(STORAGE_KEY)
  const legacy = stored === null ? localStorage.getItem(LEGACY_STORAGE_KEY) : null
  state = readProfileState(stored ?? legacy, hostedBuild)
  if (legacy !== null) state.unit = 'in'
  seedCadenEstimates = seedCadenEstimates && !localStorage.getItem(CADEN_ESTIMATES_KEY)
  if (seedCadenEstimates && starterEstimates) {
    state = addCadenEstimates(state, starterEstimates)
    seedCadenEstimates = false
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state))
    localStorage.setItem(CADEN_ESTIMATES_KEY, '1')
  } else if (legacy !== null) {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state))
  }
  importedPatterns = readImportedPatterns(localStorage.getItem(IMPORTED_STORAGE_KEY))
  const fit = JSON.parse(localStorage.getItem(FIT_STORAGE_KEY) ?? '{}')
  if (fit && typeof fit === 'object' && !Array.isArray(fit)) savedFit = fit
} catch {
  if (seedCadenEstimates && starterEstimates) state = addCadenEstimates(state, starterEstimates)
  status('storage-status', storageWarning, true)
}

const emptyProfile: Profile = { id: '', name: '', measurements: {} }
const selectedProfile = () => state.profiles.find(({ id }) => id === state.selectedId) ?? state.profiles[0] ?? emptyProfile
const fitKey = () => `${project?.id}/${selectedProfile().id}`
const fileStem = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'pattern'
function importedProjectDetails(item: ImportedPattern): Project {
  return {
    id: item.id, title: item.linkedLocalDesign ? localShorts.title : item.title, category: 'Imported pattern',
    description: item.design ? 'OpenSloper design drafted from your profile.' : 'Full-scale SVG from OpenSloper.',
    guide: OPEN_SLOPER_DESIGN,
    required: [...new Set(item.design?.measurementKeys.flatMap((key) => profileKeyForMeasurement(key) ?? []) ?? [])],
    columns: 2, options: sloperFitControls(item.design), imported: item,
  }
}

function projects(): Project[] {
  return [...builtInProjects, ...importedPatterns.map(importedProjectDetails)]
}
function piecesFor(item: ImportedPattern | undefined, profileId: string) {
  return item && Object.hasOwn(item.piecesByProfile, profileId) ? item.piecesByProfile[profileId] : undefined
}

function unsupportedMeasurements(item?: ImportedPattern) {
  return item?.design?.measurementKeys.filter((key) => !profileKeyForMeasurement(key)) ?? []
}

function saveLocal(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value))
  } catch {
    status('storage-status', storageWarning, true)
  }
}
function saveState() {
  saveLocal(STORAGE_KEY, state)
}

function saveImportedPattern(updated: ImportedPattern, replacing: boolean) {
  importedPatterns = replacing ? importedPatterns.map((item) => item.id === updated.id ? updated : item) : [...importedPatterns, updated]
  saveLocal(IMPORTED_STORAGE_KEY, importedPatterns)
}

function readiness(missing: number): string {
  if (!missing) return 'Ready to draft'
  return `${missing} measurement${missing === 1 ? '' : 's'} needed`
}

const library = element('project-library')
const thumbnailDrafts = Object.fromEntries(builtInProjects.map((item) => [
  item.id, item.draft!(sampleMeasurements, Object.fromEntries(item.options.map(({ id, initial }) => [id, initial]))).pieces,
]))
function renderLibrary() {
  const current = selectedProfile()
  const projectCard = (item: Project) => {
    const card = document.createElement('article')
    card.className = 'project-card card'
    const imported = piecesFor(item.imported, current.id)
    const pieces = item.imported ? imported ?? Object.values(item.imported.piecesByProfile)[0] : thumbnailDrafts[item.id]
    const missing = missingMeasurements(current, item.required).length + unsupportedMeasurements(item.imported).length
    const fixed = item.imported && !item.imported.design
    const ready = fixed ? Boolean(imported) : missing === 0
    const progress = fixed ? (ready ? 'SVG ready' : 'SVG needed') : readiness(missing)
    const title = escapeXML(item.title)
    card.innerHTML = `<div class="project-art">${pieces ? patternThumbnail(pieces.slice(0, 2)) : ''}</div>
    <div class="project-content"><div class="project-card-meta"><span>${item.category}</span><span id="status-${item.id}" class="readiness"></span></div>
      <h2>${title}</h2><p>${item.description}</p><a class="button secondary project-button" href="#project/${item.id}" aria-label="Open ${title}">Open project</a></div>`
    const indicator = card.querySelector('.readiness')!
    indicator.textContent = progress
    indicator.classList.toggle('ready', ready)
    return card
  }
  library.replaceChildren(...(hostedBuild ? importedPatterns.map(importedProjectDetails) : projects()).map(projectCard))
  element('library-empty').hidden = !hostedBuild || importedPatterns.length > 0
  element('template-library').hidden = !hostedBuild
  if (hostedBuild) element('template-cards').replaceChildren(...builtInProjects.map(projectCard))
}

function renderProfiles() {
  const current = selectedProfile()
  for (const picker of document.querySelectorAll<HTMLSelectElement>('[data-profile-picker]')) {
    picker.replaceChildren(...state.profiles.map(({ id, name }) => new Option(name, id)))
    if (!current.id) picker.append(new Option('No saved profiles', ''))
    picker.value = current.id
    picker.disabled = !current.id
  }
  const savedCount = Object.keys(current.measurements).length
  const estimateCount = current.estimates?.length ?? 0
  const measurementSummary = `${savedCount} body measurement${savedCount === 1 ? '' : 's'} saved`
  element('home-profile-note').textContent = !current.id ? 'Add a person to save their body measurements.' :
    estimateCount ? `${measurementSummary} · ${estimateCount} estimated` : measurementSummary
  for (const edit of document.querySelectorAll<HTMLButtonElement>('[data-edit-profile]')) edit.hidden = !current.id
  for (const download of document.querySelectorAll<HTMLButtonElement>('[data-export-profile]')) download.disabled = savedCount === 0
  renderLibrary()
  if (project) {
    const missing = missingMeasurements(current, project.required)
    const target = element('requirement-status')
    target.replaceChildren()
    const heading = document.createElement('strong')
    const imported = piecesFor(project.imported, current.id)
    const fixed = project.imported && !project.imported.design
    const unsupported = unsupportedMeasurements(project.imported)
    const totalMissing = missing.length + unsupported.length
    heading.textContent = fixed ? (imported ? 'SVG ready' : 'SVG needed') : readiness(totalMissing)
    target.append(heading)
    target.classList.toggle('ready', fixed ? Boolean(imported) : totalMissing === 0)
    if (fixed || missing.length) {
      const list = document.createElement('p')
      list.textContent = fixed
        ? (imported ? 'To change the fit, redraft in OpenSloper and replace this SVG.' : 'Import a full-scale SVG drafted for this person.')
        : missing.map((key) => labels[key]).join(', ')
      target.append(list)
    }
    if (!fixed && project.required.some((key) => current.estimates?.includes(key))) {
      const message = document.createElement('p')
      message.textContent = 'This draft uses estimated measurements. Update them in your profile when you measure.'
      target.append(message)
    }
    if (unsupported.length) {
      const message = document.createElement('p')
      message.textContent = `This design uses measurement keys outside DFAB profiles: ${unsupported.join(', ')}.`
      target.append(message)
    }
    element('design-actions').hidden = !project.imported
    element('download-design').hidden = !project.imported?.design
    const button = element<HTMLButtonElement>('import-for-profile')
    const linked = project.imported?.linkedLocalDesign === true
    const linkButton = element<HTMLButtonElement>('link-local-design')
    const source = project.imported?.design?.source
    const offeredDrive = Boolean(browserEditor && driveConfigured && source && matchesLocalShorts(source))
    const usesDrive = Boolean(offeredDrive && driveFile)
    renderDriveControls(offeredDrive)
    linkButton.hidden = usesDrive || (!linked && !(localWorkbench && source && matchesLocalShorts(source)))
    linkButton.disabled = Boolean(pendingDesign)
    linkButton.textContent = linked ? 'Unlink local file' : 'Link local file'
    button.hidden = linked || usesDrive
    button.textContent = project.imported?.design ? 'Replace design' : imported ? 'Replace SVG' : 'Import SVG'
    const editorStorage = usesDrive ? 'drive' : linked ? (localWorkbench ? 'file' : '') : (browserEditor && source ? 'browser' : '')
    status('local-design-status', pendingDesign ? 'Reading the design…' : designLoadError ||
      (editorStorage === 'drive' ? 'OpenSloper saves this design to your private Drive.' :
        editorStorage === 'file' ? 'Edit in OpenSloper, save, then refresh DFAB.' :
        editorStorage === 'browser' ? 'OpenSloper saves edits in this browser. Refresh DFAB after saving.' : ''), Boolean(designLoadError))
    const guide = element<HTMLAnchorElement>('sewing-guide')
    if (editorStorage && !designLoadError) {
      const params = new URLSearchParams({ project: project.id, profile: current.id, storage: editorStorage })
      guide.href = `.${localShorts.editor}index.html?${params}`
      guide.textContent = 'Edit in OpenSloper'
      const required = project.imported?.design?.measurementKeys
      if (current.id) saveLocal(editorMeasurementsKey(current.id), required?.length ? measurementFile(current, required) : measurementFile(current))
    } else {
      guide.href = project.guide
      guide.textContent = project.imported ? 'OpenSloper Design' : 'Sewing instructions'
    }
    fitOptions.hidden = totalMissing > 0 || project.options.length === 0 || Boolean(pendingDesign)
  }
}

function updateOptionLabels() {
  for (const { id, unit, authoredMm } of project?.options ?? []) {
    const value = draftingOptions[id]
    let label = `${id === 'length' && value > 0 ? '+' : ''}${value}%`
    if (unit === 'length') {
      const length = Number(displayMeasurement(value + (authoredMm ?? 0), state.unit).toFixed(2))
      label = `${authoredMm === undefined && length > 0 ? '+' : ''}${length} ${state.unit}`
    } else if (id === 'inseam') {
      const target = selectedProfile().measurements.waistToUpperLeg * value / 100
      if (target) label = `${displayMeasurement(target, state.unit).toFixed(1)} ${state.unit}`
    }
    element(`value-${id}`).textContent = label
    element(`fit-${id}`).setAttribute('aria-valuetext', label)
  }
}

function invalidateDraftFiles() {
  revision++
  frames = undefined
  busy = false
  status('frame-status', '')
}

function cancelDraftRequest() {
  window.clearTimeout(draftTimer)
  draftTimer = undefined
  pendingSloperDraft?.abort()
  pendingSloperDraft = undefined
}

async function draftForProfile(keepPreview = false) {
  if (pendingDesign) return
  cancelDraftRequest()
  if (!project) return
  const activeProject = project
  invalidateDraftFiles()
  draft = undefined
  status('draft-error', '')
  const current = selectedProfile()
  const imported = piecesFor(project.imported, current.id)
  const design = project.imported?.design
  const missing = missingMeasurements(current, project.required)
  if (design && !missing.length && !unsupportedMeasurements(project.imported).length) {
    const request = new AbortController()
    pendingSloperDraft = request
    if (!keepPreview) renderPreview()
    try {
      const pieces = await draftSloperDesign(design, current, request.signal, { ...draftingOptions })
      if (request.signal.aborted) return
      draft = { pieces, svg: fullPatternSVG(pieces, true, activeProject.title, activeProject.columns) }
    } catch (error) {
      if (request.signal.aborted) return
      status('draft-error', error instanceof Error ? error.message : 'OpenSloper could not draft this design.', true)
    } finally {
      if (pendingSloperDraft === request) pendingSloperDraft = undefined
    }
  } else if (imported && !design) {
    draft = { pieces: imported, svg: fullPatternSVG(imported, true, project.title, project.columns) }
  } else if (project.draft && !missing.length) {
    try {
      draft = project.draft(current.measurements, draftingOptions)
    } catch (error) {
      status('draft-error', error instanceof Error ? error.message : 'Check the profile measurements.', true)
    }
  }
  updateOptionLabels()
  renderPreview()
  if (view === 'assembly') void generateFrames()
}

function loadFitOptions() {
  const saved = savedFit[fitKey()]
  draftingOptions = Object.fromEntries((project?.options ?? []).map(({ id, min, max, initial }) => {
    const value = saved?.[id]
    return [id, typeof value === 'number' && value >= min && value <= max ? value : initial]
  }))
  for (const input of fitOptions.querySelectorAll<HTMLInputElement>('input[data-fit]')) input.value = String(draftingOptions[input.dataset.fit!])
}

function renderFitControls() {
  if (!project) return
  fitOptions.innerHTML = '<h3>Pattern adjustments</h3>' + project.options.map(({ id, label, min, max, step, initial, hint, unit, authoredMm }) => `
    <div class="range-row"><label for="fit-${id}">${label}</label><output id="value-${id}" for="fit-${id}"></output>
      <input id="fit-${id}" data-fit="${id}" type="range" min="${min}" max="${max}" step="${step}" value="${initial}" ${hint ? `aria-describedby="fit-hint-${id}"` : ''} />
      ${hint ? `<small class="fit-hint" id="fit-hint-${id}">${hint}${unit === 'length' && authoredMm === undefined ? ' Zero uses the design’s setting.' : ''}</small>` : ''}</div>`).join('')
  loadFitOptions()
}

async function loadProjectDesign(item: ImportedPattern, storage: 'file' | 'browser' | 'drive') {
  if (!item.design || pendingDesign) return
  const request = new AbortController()
  pendingDesign = request
  designLoadError = ''
  cancelDraftRequest()
  invalidateDraftFiles()
  draft = undefined
  status('draft-error', '')
  renderProfiles()
  renderPreview()
  try {
    if (storage === 'file') {
      const design = await refreshLocalShorts(item.design, request.signal)
      if (request.signal.aborted) return
      if (design !== item.design || !item.linkedLocalDesign || item.title !== localShorts.title) {
        const updated: ImportedPattern = { ...item, title: localShorts.title, design, designVersion: crypto.randomUUID(), linkedLocalDesign: true }
        saveImportedPattern(updated, true)
        project = importedProjectDetails(updated)
        renderFitControls()
      }
    } else if (storage === 'drive' && driveFile) {
      const design = await inspectSloperDesign(driveFile.source, driveFile.filename, request.signal)
      if (request.signal.aborted) return
      project = importedProjectDetails({ ...item, design })
      renderFitControls()
    } else {
      const edit = await readBrowserEdit(item.id, designBase(item))
      if (request.signal.aborted) return
      if (edit && edit.source !== item.design.source) {
        const design = await inspectSloperDesign(edit.source, item.design.filename, request.signal)
        if (request.signal.aborted) return
        project = importedProjectDetails({ ...item, design })
        renderFitControls()
      }
    }
  } catch (error) {
    if (request.signal.aborted) return
    const message = error instanceof Error ? error.message : 'The design could not be loaded.'
    designLoadError = `${message} Using the last loaded design.`
  }
  pendingDesign = undefined
  renderProfiles()
  void draftForProfile()
}

async function offerShorts(open = false) {
  const findShorts = () => importedPatterns.find(({ design }) => design && matchesLocalShorts(design.source))
  const existing = findShorts()
  if (existing) {
    if (open) location.hash = `project/${existing.id}`
    return
  }
  if (!localWorkbench && !open) return
  let design
  let linkedLocalDesign: true | undefined
  if (localWorkbench) {
    try {
      design = await refreshLocalShorts()
      linkedLocalDesign = true
    } catch { /* The starter is available when the linked file is absent. */ }
  }
  if (!design && browserEditor) {
    try {
      const response = await fetch('./elastic-shorts.sloper')
      if (response.ok) {
        const source = await response.text()
        if (matchesLocalShorts(source)) design = await inspectSloperDesign(source, localShorts.filename)
      }
    } catch { /* The template button reports the failure below. */ }
  }
  if (!design) {
    if (open) status('template-status', 'The Shorts template could not be opened. Try again.', true)
    return
  }
  if (findShorts()) return
  const id = `custom-${localShorts.identity}`
  saveImportedPattern({ id, title: localShorts.title, piecesByProfile: {}, design, linkedLocalDesign, designVersion: crypto.randomUUID() }, false)
  if (open) location.hash = `project/${id}`
  if (location.hash === `#project/${id}`) openRoute()
  else renderLibrary()
}

function openRoute(moveFocus = false) {
  if (location.hash === '#print-setup') return
  pendingDesign?.abort()
  pendingDesign = undefined
  designLoadError = ''
  cancelDraftRequest()
  project = projects().find(({ id }) => location.hash === `#project/${id}`)
  element('home').hidden = Boolean(project)
  element('project').hidden = !project
  element('project-nav').setAttribute('aria-current', project ? 'false' : 'page')
  document.title = project ? `${project.title} · DFAB` : 'DFAB · Sewing projects'
  if (!project) {
    invalidateDraftFiles()
    draft = undefined
    renderProfiles()
    if (moveFocus) window.scrollTo(0, 0)
    return
  }
  view = 'pattern'
  selectedPiece = 'all'
  element('project-title').textContent = project.title
  element('project-description').textContent = project.description
  renderFitControls()
  if (project.imported?.design && driveFile && matchesLocalShorts(project.imported.design.source)) void loadProjectDesign(project.imported, 'drive')
  else if (project.imported?.linkedLocalDesign && localWorkbench) void loadProjectDesign(project.imported, 'file')
  else if (project.imported?.design && browserEditor && !project.imported.linkedLocalDesign) void loadProjectDesign(project.imported, 'browser')
  else {
    renderProfiles()
    void draftForProfile()
  }
  if (moveFocus) {
    window.scrollTo(0, 0)
    element('project-title').focus({ preventScroll: true })
  }
}

function renderPreview() {
  if (!project) return
  const piece = draft?.pieces.find((item) => item.id === selectedPiece)
  if (view === 'assembly' && draft && !piece) selectedPiece = draft.pieces[0].id
  svgButton.disabled = !draft
  stlButton.disabled = !draft || busy || Boolean(frames && !frames.zip)
  stlButton.textContent = busy ? 'Building frames…' : 'Download STL ZIP'
  const count = frames?.items.reduce((sum, item) => sum + item.frame.segments.length, 0)
  const plates = frames?.plateCount
  element('frame-description').textContent = count && plates
    ? `${count} segments · ${plates} P1S ${plates === 1 ? 'plate' : 'plates'}`
    : 'Full-scale SVG · P1S tracing frames'
  const drafting = Boolean(pendingDesign || pendingSloperDraft || draftTimer !== undefined)
  canvas.setAttribute('aria-busy', String(busy || drafting))
  for (const button of element('views').querySelectorAll<HTMLButtonElement>('button')) {
    button.disabled = !draft
    button.setAttribute('aria-pressed', String(button.dataset.view === view))
  }
  const options = draft ? [...(view === 'pattern' ? [{ id: 'all', label: 'All pieces' }] : []), ...draft.pieces] : []
  const tabKey = options.map(({ id, label }) => `${id}:${label}`).join('|')
  if (pieceTabs.dataset.key !== tabKey) {
    pieceTabs.dataset.key = tabKey
    pieceTabs.replaceChildren(...options.map(({ id, label }) => {
      const button = document.createElement('button')
      button.type = 'button'
      button.dataset.piece = id
      button.textContent = label
      return button
    }))
  }
  pieceTabs.hidden = !options.length
  for (const button of pieceTabs.querySelectorAll('button')) button.setAttribute('aria-pressed', String(button.dataset.piece === selectedPiece))

  const footer = element('preview-footer')
  footer.hidden = true
  if (!draft) {
    const missing = missingMeasurements(selectedProfile(), project.required).length + unsupportedMeasurements(project.imported).length
    const fixed = project.imported && !project.imported.design
    canvas.innerHTML = '<div class="canvas-message"><strong></strong><p></p></div>'
    canvas.querySelector('strong')!.textContent = pendingDesign ? 'Loading design…' : drafting ? 'Drafting pattern…' : fixed ? 'SVG needed' : missing ? 'Measurements needed' : 'Pattern unavailable'
    canvas.querySelector('p')!.textContent = pendingDesign ? project.imported?.design?.filename ?? '' : drafting ? `Using ${selectedProfile().name}’s measurements.` : fixed
      ? 'Import an OpenSloper SVG to see the pattern for this profile.'
      : missing ? 'See the fit profile for the measurements this pattern needs.' : 'Check the fit profile for drafting details.'
    return
  }
  if (view === 'pattern') {
    canvas.innerHTML = piece ? previewSVG(piece) : fullPatternSVG(draft.pieces, false, project.title, project.columns)
    let description = `${draft.pieces.length} pattern pieces`
    if (piece) {
      const bounds = pieceBounds(piece)
      description = `${cutInstructions(piece)} · ${Math.round(bounds.maxX - bounds.minX)} × ${Math.round(bounds.maxY - bounds.minY)} mm`
    }
    footer.innerHTML = `<div class="legend"><span><i class="swatch"></i>Cut edge</span><span><i class="swatch seam"></i>Stitch line</span><span><i class="swatch grain"></i>Grainline</span><span><i class="swatch fold"></i>Fold or placement</span></div><span>${description}</span>`
    footer.hidden = false
    return
  }
  const item = frames?.items.find(({ piece: itemPiece }) => itemPiece.id === selectedPiece)
  if (!item) {
    const message = document.createElement('p')
    message.className = 'canvas-message'
    message.textContent = busy ? 'Fitting the tracing frame to the P1S plate…' : frames?.errors.get(selectedPiece) ?? 'Building the assembly map…'
    canvas.replaceChildren(message)
    return
  }
  canvas.innerHTML = assemblySVG(item.piece, item.frame, frames?.engravings?.get(item.piece.id))
  footer.innerHTML = `<div class="legend"><span><i class="swatch joint"></i>Mating joint</span><span><i class="swatch grain"></i>Grainline</span><span><i class="swatch fold"></i>Fold or placement</span></div><span>${item.frame.segments.length} segments · ${cutInstructions(item.piece)}</span>`
  footer.hidden = false
}

async function generateFrames() {
  if (!draft || !project || busy || frames) return
  const current = draft
  const title = project.title
  const version = revision
  const jointClearance = Number(clearance.value)
  const layoutPreference = plateLayout.value === 'plates' ? 'plates' : 'balanced'
  busy = true
  renderPreview()
  await new Promise<void>((resolve) => setTimeout(resolve, 20))
  if (version !== revision) return
  const items: PieceFrame[] = []
  const errors = new Map<string, string>()
  let warnings: string[] = []
  try {
    for (const piece of current.pieces) {
      try {
        items.push({ piece, frame: buildFrame(piece, jointClearance) })
      } catch (error) {
        errors.set(piece.id, `${piece.label}: ${error instanceof Error ? error.message : 'Frame generation failed.'}`)
      }
    }
    const layout = compactFrameLayout(items, jointClearance, layoutPreference)
    const result = await exportFrames(layout, title, assemblyPNG)
    if (version !== revision) return
    for (const [id, message] of result.errors) errors.set(id, message)
    warnings = result.warnings
    frames = { ...result, items: layout.filter(({ piece }) => !errors.has(piece.id)), errors }
  } catch {
    if (version !== revision) return
    errors.set('export', 'The STL bundle could not be exported. The full-scale SVG is available.')
    frames = { items, errors }
  }
  busy = false
  status('frame-status', [...errors.values(), ...warnings].join(' '), errors.size > 0)
  renderPreview()
}

function openProfileEditor(profile?: Profile) {
  editingProfile = profile
  editingUnit = state.unit
  const required = project?.required ?? []
  const keys = [...new Set([...required, ...allMeasurementKeys])]
  element('profile-title').textContent = profile ? `Edit ${profile.name}’s measurements` : 'Add a person'
  element('profile-context').textContent = project ? `Fields marked “Needed” are still missing for ${project.title}. You can save a partial profile.` : 'Save the measurements you have. You can fill in the rest later.'
  profileName.value = profile?.name ?? ''
  element('measurement-fields').innerHTML = keys.map((key) => `<div class="field">
    <label for="measure-${key}">${labels[key]}</label><div class="field-input"><input type="number" id="measure-${key}" name="${key}" inputmode="decimal" min="0" step="any" placeholder="—" /><span aria-hidden="true" data-unit-label></span></div>
    ${required.includes(key) && !isValidMeasurement(profile?.measurements[key]) ? '<small class="required-field">Needed</small>' : ''}
    ${profile?.estimates?.includes(key) ? '<small class="required-field">Estimated</small>' : ''}</div>`).join('')
  for (const key of keys) {
    const value = profile?.measurements[key]
    if (isValidMeasurement(value)) element<HTMLInputElement>(`measure-${key}`).value = String(displayMeasurement(value, editingUnit))
  }
  updateEditorUnits()
  status('profile-error', '')
  profileDialog.showModal()
  if (!profile) profileName.focus()
}

function updateEditorUnits() {
  for (const button of element('units').querySelectorAll('button')) button.setAttribute('aria-pressed', String(button.dataset.unit === editingUnit))
  for (const label of element('measurement-fields').querySelectorAll('[data-unit-label]')) label.textContent = editingUnit
}

function openImport(item?: ImportedPattern) {
  importedProject = item
  importName.value = item?.title ?? ''
  importName.readOnly = Boolean(item)
  importFile.value = ''
  const profile = selectedProfile()
  const fixed = item && !item.design
  importFile.accept = fixed ? '.svg,image/svg+xml' : item?.design ? '.sloper' : '.sloper,.svg,image/svg+xml'
  element('import-file-label').textContent = fixed ? 'OpenSloper SVG' : item?.design ? 'OpenSloper design (.sloper)' : 'OpenSloper file (.sloper or SVG)'
  element('import-title').textContent = item?.design ? 'Replace OpenSloper design' : item && piecesFor(item, profile.id) ? 'Replace this profile’s SVG' : item ? 'Import SVG' : 'Add a pattern'
  element('import-context').textContent = item?.design ? 'The new design redraws with any saved profile.' : fixed ? `This size will be saved for ${profile.name}.` : 'Use an editable design or add a full-scale cut outline.'
  const exampleLink = `<a href="${OPEN_SLOPER_EXAMPLES}" target="_blank" rel="noreferrer">Download an example design</a>.`
  element('import-note').innerHTML = fixed ? 'In OpenSloper, create the pieces and export an SVG at actual size.'
    : item?.design ? 'Save your edits as a .sloper file in OpenSloper, then choose the file here.'
      : `A .sloper file redraws from your profile. An SVG keeps one size. ${exampleLink}`
  saveImport.textContent = item?.design ? 'Replace design' : fixed ? 'Import SVG' : 'Import pattern'
  status('import-error', '')
  importDialog.showModal()
  if (item) importFile.focus()
}

function download(name: string, contents: BlobPart, mime: string) {
  const href = URL.createObjectURL(new Blob([contents], { type: mime }))
  const link = document.createElement('a')
  link.href = href
  link.download = name
  link.click()
  window.setTimeout(() => URL.revokeObjectURL(href), 1000)
}

for (const picker of document.querySelectorAll<HTMLSelectElement>('[data-profile-picker]')) picker.addEventListener('change', () => {
  state.selectedId = picker.value
  saveState()
  renderProfiles()
  loadFitOptions()
  draftForProfile()
})
for (const button of document.querySelectorAll('[data-edit-profile]')) button.addEventListener('click', () => openProfileEditor(selectedProfile()))
for (const button of document.querySelectorAll('[data-add-profile]')) button.addEventListener('click', () => openProfileEditor())
for (const id of ['cancel-profile', 'close-profile']) element(id).addEventListener('click', () => profileDialog.close())
for (const button of document.querySelectorAll('[data-export-profile]')) button.addEventListener('click', () => {
  const profile = selectedProfile()
  download(`${fileStem(profile.name)}.slm`, measurementFile(profile), 'application/json')
})

element('add-pattern').addEventListener('click', () => openImport())
element('start-shorts-template').addEventListener('click', () => {
  status('template-status', 'Loading Shorts…')
  void offerShorts(true).finally(() => {
    if (location.hash.startsWith('#project/')) status('template-status', '')
  })
})
element('import-for-profile').addEventListener('click', () => openImport(project?.imported))
element('download-design').addEventListener('click', () => {
  const design = project?.imported?.design
  if (design) download(design.filename, design.source, 'application/json')
})
element('link-local-design').addEventListener('click', () => {
  const item = project?.imported
  if (!item?.design || pendingDesign) return
  if (item.linkedLocalDesign) {
    const { linkedLocalDesign, ...updated } = item
    saveImportedPattern(updated, true)
    project = importedProjectDetails(updated)
    designLoadError = ''
    renderProfiles()
  } else if (matchesLocalShorts(item.design.source)) {
    void loadProjectDesign(item, 'file')
  }
})
for (const id of ['cancel-import', 'close-import']) element(id).addEventListener('click', () => importDialog.close())
element('import-form').addEventListener('submit', async (event) => {
  event.preventDefault()
  const file = importFile.files?.[0]
  const title = importName.value.trim()
  const current = importedProject
  const profile = selectedProfile()
  if (!file || !title) {
    status('import-error', 'Enter a project name and select an OpenSloper file.', true)
    return
  }
  saveImport.disabled = true
  try {
    if (file.size > 2_000_000) throw new Error('Choose an OpenSloper file under 2 MB.')
    const extension = file.name.split('.').at(-1)?.toLowerCase()
    const nativeDesign = extension === 'sloper'
    if ((extension !== 'svg' && !nativeDesign) || (current && nativeDesign !== Boolean(current.design))) {
      throw new Error(current?.design ? 'Choose an OpenSloper .sloper design.' : current ? 'Choose a full-scale OpenSloper SVG.' : 'Choose a .sloper design or a full-scale OpenSloper SVG.')
    }
    const source = await file.text()
    const design = nativeDesign ? await inspectSloperDesign(source, file.name) : undefined
    const piecesByProfile = nativeDesign ? {} : { ...current?.piecesByProfile, [profile.id]: importOpenSloperSVG(source) }
    if (!importDialog.open || importFile.files?.[0] !== file) return
    const id = current?.id ?? `custom-${crypto.randomUUID()}`
    const updated: ImportedPattern = { id, title, piecesByProfile, design, designVersion: design ? crypto.randomUUID() : undefined }
    saveImportedPattern(updated, Boolean(current))
    importDialog.close()
    if (location.hash === `#project/${id}`) openRoute()
    else location.hash = `#project/${id}`
  } catch (error) {
    if (importDialog.open && importFile.files?.[0] === file) {
      status('import-error', error instanceof Error ? error.message : 'The OpenSloper file could not be imported.', true)
    }
  } finally {
    saveImport.disabled = false
  }
})

element('units').addEventListener('click', (event) => {
  const next = (event.target as HTMLElement).closest<HTMLButtonElement>('button[data-unit]')?.dataset.unit as Unit | undefined
  if (!next || next === editingUnit) return
  for (const input of element('measurement-fields').querySelectorAll<HTMLInputElement>('input')) {
    if (input.value) input.value = String(displayMeasurement(toMillimeters(input.value, editingUnit), next))
  }
  editingUnit = next
  updateEditorUnits()
})
profileForm.addEventListener('submit', (event) => {
  event.preventDefault()
  const name = profileName.value.trim()
  if (!name) {
    status('profile-error', 'Enter a name for this person.', true)
    profileName.focus()
    return
  }
  const measurements: Measurements = {}
  for (const key of allMeasurementKeys) {
    const input = element<HTMLInputElement>(`measure-${key}`)
    input.removeAttribute('aria-invalid')
    if (!input.value.trim() && !input.validity.badInput) continue
    const mm = toMillimeters(input.value, editingUnit)
    if (!isValidMeasurement(mm)) {
      status('profile-error', `Enter a valid positive value for ${labels[key].toLowerCase()}, or leave it blank.`, true)
      input.setAttribute('aria-invalid', 'true')
      input.focus()
      return
    }
    measurements[key] = mm
  }
  const id = editingProfile?.id ?? crypto.randomUUID()
  const estimates = editingProfile?.estimates?.filter((key) => measurements[key] === editingProfile?.measurements[key])
  const updated: Profile = { id, name, measurements, ...(estimates?.length ? { estimates } : {}) }
  state.profiles = editingProfile ? state.profiles.map((existing) => existing.id === id ? updated : existing) : [...state.profiles, updated]
  state.selectedId = id
  state.unit = editingUnit
  saveState()
  profileDialog.close()
  renderProfiles()
  loadFitOptions()
  draftForProfile()
})

fitOptions.addEventListener('input', (event) => {
  const input = event.target as HTMLInputElement
  if (!input.dataset.fit) return
  draftingOptions[input.dataset.fit] = Number(input.value)
  updateOptionLabels()
  cancelDraftRequest()
  invalidateDraftFiles()
  draft = undefined
  svgButton.disabled = stlButton.disabled = true
  canvas.setAttribute('aria-busy', 'true')
  draftTimer = window.setTimeout(() => void draftForProfile(true), 90)
})
fitOptions.addEventListener('change', () => {
  savedFit[fitKey()] = { ...draftingOptions }
  saveLocal(FIT_STORAGE_KEY, savedFit)
})
element('views').addEventListener('click', (event) => {
  const next = (event.target as HTMLElement).closest<HTMLButtonElement>('button[data-view]')?.dataset.view
  if ((next !== 'pattern' && next !== 'assembly') || !draft) return
  view = next
  renderPreview()
  if (view === 'assembly') void generateFrames()
})
pieceTabs.addEventListener('click', (event) => {
  const id = (event.target as HTMLElement).closest<HTMLButtonElement>('button[data-piece]')?.dataset.piece
  if (id) {
    selectedPiece = id
    renderPreview()
  }
})
for (const setting of [clearance, plateLayout]) {
  setting.addEventListener('change', () => {
    const hadFrames = Boolean(frames)
    invalidateDraftFiles()
    renderPreview()
    if (view === 'assembly' || hadFrames) void generateFrames()
  })
}
svgButton.addEventListener('click', () => {
  if (draft && project) download(`${fileStem(project.title)}-pattern.svg`, draft.svg, 'image/svg+xml')
})
stlButton.addEventListener('click', async () => {
  if (!project) return
  const version = revision
  if (!frames) await generateFrames()
  if (version === revision && frames?.zip) {
    const plates = frames.plateCount === 1 ? '1-plate' : `${frames.plateCount}-plates`
    download(`${fileStem(project.title)}-${plates}-stl.zip`, frames.zip.slice().buffer, 'application/zip')
  }
})
element('download-test').addEventListener('click', () => {
  try {
    download('dfab-dovetail-joint-tests.zip', exportJointTests().slice().buffer, 'application/zip')
    status('joint-status', '')
  } catch {
    status('joint-status', 'The joint tests could not be generated.', true)
  }
})

window.addEventListener('hashchange', () => openRoute(true))
openRoute()
void offerShorts()
