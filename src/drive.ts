import { localShorts, matchesLocalShorts } from './local-design.ts'

const scope = 'https://www.googleapis.com/auth/drive.file'
const api = 'https://www.googleapis.com/drive/v3/files'
const upload = 'https://www.googleapis.com/upload/drive/v3/files'
const property = 'dfabShorts'
const fields = 'id,name,shared,ownedByMe,trashed,size,headRevisionId,capabilities(canEdit)'
const maxBytes = 2_000_000
const clientId = import.meta.env?.VITE_DFAB_GOOGLE_CLIENT_ID?.trim()
const projectNumber = import.meta.env?.VITE_DFAB_GOOGLE_PROJECT_NUMBER?.trim()
const pickerKey = import.meta.env?.VITE_DFAB_GOOGLE_PICKER_KEY?.trim()
const hostedOrigin = import.meta.env?.VITE_DFAB_GOOGLE_HOSTED_ORIGIN?.trim()
export const driveConfigured = Boolean(clientId && projectNumber && pickerKey &&
  (!hostedOrigin || ['http://localhost:5174', hostedOrigin].includes(location.origin)))

type TokenResponse = { access_token?: string; expires_in?: number; scope?: string; error?: string }
type PickerBuilder = {
  addView(view: string): PickerBuilder
  setAppId(id: string): PickerBuilder
  setOAuthToken(token: string): PickerBuilder
  setDeveloperKey(key: string): PickerBuilder
  setOrigin(origin: string): PickerBuilder
  setCallback(callback: (data: { action: string; docs?: { id: string }[] }) => void): PickerBuilder
  build(): { setVisible(visible: boolean): void }
}
const googleWindow = window as Window & {
  google?: {
    accounts?: { oauth2: { initTokenClient(config: {
      client_id: string; scope: string; include_granted_scopes: boolean
      callback(response: TokenResponse): void; error_callback(): void
    }): { requestAccessToken(options: { prompt: string }): void } } }
    picker?: { PickerBuilder: new () => PickerBuilder; ViewId: { DOCS: string }; Action: { PICKED: string; CANCEL: string; ERROR: string } }
  }
  gapi?: { load(name: string, options: { callback(): void; onerror(): void; ontimeout(): void; timeout: number }): void }
}
type DriveFile = {
  id: string; name: string; size?: string; shared?: boolean; ownedByMe?: boolean; trashed?: boolean
  headRevisionId?: string; capabilities?: { canEdit?: boolean }
}
export type DriveShorts = { id: string; filename: string; source: string; revision: string }

let token: { value: string; expires: number; account: string } | undefined
let identityScript: Promise<void> | undefined
let pickerScript: Promise<void> | undefined

function loadScript(url: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const script = document.createElement('script')
    script.src = url
    script.async = true
    script.onload = () => resolve()
    script.onerror = () => { script.remove(); reject(new Error('Google could not be reached. Try again.')) }
    document.head.append(script)
  })
}

export function prepareDrive(): Promise<void> {
  return identityScript ??= loadScript('https://accounts.google.com/gsi/client').catch((error) => {
    identityScript = undefined
    throw error
  })
}

export async function connectDrive(): Promise<void> {
  const auth = googleWindow.google?.accounts?.oauth2
  if (!auth || !clientId) throw new Error('Google Drive is still loading. Try again.')
  const previous = token
  const candidate = await new Promise<{ value: string; expires: number }>((resolve, reject) => {
    auth.initTokenClient({
      client_id: clientId,
      scope,
      include_granted_scopes: false,
      callback(response) {
        if (response.error || !response.access_token || !response.expires_in || !response.scope?.split(' ').includes(scope)) {
          reject(new Error('Google Drive access was declined or could not be granted.'))
          return
        }
        resolve({ value: response.access_token, expires: Date.now() + Number(response.expires_in) * 1000 })
      },
      error_callback: () => reject(new Error('Google sign-in was closed or blocked. Try again.')),
    }).requestAccessToken({ prompt: '' })
  })
  const response = await fetch('https://www.googleapis.com/drive/v3/about?fields=user(permissionId)', {
    redirect: 'error', cache: 'no-store', credentials: 'omit', headers: { Authorization: `Bearer ${candidate.value}` },
  })
  if (!response.ok) throw new Error('Google Drive could not confirm your account. Try again.')
  const { user }: { user?: { permissionId?: string } } = await response.json()
  if (!user?.permissionId) throw new Error('Google Drive could not confirm your account. Try again.')
  if (previous && user.permissionId !== previous.account) {
    throw new Error('Reconnect with the same Google account. To switch accounts, disconnect Drive first.')
  }
  token = { ...candidate, account: user.permissionId }
}

export function disconnectDrive() {
  token = undefined
}

export function driveConnected() {
  return Boolean(token && token.expires > Date.now())
}

function accessToken() {
  if (!driveConnected() || !token) throw new Error('Google Drive access expired. Reconnect and try again.')
  return token.value
}

async function request(url: string, options: RequestInit = {}): Promise<Response> {
  const currentToken = accessToken()
  const response = await fetch(url, {
    ...options, redirect: 'error', cache: 'no-store', credentials: 'omit',
    headers: { ...options.headers, Authorization: `Bearer ${currentToken}` },
  })
  if (response.status === 401) {
    if (token?.value === currentToken) token.expires = 0
    throw new Error('Google Drive access expired. Reconnect and try again.')
  }
  if (response.status === 412) throw new Error('The Shorts file changed in Drive. Use Save as to keep your edits, then reopen the latest version.')
  if (response.status === 403 || response.status === 404) throw new Error('DFAB can no longer open this Drive file. Check its permissions and select it again.')
  if (!response.ok) throw new Error(`Google Drive returned an error (${response.status}). Try again.`)
  return response
}

function fileUrl(id: string) {
  return `${api}/${encodeURIComponent(id)}`
}

async function metadata(id: string): Promise<{ file: DriveFile; etag: string | null }> {
  const response = await request(`${fileUrl(id)}?fields=${encodeURIComponent(fields)}`)
  const file: DriveFile = await response.json()
  if (file.trashed || file.shared !== false || file.ownedByMe !== true || !file.capabilities?.canEdit) {
    throw new Error('Choose an editable Shorts file in your private My Drive.')
  }
  if (!file.headRevisionId || !file.name?.toLowerCase().endsWith('.sloper') || !file.size || Number(file.size) > maxBytes) {
    throw new Error('Choose a Shorts .sloper file under 2 MB.')
  }
  return { file, etag: response.headers.get('ETag') }
}

export async function readDriveShorts(id: string): Promise<DriveShorts> {
  const { file } = await metadata(id)
  const revision = file.headRevisionId!
  const response = await request(`${fileUrl(id)}?alt=media`)
  const source = await response.text()
  if ((await metadata(id)).file.headRevisionId !== revision) throw new Error('The Shorts file changed while opening. Try again.')
  if (!matchesLocalShorts(source)) throw new Error('This file is a different design. Choose your DFAB Shorts .sloper file.')
  return { id, filename: file.name, source, revision }
}

export async function findDriveShorts(): Promise<DriveShorts | undefined> {
  const query = new URLSearchParams({
    q: `trashed = false and 'me' in owners and appProperties has { key='${property}' and value='${localShorts.identity}' }`,
    fields: 'files(id),nextPageToken',
    pageSize: '2',
  })
  const response = await request(`${api}?${query}`)
  const { files, nextPageToken }: { files: { id: string }[]; nextPageToken?: string } = await response.json()
  if (files.length !== 1 || nextPageToken) return undefined
  return readDriveShorts(files[0].id)
}

export async function chooseDriveShorts(): Promise<DriveShorts | undefined> {
  if (!projectNumber || !pickerKey) throw new Error('Google Picker is not configured.')
  pickerScript ??= loadScript('https://apis.google.com/js/api.js').then(() => new Promise<void>((resolve, reject) => {
    const unavailable = () => reject(new Error('Google Picker could not load. Try again.'))
    if (!googleWindow.gapi) return unavailable()
    googleWindow.gapi.load('picker', { callback: resolve, onerror: unavailable, ontimeout: unavailable, timeout: 10_000 })
  })).catch((error) => { pickerScript = undefined; throw error })
  await pickerScript
  const picker = googleWindow.google?.picker
  if (!picker) throw new Error('Google Picker could not load. Try again.')
  const id = await new Promise<string | undefined>((resolve, reject) => {
    new picker.PickerBuilder().addView(picker.ViewId.DOCS)
      .setOrigin(location.origin).setAppId(projectNumber).setDeveloperKey(pickerKey).setOAuthToken(accessToken())
      .setCallback(({ action, docs }) => {
        if (action === picker.Action.PICKED) resolve(docs?.[0]?.id)
        if (action === picker.Action.CANCEL) resolve(undefined)
        if (action === picker.Action.ERROR) reject(new Error('Google Picker could not open. Try again.'))
      }).build().setVisible(true)
  })
  if (!id) return undefined
  const selected = await readDriveShorts(id)
  await request(fileUrl(id), {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ appProperties: { [property]: localShorts.identity } }),
  })
  return selected
}

export async function saveDriveShorts(previous: DriveShorts, source: string): Promise<DriveShorts> {
  const body = shortsForDrive(source)
  const { file, etag } = await metadata(previous.id)
  if (file.headRevisionId !== previous.revision) {
    throw new Error('The Shorts file changed in Drive. Use Save as to keep your edits, then reopen the latest version.')
  }
  const query = new URLSearchParams({ uploadType: 'media', fields: 'headRevisionId' })
  const response = await request(`${upload}/${encodeURIComponent(previous.id)}?${query}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/octet-stream', ...(etag ? { 'If-Match': etag } : {}) },
    body,
  })
  const { headRevisionId }: { headRevisionId?: string } = await response.json()
  if (!headRevisionId) throw new Error('Drive did not confirm the saved revision. Reopen the file before trying again.')
  return { ...previous, source: body, revision: headRevisionId }
}

function shortsForDrive(source: string) {
  if (new Blob([source]).size > maxBytes || !matchesLocalShorts(source)) {
    throw new Error('Use a DFAB Shorts design under 2 MB.')
  }
  return JSON.stringify({ ...JSON.parse(source), measurementFile: '' })
}

export async function createDriveShorts(source: string): Promise<DriveShorts> {
  const contents = shortsForDrive(source)
  const boundary = crypto.randomUUID()
  const query = new URLSearchParams({ uploadType: 'multipart', fields: 'id' })
  const metadata = JSON.stringify({
    name: 'DFAB Shorts.sloper',
    mimeType: 'application/octet-stream',
    appProperties: { [property]: localShorts.identity },
  })
  const response = await request(`${upload}?${query}`, {
    method: 'POST',
    headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
    body: [
      `--${boundary}`, 'Content-Type: application/json; charset=UTF-8', '', metadata,
      `--${boundary}`, 'Content-Type: application/octet-stream', '', contents,
      `--${boundary}--`, '',
    ].join('\r\n'),
  })
  const { id }: { id: string } = await response.json()
  return readDriveShorts(id)
}
