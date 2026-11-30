import { DesignApp, Engine, parseTables, showFailure, showMessage } from './main.js'
import { editorMeasurementsKey, readBrowserEdit, readBrowserProject, saveBrowserEdit } from './browser-designs.mjs'

const endpoint = new URL('../linked-design/elastic-shorts', import.meta.url)
const params = new URLSearchParams(location.search)
const project = params.get('project') ?? ''
const inBrowser = params.get('storage') === 'browser'
const inDrive = params.get('storage') === 'drive'
const embedded = window.parent !== window

function savedMeasurements() {
  const profileId = params.get('profile')
  if (!profileId) return null
  try {
    return JSON.parse(localStorage.getItem(editorMeasurementsKey(profileId)))
  } catch {
    return null
  }
}

async function openDiskDesign() {
  const response = await fetch(endpoint, { cache: 'no-store' })
  let version = response.headers.get('ETag')
  const filename = response.headers.get('X-DFAB-Linked-Design')
  if (!response.ok || !filename || !version) throw new Error('The linked shorts file could not be opened.')
  return { filename, source: await response.text(), async save(source) {
    const result = await fetch(endpoint, {
      method: 'PUT', headers: { 'Content-Type': 'application/json', 'If-Match': version }, body: source,
    })
    if (result.status === 412) throw new Error('The linked file changed. Save a copy of your edits before reopening the linked file.')
    if (!result.ok) throw new Error(`The linked shorts file could not be saved (${result.status}).`)
    version = result.headers.get('ETag')
  } }
}

async function openBrowserDesign() {
  const { base, filename, source } = readBrowserProject(project)
  const edit = await readBrowserEdit(project, base)
  let version = edit?.revision
  return { filename, source: edit?.source ?? source, async save(source) {
    if (new Blob([source]).size > 2_000_000) throw new Error('Keep the editable design under 2 MB.')
    version = await saveBrowserEdit(project, base, version, source)
  } }
}

function driveRequest(action, source) {
  if (window.parent === window) return Promise.reject(new Error('Connect Drive and open the editor from DFAB.'))
  return new Promise((resolve, reject) => {
    const requestId = crypto.randomUUID()
    const timeout = window.setTimeout(() => {
      window.removeEventListener('message', receive)
      reject(new Error('DFAB did not confirm the Drive request. Check the connection before trying again.'))
    }, 45_000)
    function receive(event) {
      if (event.origin !== location.origin || event.source !== window.parent ||
          event.data?.action !== 'dfab-drive-response' || event.data.requestId !== requestId) return
      window.clearTimeout(timeout)
      window.removeEventListener('message', receive)
      if (event.data.error) reject(new Error(event.data.error))
      else resolve(event.data)
    }
    window.addEventListener('message', receive)
    window.parent.postMessage({ action, requestId, source }, location.origin)
  })
}

async function openDriveDesign() {
  const { filename, source, measurements } = await driveRequest('dfab-drive-open')
  if (!filename || !source) throw new Error('The connected Drive design could not be opened.')
  return { filename, source, measurements, save: (text) => driveRequest('dfab-drive-save', text) }
}

async function openDesign() {
  showMessage('Opening the DFAB design…')
  const { filename, source, save, measurements: driveMeasurements } = await (inDrive ? openDriveDesign() : inBrowser ? openBrowserDesign() : openDiskDesign())

  const { engine } = await Engine.start(new URL('./worker.js', import.meta.url), new URL('./engine_lib.wasm', import.meta.url))
  const app = new DesignApp(engine, parseTables(await engine.call('editor_tables')))
  await app.openPattern(new File([source], filename))

  const measurements = inDrive ? driveMeasurements : savedMeasurements()
  if (measurements) await app.document.call('use_measurements', { text: measurements })
  const profileName = measurements ? JSON.parse(measurements).name : ''

  const generation = app.document.state.generation
  const saveCopy = app.save.bind(app)
  app.save = async (saveAs) => {
    if (saveAs || app.document.state.generation !== generation) return saveCopy(saveAs)
    if (app.saving) return
    app.saving = true
    try {
      const snapshot = await app.document.read('editor_snapshot')
      if (typeof snapshot.text !== 'string' || !Number.isInteger(snapshot.revision)) throw new Error('The editor could not prepare the pattern for saving.')
      if (snapshot.generation !== generation || app.document.state.generation !== generation) return

      await save(snapshot.text)
      if (app.document.state.generation !== generation) return
      await app.document.call('editor_save_complete', { revision: snapshot.revision })
      app.updateState()
      showMessage(inDrive ? `Saved ${filename} to Google Drive.` :
        embedded ? `Saved ${filename}. Select Back to DFAB to see the update.` : `Saved ${filename}. Refresh DFAB to see the update.`)
    } finally {
      app.saving = false
    }
  }

  if (!embedded) {
    const back = document.createElement('a')
    const dfab = new URL('../../', import.meta.url)
    dfab.hash = /^custom-[a-z0-9-]+$/i.test(project) ? `project/${project}` : 'projects'
    back.href = dfab.href
    back.textContent = 'Back to DFAB'
    document.getElementById('toolbar').append(back)
  }
  document.body.dataset.ready = 'true'
  const saveHint = inDrive ? 'Use Save to update your private Google Drive file.' :
    inBrowser ? 'Save to keep changes in this browser.' : 'Use Save to update DFAB’s linked file.'
  showMessage(`Opened ${filename}${profileName ? ` for ${profileName}` : ''}. ${saveHint}`)
}

openDesign().catch(showFailure)
