import './style.css'
import { designBase, editorMeasurementsKey, IMPORTED_STORAGE_KEY, readBrowserEdit } from './browser-designs.ts'
import {
  allMeasurementKeys, apronLengthRange, apronMeasurementKeys, designRanges, displayMeasurement, draftApron,
  draftShorts, isValidMeasurement, measurementKeys, toMillimeters,
} from './draft.ts'
import type { Draft, Measurements, Unit } from './draft.ts'
import { chooseDriveDocument, chooseDriveFolder, connectDrive, createDriveDocument, createDriveFolder, disconnectDrive, driveConfigured, driveConnected, drivePickerConfigured, driveSessionExpiry, forgetDriveAccount, listDriveWorkspace, prepareDrive, readDriveDocument, rememberedDriveAccount, saveDriveDocument } from './drive.ts'
import type { DriveDocument, DriveFolder } from './drive.ts'
import { assemblyPNG, assemblySVG, cutInstructions, escapeXML, fullPatternSVG, patternThumbnail, pieceBounds, previewSVG } from './drawing.ts'
import { compactFrameLayout, exportFrames, exportJointTests } from './export.ts'
import type { PieceFrame } from './export.ts'
import { buildFrame, DEFAULT_JOINT_FIT, JOINT_FITS, jointFitLabel } from './frame.ts'
import { localShorts, matchesLocalShorts } from './local-design.ts'
import { addCadenEstimates, CADEN_ESTIMATES_KEY, LEGACY_STORAGE_KEY, missingMeasurements, readProfileState, STORAGE_KEY } from './profiles.ts'
import type { Profile } from './profiles.ts'
import { createEditableDesign, draftSloperDesign, importOpenSloperSVG, inspectSloperDesign,
  measurementFile, OPEN_SLOPER_DESIGN, OPEN_SLOPER_EXAMPLES, profileKeyForMeasurement, readImportedPatterns, readMeasurementFile, readSloperSource,
  refreshLocalShorts, sloperFitControls } from './opensloper.ts'
import type { ImportedPattern, OpenSloperDesign } from './opensloper.ts'

const labels: Record<string, string> = {
  waist: 'Waist', hips: 'Hips', seat: 'Seat', seatBack: 'Seat back', upperLeg: 'Upper leg', knee: 'Knee',
  waistToHips: 'Waist to hips', waistToSeat: 'Waist to seat', waistToUpperLeg: 'Waist to upper leg', waistToKnee: 'Waist to knee',
  crotchDepth: 'Crotch depth', crossSeam: 'Cross seam', crossSeamFront: 'Front cross seam', chest: 'Chest', hpsToWaistBack: 'Shoulder point to back waist',
}
const measurementLabel = (key: string) => Object.hasOwn(labels, key) ? labels[key] : key.replaceAll('_', ' ').replace(/^./, (letter) => letter.toUpperCase())
type FitControl = {
  id: string; label: string; hint?: string; min: number; max: number; initial: number; step: number
  unit?: 'length'; authoredMm?: number; showSign?: boolean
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
const saveProfileButton = element<HTMLButtonElement>('save-profile')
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
const rememberDrive = element<HTMLInputElement>('remember-drive')
rememberDrive.checked = rememberedDriveAccount()
clearance.replaceChildren(...JOINT_FITS.map((value) => new Option(jointFitLabel(value), String(value))))
clearance.value = String(DEFAULT_JOINT_FIT)

const hostedBuild = import.meta.env.MODE === 'hosted'
element('privacy-link').hidden = !hostedBuild
let state = readProfileState(null, hostedBuild)
let importedPatterns: ImportedPattern[] = []
let importedProject: ImportedPattern | undefined
const templates: Record<string, { title: string; path?: string }> = {
  blank: { title: 'Untitled pattern' },
  shorts: { title: 'Shorts', path: './elastic-shorts.sloper' },
  skirt: { title: 'Circle skirt', path: './_dfab/opensloper/examples/circle-skirt/circle-skirt.sloper' },
  tote: { title: 'Tote bag', path: './_dfab/opensloper/examples/tote-bag/tote-bag.sloper' },
}
let importTemplate: typeof templates[string] | undefined
let convertLegacyOutline = false
const FIT_STORAGE_KEY = 'dfab.fit.v1'
const JOINT_FIT_STORAGE_KEY = 'dfab.joint-fit.v1'
const browserEditor = ['http:', 'https:'].includes(location.protocol) && isSecureContext && 'indexedDB' in window
const localWorkbench = !hostedBuild && ['http:', 'https:'].includes(location.protocol) && ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname)
let savedFit: Record<string, Record<string, number>> = {}
let project: Project | undefined
let draftingOptions: Record<string, number> = {}
let draft: Draft | undefined
let editingProfile: Profile | undefined
let editingUnit: Unit = 'in'
let savedProfileId: string | undefined
let profileImportStatus = ''
let profileImportError = false
let view: 'pattern' | 'assembly' = 'pattern'
let selectedPiece = 'all'
let frames: FrameResult | undefined
let busy = false
let revision = 0
let draftTimer: number | undefined
let pendingSloperDraft: AbortController | undefined
let pendingDesign: AbortController | undefined
let designLoadError = ''
const drivePatterns = new Map<string, { file: DriveDocument; item: ImportedPattern }>()
const driveProfiles = new Map<string, { file: DriveDocument; profile: Profile }>()
let driveProfileId: string | undefined
let driveFolder: DriveFolder | undefined
let driveWorkspaceActive = false
let driveEditorFile: DriveDocument | undefined
let driveBusy = false
let driveSaving = false
let driveReady = false
let driveStatus = ''
let driveError = false
let driveSessionTimer: number | undefined

function status(id: string, message: string, error = false) {
  const container = element(id)
  container.textContent = message
  container.hidden = !message
  container.classList.toggle('error', error)
}

const workspaceAccessible = () => !hostedBuild || (driveWorkspaceActive && driveConnected())

function renderWorkspaceAccess() {
  const accessible = workspaceAccessible()
  element('workspace-nav').hidden = !accessible
  element('print-setup').hidden = !accessible
  element('workspace-credit').hidden = !accessible
  element('home').hidden = !accessible || Boolean(project)
  element('project').hidden = !accessible || !project
  element('drive-sign-in').hidden = accessible
  renderDriveControls()
  return accessible
}

function watchDriveSession() {
  window.clearTimeout(driveSessionTimer)
  const expiry = driveSessionExpiry()
  if (expiry) driveSessionTimer = window.setTimeout(() => {
    renderWorkspaceAccess()
    if (driveEditorDialog.open && driveEditorFile) element('reconnect-drive').hidden = false
  }, Math.max(0, expiry - Date.now() + 50))
}

function renderDriveControls() {
  const enabled = browserEditor && driveConfigured
  const controls = element('drive-controls')
  controls.hidden = !enabled && !hostedBuild
  const signedOut = !workspaceAccessible()
  controls.classList.toggle('sign-in', signedOut)
  const connected = driveConnected()
  const connect = element<HTMLButtonElement>('connect-drive')
  connect.textContent = connected && !signedOut ? 'Reload from Drive' : driveWorkspaceActive || rememberedDriveAccount() ? 'Reconnect Google Drive' : 'Connect Google Drive'
  connect.classList.toggle('primary', signedOut)
  connect.classList.toggle('secondary', !signedOut)
  connect.disabled = !enabled || driveBusy
  element('remember-drive-label').hidden = !enabled || connected || driveWorkspaceActive
  rememberDrive.disabled = driveBusy
  for (const id of ['choose-drive', 'choose-drive-folder']) {
    const button = element<HTMLButtonElement>(id)
    button.hidden = !connected || !drivePickerConfigured
    button.disabled = driveBusy
  }
  element('disconnect-drive').hidden = driveBusy || !driveWorkspaceActive
  const description = driveFolder
    ? `New profiles and projects save to ${driveFolder.name}.`
    : drivePickerConfigured ? 'New profiles and projects save to Drive. Choose a folder if you want to use an existing one.' :
      'New profiles and projects save to your DFAB Sewing Patterns folder in Drive.'
  const fallback = enabled ? driveWorkspaceActive ? connected ? description : 'Reconnect Google Drive to open your workspace.' : ''
    : hostedBuild ? 'Drive sign-in is unavailable at this address.' : ''
  status('drive-status', driveStatus || fallback, driveError)
  if (enabled && !driveReady && !driveBusy && !driveStatus) {
    void runDriveAction('Loading Google Drive…', async () => { await prepareDrive(); driveReady = true })
  }
}

async function runDriveAction(message: string, action: () => Promise<void>) {
  if (driveBusy) return
  driveBusy = true
  driveError = false
  driveStatus = message
  renderDriveControls()
  try {
    await action()
    if (driveStatus === message) driveStatus = ''
  } catch (error) {
    driveError = true
    driveStatus = error instanceof Error ? error.message : 'Google Drive could not be reached.'
  } finally {
    driveBusy = false
    renderProfiles()
  }
}

const driveId = (file: DriveDocument) => `drive-${file.id}`

async function installDriveDocument(file: DriveDocument) {
  const id = driveId(file)
  if (file.kind === 'profile') {
    const profile = readMeasurementFile(file.source, id, file.filename)
    driveProfiles.set(id, { file, profile })
    return id
  }
  const design = await inspectSloperDesign(file.source, file.filename)
  const title = file.legacyShorts ? 'Shorts' : file.filename.replace(/\.sloper$/i, '').slice(0, 100)
  drivePatterns.set(id, { file, item: { id, title, design, piecesByProfile: {} } })
  return id
}

async function loadDriveWorkspace() {
  const current = selectedProfile()
  const { folder, documents } = await listDriveWorkspace()
  const results = await Promise.allSettled(documents.map(({ id }) => readDriveDocument(id)))
  const readable = new Set<string>()
  let failed = 0
  for (const result of results) {
    if (result.status === 'rejected') {
      failed++
      continue
    }
    try { readable.add(await installDriveDocument(result.value)) } catch { failed++ }
  }
  for (const id of drivePatterns.keys()) if (!readable.has(id)) drivePatterns.delete(id)
  for (const id of driveProfiles.keys()) if (!readable.has(id)) driveProfiles.delete(id)
  driveFolder = folder
  if (!driveProfileId || !driveProfiles.has(driveProfileId)) {
    const matching = [...driveProfiles.values()].find(({ profile }) => profile.name === current.name)?.profile
    driveProfileId = matching?.id ?? driveProfiles.values().next().value?.profile.id
  }
  if (failed) driveStatus = `${failed} Drive file${failed === 1 ? '' : 's'} could not be opened. Check the file type and ownership.`
}

async function saveWorkspaceFile(filename: string, source: string, existing?: DriveDocument) {
  if (!driveConnected()) throw new Error('Reconnect Google Drive before saving.')
  if (existing) return saveDriveDocument(existing, source)
  driveFolder ??= await createDriveFolder()
  return createDriveDocument(driveFolder, filename, source)
}

function releaseDriveEditor() {
  if (driveSaving) return false
  if (driveEditor.contentDocument?.body?.dataset.modified === 'true' && !window.confirm('Discard the unsaved edits in OpenSloper?')) return false
  driveEditor.removeAttribute('src')
  driveEditorFile = undefined
  return true
}

element('connect-drive').addEventListener('click', () => {
  if (!browserEditor || !driveConfigured) return
  if (driveConnected() && !releaseDriveEditor()) return
  void runDriveAction('Loading Drive workspace…', async () => {
    if (!driveReady) {
      await prepareDrive()
      driveReady = true
      driveStatus = 'Google Drive is ready. Open your workspace to continue.'
      return
    }
    if (!driveConnected()) await connectDrive(rememberDrive.checked)
    await loadDriveWorkspace()
    driveWorkspaceActive = true
    watchDriveSession()
    openRoute()
  })
})

rememberDrive.addEventListener('change', () => {
  if (!rememberDrive.checked) {
    forgetDriveAccount()
    driveStatus = ''
    driveError = false
    renderDriveControls()
  }
})

element('choose-drive').addEventListener('click', () => {
  void runDriveAction('Opening a file from Drive…', async () => {
    const file = await chooseDriveDocument()
    if (!file) return
    const id = await installDriveDocument(file)
    if (file.kind === 'profile') {
      driveProfileId = id
      openRoute()
    } else if (location.hash === `#project/${id}`) openRoute()
    else location.hash = `project/${id}`
  })
})

element('choose-drive-folder').addEventListener('click', () => {
  void runDriveAction('Choosing a Drive folder…', async () => {
    const folder = await chooseDriveFolder()
    if (folder) driveFolder = folder
  })
})

element('disconnect-drive').addEventListener('click', () => {
  if (!releaseDriveEditor()) return
  disconnectDrive()
  rememberDrive.checked = false
  watchDriveSession()
  driveWorkspaceActive = false
  driveFolder = driveProfileId = undefined
  savedProfileId = undefined
  drivePatterns.clear()
  driveProfiles.clear()
  driveStatus = ''
  driveError = false
  if (location.hash.startsWith('#project/drive-')) location.hash = 'projects'
  openRoute()
})

type EditorStorage = 'drive' | 'browser' | 'file'

function editorLocation(projectId: string, profileId: string, storage: EditorStorage) {
  const params = new URLSearchParams({ project: projectId, profile: profileId, storage })
  return `.${localShorts.editor}index.html?${params}`
}

function showPatternEditor(href: string, file?: DriveDocument) {
  if (file && !driveConnected()) {
    driveStatus = 'Reconnect Google Drive to edit this file.'
    renderProfiles()
    return
  }
  const url = new URL(href, location.href).href
  if (driveEditor.src !== url || driveEditorFile?.revision !== file?.revision) {
    if (!releaseDriveEditor()) return
    driveEditorFile = file
    driveEditor.src = url
  }
  element('reconnect-drive').hidden = true
  status('drive-editor-status', '')
  if (!driveEditorDialog.open) driveEditorDialog.showModal()
}

element('sewing-guide').addEventListener('click', (event) => {
  const file = project && drivePatterns.get(project.id)?.file
  if (!file) return
  event.preventDefault()
  showPatternEditor((event.currentTarget as HTMLAnchorElement).href, file)
})

element('close-drive-editor').addEventListener('click', () => driveEditorDialog.close())
driveEditorDialog.addEventListener('close', () => {
  if (!driveEditorFile) openRoute()
})
element('reconnect-drive').addEventListener('click', async () => {
  const button = element<HTMLButtonElement>('reconnect-drive')
  button.disabled = true
  try {
    await connectDrive(rememberDrive.checked)
    watchDriveSession()
    renderWorkspaceAccess()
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
  const reply = (data: { filename?: string; source?: string; measurements?: string; error?: string } = {}) =>
    editorWindow.postMessage({ action: 'dfab-drive-response', requestId, ...data }, location.origin)
  const current = driveEditorFile
  if (!current) return reply({ error: 'Connect Drive and reopen the pattern from DFAB.' })
  if (action === 'dfab-drive-open') {
    if (!driveConnected()) return reply({ error: 'Reconnect Google Drive to open the pattern.' })
    const profile = selectedProfile()
    const design = drivePatterns.get(driveId(current))?.item.design
    const required = design?.measurementKeys
    return reply({ filename: current.filename, source: design?.source ?? current.source,
      measurements: profile.id ? measurementFile(profile, required?.length ? required : undefined) : undefined })
  }
  if (driveSaving || typeof source !== 'string') return reply({ error: 'The editor is already saving or did not prepare the file.' })
  driveSaving = true
  try {
    const saved = await saveDriveDocument(current, source)
    driveEditorFile = saved
    const entry = drivePatterns.get(driveId(saved))
    if (entry?.item.design) {
      entry.file = saved
      entry.item.design = { ...entry.item.design, source: saved.source }
    }
    await installDriveDocument(saved)
    reply()
    openRoute()
  } catch (error) {
    element('reconnect-drive').hidden = driveConnected()
    renderWorkspaceAccess()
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
  const savedJointFit = localStorage.getItem(JOINT_FIT_STORAGE_KEY)
  if (savedJointFit && JOINT_FITS.some((fit) => String(fit) === savedJointFit)) clearance.value = savedJointFit
} catch {
  if (seedCadenEstimates && starterEstimates) state = addCadenEstimates(state, starterEstimates)
  status('storage-status', storageWarning, true)
}

const emptyProfile: Profile = { id: '', name: '', measurements: {} }
const workspaceProfiles = () => driveWorkspaceActive ? [...driveProfiles.values()].map(({ profile }) => profile) :
  hostedBuild ? [] : state.profiles
const selectedProfile = (profiles = workspaceProfiles()) => {
  const activeId = driveWorkspaceActive ? driveProfileId : state.selectedId
  return profiles.find(({ id }) => id === activeId) ?? profiles[0] ?? emptyProfile
}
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
  const cloud = [...drivePatterns.values()].map(({ item }) => item)
  return (hostedBuild ? cloud : [...importedPatterns, ...cloud]).map(importedProjectDetails)
}
function piecesFor(item: ImportedPattern | undefined, profileId: string) {
  return item && Object.hasOwn(item.piecesByProfile, profileId) ? item.piecesByProfile[profileId] : undefined
}

function unsupportedMeasurements(item?: ImportedPattern) {
  return item?.design?.measurementKeys.filter((key) => !profileKeyForMeasurement(key)) ?? []
}

function blankDesign(design?: OpenSloperDesign) {
  if (!design) return false
  try { return !readSloperSource(design.source).objects.some((object) => object?.type === 'piece') }
  catch { return false }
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
  return missing ? `${missing} measurement${missing === 1 ? '' : 's'} needed` : ''
}

const library = element('project-library')
function renderLibrary() {
  const current = selectedProfile()
  const projectCard = (item: Project) => {
    const card = document.createElement('article')
    card.className = 'project-card card'
    const imported = piecesFor(item.imported, current.id)
    const pieces = imported ?? Object.values(item.imported?.piecesByProfile ?? {})[0]
    const missing = missingMeasurements(current, item.required).length + unsupportedMeasurements(item.imported).length
    const fixed = item.imported && !item.imported.design
    const ready = fixed ? Boolean(imported) : missing === 0
    const progress = fixed ? (ready ? 'SVG ready' : 'SVG needed') : readiness(missing)
    const title = escapeXML(item.title)
    card.innerHTML = `${pieces ? `<div class="project-art">${patternThumbnail(pieces.slice(0, 2))}</div>` : ''}
    <div class="project-content"><div class="project-card-meta"><span>${item.category}</span><span id="status-${item.id}" class="readiness"></span></div>
      <h2>${title}</h2><p>${item.description}</p><a class="button secondary project-button" href="#project/${item.id}" aria-label="Open ${title}">Open project</a></div>`
    const indicator = card.querySelector('.readiness')!
    indicator.textContent = progress
    indicator.classList.toggle('ready', ready)
    indicator.toggleAttribute('hidden', !progress)
    return card
  }
  const visible = projects().filter(({ imported }) => !imported?.linkedLocalDesign || ![...drivePatterns.values()].some(({ file }) => file.legacyShorts))
  library.replaceChildren(...visible.map(projectCard))
  element('library-empty').hidden = visible.length > 0
  element('template-library').hidden = !browserEditor
}

function renderProfiles() {
  if (!renderWorkspaceAccess()) return
  const profiles = workspaceProfiles()
  const current = selectedProfile(profiles)
  for (const picker of document.querySelectorAll<HTMLSelectElement>('[data-profile-picker]')) {
    picker.replaceChildren(...profiles.map(({ id, name }) => new Option(name, id)))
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
  for (const message of document.querySelectorAll<HTMLElement>('[data-profile-save-status]')) {
    message.hidden = current.id !== savedProfileId
    message.textContent = message.hidden ? '' : driveWorkspaceActive ? 'Measurements saved to Google Drive.' : 'Measurements saved.'
  }
  status('profile-import-status', profileImportStatus, profileImportError)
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
    target.hidden = !fixed && totalMissing === 0
    heading.textContent = fixed ? (imported ? 'SVG ready' : 'SVG needed') : readiness(totalMissing)
    target.append(heading)
    target.classList.toggle('ready', fixed ? Boolean(imported) : totalMissing === 0)
    if (fixed || missing.length) {
      const list = document.createElement('p')
      list.textContent = fixed
        ? (imported ? 'Make an editable copy to work on this outline in OpenSloper.' : 'Choose the original profile or replace this with an editable design.')
        : missing.map(measurementLabel).join(', ')
      target.append(list)
    }
    if (unsupported.length) {
      const message = document.createElement('p')
      message.textContent = `This design uses measurement keys outside DFAB profiles: ${unsupported.join(', ')}.`
      target.append(message)
    }
    element('design-actions').hidden = !project.imported && !project.draft
    element('download-design').hidden = !project.imported?.design
    const button = element<HTMLButtonElement>('import-for-profile')
    const linked = project.imported?.linkedLocalDesign === true
    const linkButton = element<HTMLButtonElement>('link-local-design')
    const source = project.imported?.design?.source
    const usesDrive = drivePatterns.has(project.id)
    element('copy-to-drive').hidden = !driveWorkspaceActive || usesDrive || !source
    linkButton.hidden = usesDrive || (!linked && !(localWorkbench && source && matchesLocalShorts(source)))
    linkButton.disabled = Boolean(pendingDesign)
    linkButton.textContent = linked ? 'Unlink local file' : 'Link local file'
    button.hidden = linked
    button.disabled = !project.imported && !draft
    button.textContent = project.imported?.design ? 'Replace design' : imported || project.draft ? 'Make editable copy' : 'Replace with editable design'
    const editorStorage = usesDrive ? 'drive' : linked ? (localWorkbench ? 'file' : '') : (browserEditor && source ? 'browser' : '')
    status('local-design-status', pendingDesign ? 'Reading the design…' : designLoadError ||
      (editorStorage === 'file' ? 'Edit in OpenSloper, save, then refresh DFAB.' :
        editorStorage === 'browser' ? 'OpenSloper saves edits in this browser. Refresh DFAB after saving.' : ''), Boolean(designLoadError))
    const guide = element<HTMLAnchorElement>('sewing-guide')
    if (editorStorage && !designLoadError) {
      guide.href = editorLocation(project.id, current.id, editorStorage)
      guide.textContent = 'Edit in OpenSloper'
      const required = project.imported?.design?.measurementKeys
      if (current.id && !driveProfiles.has(current.id) && !usesDrive) {
        saveLocal(editorMeasurementsKey(current.id), required?.length ? measurementFile(current, required) : measurementFile(current))
      }
    } else {
      guide.href = project.guide
      guide.textContent = project.imported ? 'OpenSloper Design' : 'Sewing instructions'
    }
    fitOptions.hidden = totalMissing > 0 || project.options.length === 0 || Boolean(pendingDesign)
  }
}

function updateOptionLabels() {
  for (const { id, unit, authoredMm, showSign } of project?.options ?? []) {
    const value = draftingOptions[id]
    let label = `${id === 'length' && value > 0 ? '+' : ''}${value}%`
    if (unit === 'length') {
      const length = Number(displayMeasurement(value + (authoredMm ?? 0), state.unit).toFixed(2))
      label = `${length > 0 && (showSign || authoredMm === undefined) ? '+' : ''}${length} ${state.unit}`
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
  if (design && !blankDesign(design) && !missing.length && !unsupportedMeasurements(project.imported).length) {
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
  if (project.draft) element<HTMLButtonElement>('import-for-profile').disabled = !draft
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

async function loadProjectDesign(item: ImportedPattern, storage: 'file' | 'browser') {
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

async function offerLocalShorts() {
  const findShorts = () => importedPatterns.find(({ design }) => design && matchesLocalShorts(design.source))
  if (!localWorkbench || findShorts()) return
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
  if (!design || findShorts()) return
  const id = `custom-${localShorts.identity}`
  saveImportedPattern({ id, title: localShorts.title, piecesByProfile: {}, design, linkedLocalDesign, designVersion: crypto.randomUUID() }, false)
  if (location.hash === `#project/${id}`) openRoute()
  else renderLibrary()
}

function openRoute(moveFocus = false) {
  if (location.hash === '#print-setup' && workspaceAccessible()) {
    renderProfiles()
    return
  }
  pendingDesign?.abort()
  pendingDesign = undefined
  designLoadError = ''
  cancelDraftRequest()
  const available = hostedBuild ? projects() : [...projects(), ...builtInProjects]
  const previousProjectId = project?.id
  project = workspaceAccessible() ? available.find(({ id }) => location.hash === `#project/${id}`) : undefined
  if (project?.id !== previousProjectId) element<HTMLDetailsElement>('project-file-tools').open = false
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
  if (project.imported?.linkedLocalDesign && localWorkbench) void loadProjectDesign(project.imported, 'file')
  else if (project.imported?.design && browserEditor && !project.imported.linkedLocalDesign && !drivePatterns.has(project.id)) void loadProjectDesign(project.imported, 'browser')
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
    const empty = blankDesign(project.imported?.design)
    canvas.innerHTML = '<div class="canvas-message"><strong></strong><p></p></div>'
    canvas.querySelector('strong')!.textContent = pendingDesign ? 'Loading design…' : drafting ? 'Drafting pattern…' : fixed ? 'SVG needed' : empty ? 'No pattern pieces yet' : missing ? 'Measurements needed' : 'Pattern unavailable'
    canvas.querySelector('p')!.textContent = pendingDesign ? project.imported?.design?.filename ?? '' : drafting ? `Using ${selectedProfile().name}’s measurements.` : fixed
      ? 'Import an OpenSloper SVG to see the pattern for this profile.'
      : empty ? 'Open the editor to draw your first piece.' : missing ? 'See the fit profile for the measurements this pattern needs.' : 'Check the fit profile for drafting details.'
    return
  }
  if (view === 'pattern') {
    canvas.innerHTML = piece ? previewSVG(piece) : fullPatternSVG(draft.pieces, false, project.title, project.columns)
    let description = `${draft.pieces.length} pattern piece${draft.pieces.length === 1 ? '' : 's'}`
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
  if (!workspaceAccessible()) return
  editingProfile = profile
  editingUnit = state.unit
  const required = project?.required ?? []
  const keys = [...new Set([...required, ...allMeasurementKeys, ...Object.keys(profile?.measurements ?? {})])]
  element('profile-title').textContent = profile ? `Edit ${profile.name}’s measurements` : 'Add a person'
  element('profile-context').textContent = project ? `Fields marked “Needed” are still missing for ${project.title}. You can save a partial profile.` : 'Save the measurements you have. You can fill in the rest later.'
  profileName.value = profile?.name ?? ''
  element('measurement-fields').innerHTML = keys.map((key) => `<div class="field">
    <label for="measure-${key}">${escapeXML(measurementLabel(key))}</label><div class="field-input"><input type="number" id="measure-${key}" name="${key}" inputmode="decimal" min="0" step="any" placeholder="—" /><span aria-hidden="true" data-unit-label></span></div>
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

function openImport(item?: ImportedPattern, template?: typeof templates[string], convert = false) {
  if (!workspaceAccessible()) return
  importedProject = item
  importTemplate = template
  convertLegacyOutline = convert
  importName.value = item?.title ?? template?.title ?? (convert ? project?.title ?? '' : '')
  importName.readOnly = Boolean(item) && !convert
  importFile.value = ''
  importFile.accept = '.sloper,.svg,image/svg+xml'
  importFile.required = !template && !convert
  element('import-file-label').closest('label')!.hidden = !importFile.required
  element('import-file-label').textContent = 'Pattern file (.sloper or SVG)'
  element('import-title').textContent = convert ? 'Make editable copy' : template ? 'Start a project' : item ? 'Replace design' : 'Add a pattern'
  element('import-context').textContent = driveWorkspaceActive
    ? 'The editable design will be saved as a .sloper file in Drive.'
    : 'The editable design will be saved in this browser.'
  const exampleLink = `<a href="${OPEN_SLOPER_EXAMPLES}" target="_blank" rel="noreferrer">Download an example design</a>.`
  element('import-note').innerHTML = convert
    ? 'The selected size becomes an editable outline. It keeps its current dimensions.'
    : template === templates.blank ? 'DFAB opens a blank design in OpenSloper.' : template ? 'Edit the design in OpenSloper after creating it.'
      : `A .sloper file keeps its formulas. A full-scale SVG becomes an editable outline at its current size. ${exampleLink}`
  saveImport.textContent = template || convert ? 'Create project' : item ? 'Replace design' : 'Import pattern'
  status('import-error', '')
  importDialog.showModal()
  if (item && importFile.required) importFile.focus()
}

async function saveProject(title: string, design: OpenSloperDesign, previous?: ImportedPattern) {
  if (driveWorkspaceActive) {
    const file = await saveWorkspaceFile(`${title}.sloper`, design.source, previous ? drivePatterns.get(previous.id)?.file : undefined)
    return installDriveDocument(file)
  }
  const id = previous?.id ?? `custom-${crypto.randomUUID()}`
  saveImportedPattern({ id, title, design, piecesByProfile: {}, designVersion: crypto.randomUUID() }, Boolean(previous))
  return id
}

function openProject(id: string) {
  if (location.hash === `#project/${id}`) openRoute()
  else location.hash = `project/${id}`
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
  if (driveWorkspaceActive) driveProfileId = picker.value
  else state.selectedId = picker.value
  savedProfileId = undefined
  saveState()
  renderProfiles()
  loadFitOptions()
  draftForProfile()
})
for (const button of document.querySelectorAll('[data-edit-profile]')) button.addEventListener('click', () => openProfileEditor(selectedProfile()))
for (const button of document.querySelectorAll('[data-add-profile]')) button.addEventListener('click', () => openProfileEditor())
for (const id of ['cancel-profile', 'close-profile']) element(id).addEventListener('click', () => {
  if (!saveProfileButton.disabled) profileDialog.close()
})
profileDialog.addEventListener('cancel', (event) => {
  if (saveProfileButton.disabled) event.preventDefault()
})
for (const button of document.querySelectorAll('[data-export-profile]')) button.addEventListener('click', () => {
  const profile = selectedProfile()
  download(`${fileStem(profile.name)}.slm`, measurementFile(profile), 'application/json')
})
const profileFile = element<HTMLInputElement>('profile-file')
element('import-profile').addEventListener('click', () => profileFile.click())
profileFile.addEventListener('change', async () => {
  const file = profileFile.files?.[0]
  if (!file) return
  const button = element<HTMLButtonElement>('import-profile')
  button.disabled = true
  profileImportError = false
  profileImportStatus = 'Reading the measurement file…'
  renderProfiles()
  try {
    if (file.size > 2_000_000 || !/\.slm$/i.test(file.name)) throw new Error('Choose an OpenSloper .slm profile under 2 MB.')
    const profile = readMeasurementFile(await file.text(), crypto.randomUUID(), file.name)
    if (driveWorkspaceActive) {
      driveProfileId = await installDriveDocument(await saveWorkspaceFile(`${profile.name}.slm`, measurementFile(profile)))
    } else {
      state.profiles.push(profile)
      state.selectedId = profile.id
      saveState()
    }
    profileImportStatus = driveWorkspaceActive ? 'Profile saved to Drive.' : 'Profile imported.'
  } catch (error) {
    profileImportError = true
    profileImportStatus = error instanceof Error ? error.message : 'The profile could not be imported.'
  } finally {
    button.disabled = false
    profileFile.value = ''
    renderProfiles()
  }
})

element<HTMLButtonElement>('new-project').disabled = !browserEditor
element('new-project').addEventListener('click', () => openImport(undefined, templates.blank))
element('add-pattern').addEventListener('click', () => openImport())
for (const button of document.querySelectorAll<HTMLButtonElement>('button[data-template]')) {
  button.addEventListener('click', () => openImport(undefined, templates[button.dataset.template!]))
}
element('import-for-profile').addEventListener('click', () => {
  const item = project?.imported
  const convert = Boolean(item && !item.design && piecesFor(item, selectedProfile().id) || !item && draft)
  openImport(item, undefined, convert)
})
element('copy-to-drive').addEventListener('click', () => {
  const design = project?.imported?.design
  const title = project?.title
  if (!title || !design) return
  void runDriveAction('Saving the editable pattern to Drive…', async () => {
    const id = await saveProject(title, design)
    openProject(id)
  })
})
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
  if (saveImport.disabled) return
  const file = importFile.files?.[0]
  const title = importName.value.trim()
  const current = importedProject
  const template = importTemplate
  const convert = convertLegacyOutline
  if (!title || (!file && !template && !convert)) {
    status('import-error', !title ? 'Enter a project name.' : 'Choose a pattern file.', true)
    return
  }
  saveImport.disabled = true
  try {
    let source: string
    if (convert) {
      const pieces = current ? piecesFor(current, selectedProfile().id) : draft?.pieces
      if (!pieces) throw new Error('Choose the profile with the original outline.')
      source = createEditableDesign(pieces)
    } else if (template) {
      if (template.path) {
        const response = await fetch(template.path)
        if (!response.ok) throw new Error('The template could not be opened. Try again.')
        source = await response.text()
      } else source = createEditableDesign()
    } else if (file && file.size <= 2_000_000) {
      const extension = file.name.split('.').at(-1)?.toLowerCase()
      if (extension !== 'sloper' && extension !== 'svg') throw new Error('Choose a .sloper design or a full-scale OpenSloper SVG.')
      const contents = await file.text()
      source = extension === 'svg' ? createEditableDesign(importOpenSloperSVG(contents)) : contents
    } else throw new Error('Choose a pattern file under 2 MB.')
    const design = await inspectSloperDesign(source, `${title}.sloper`)
    if (!importDialog.open || importFile.files?.[0] !== file || importedProject !== current || importTemplate !== template) return
    const id = await saveProject(title, design, convert ? undefined : current)
    importDialog.close()
    openProject(id)
    if (template === templates.blank) {
      const file = drivePatterns.get(id)?.file
      showPatternEditor(editorLocation(id, selectedProfile().id, file ? 'drive' : 'browser'), file)
    }
  } catch (error) {
    if (importDialog.open) status('import-error', error instanceof Error ? error.message : 'The pattern could not be saved.', true)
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
profileForm.addEventListener('submit', async (event) => {
  event.preventDefault()
  if (saveProfileButton.disabled) return
  status('profile-error', '')
  const name = profileName.value.trim()
  if (!name) {
    status('profile-error', 'Enter a name for this person.', true)
    profileName.focus()
    return
  }
  const measurements: Measurements = {}
  for (const input of element('measurement-fields').querySelectorAll<HTMLInputElement>('input')) {
    const key = input.name
    input.removeAttribute('aria-invalid')
    if (!input.value.trim() && !input.validity.badInput) continue
    const mm = toMillimeters(input.value, editingUnit)
    if (!isValidMeasurement(mm)) {
      status('profile-error', `Enter a valid positive value for ${measurementLabel(key).toLowerCase()}, or leave it blank.`, true)
      input.setAttribute('aria-invalid', 'true')
      input.focus()
      return
    }
    measurements[key] = mm
  }
  const id = editingProfile?.id ?? crypto.randomUUID()
  const estimates = editingProfile?.estimates?.filter((key) => measurements[key] === editingProfile?.measurements[key])
  const updated: Profile = { id, name, measurements, ...(estimates?.length ? { estimates } : {}) }
  if (driveWorkspaceActive) {
    saveProfileButton.disabled = true
    try {
      const file = await saveWorkspaceFile(`${name}.slm`, measurementFile(updated), driveProfiles.get(id)?.file)
      driveProfileId = await installDriveDocument(file)
      savedProfileId = driveProfileId
    } catch (error) {
      status('profile-error', error instanceof Error ? error.message : 'The profile could not be saved to Drive.', true)
      return
    } finally {
      saveProfileButton.disabled = false
    }
  } else {
    state.profiles = editingProfile ? state.profiles.map((existing) => existing.id === id ? updated : existing) : [...state.profiles, updated]
    state.selectedId = id
    savedProfileId = id
  }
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
    if (setting === clearance) saveLocal(JOINT_FIT_STORAGE_KEY, Number(clearance.value))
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
void offerLocalShorts()
