import { localShorts, matchesLocalShorts } from './local-design.ts'
import { readMeasurementFile, readSloperSource } from './opensloper.ts'

const scope = 'https://www.googleapis.com/auth/drive.file'
const api = 'https://www.googleapis.com/drive/v3/files'
const upload = 'https://www.googleapis.com/upload/drive/v3/files'
const folderType = 'application/vnd.google-apps.folder'
const kindProperty = 'dfabType'
const accountHintKey = 'dfab.drive-account.v1'
const fields = 'id,name,mimeType,shared,ownedByMe,trashed,size,headRevisionId,appProperties,capabilities(canEdit,canAddChildren)'
const maxBytes = 2_000_000
const clientId = import.meta.env?.VITE_DFAB_GOOGLE_CLIENT_ID?.trim()
const projectNumber = import.meta.env?.VITE_DFAB_GOOGLE_PROJECT_NUMBER?.trim()
declare const __DFAB_LOCAL_PICKER_KEY__: string
const pickerKey = __DFAB_LOCAL_PICKER_KEY__
export const drivePickerConfigured = Boolean(projectNumber && pickerKey)
const hostedOrigin = import.meta.env?.VITE_DFAB_GOOGLE_HOSTED_ORIGIN?.trim()
export const driveConfigured = Boolean(clientId &&
  (!hostedOrigin || ['http://localhost:5174', hostedOrigin].includes(location.origin)))

type TokenResponse = { access_token?: string; expires_in?: number; scope?: string; error?: string }
type PickerBuilder = {
  addView(view: string | DocsView): PickerBuilder
  setAppId(id: string): PickerBuilder
  setOAuthToken(token: string): PickerBuilder
  setDeveloperKey(key: string): PickerBuilder
  setOrigin(origin: string): PickerBuilder
  setCallback(callback: (data: { action: string; docs?: { id: string }[] }) => void): PickerBuilder
  build(): { setVisible(visible: boolean): void }
}
type DocsView = { setIncludeFolders(include: boolean): DocsView; setSelectFolderEnabled(enabled: boolean): DocsView; setMimeTypes(types: string): DocsView }
const googleWindow = window as Window & {
  google?: {
    accounts?: { oauth2: { initTokenClient(config: {
      client_id: string; scope: string; include_granted_scopes: boolean
      callback(response: TokenResponse): void; error_callback(): void
    }): { requestAccessToken(options: { prompt: string; login_hint?: string }): void } } }
    picker?: { PickerBuilder: new () => PickerBuilder; DocsView: new (id?: string) => DocsView; ViewId: { DOCS: string }; Action: { PICKED: string; CANCEL: string; ERROR: string } }
  }
  gapi?: { load(name: string, options: { callback(): void; onerror(): void; ontimeout(): void; timeout: number }): void }
}
type DriveFile = {
  id: string; name: string; mimeType?: string; size?: string; shared?: boolean; ownedByMe?: boolean; trashed?: boolean
  headRevisionId?: string; appProperties?: Record<string, string>; capabilities?: { canEdit?: boolean; canAddChildren?: boolean }
}
export type DriveFolder = { id: string; name: string }
export type DriveDocument = { id: string; filename: string; kind: 'pattern' | 'profile'; source: string; revision: string; legacyShorts?: boolean }
type DriveAccount = { permissionId: string; emailAddress?: string }

let token: { value: string; expires: number; account: DriveAccount } | undefined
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

export function rememberedDriveAccount(): boolean {
  return Boolean(readAccountHint())
}

function readAccountHint(): DriveAccount | undefined {
  try {
    const saved = JSON.parse(localStorage.getItem(accountHintKey) ?? 'null')
    if (typeof saved?.permissionId === 'string' && saved.permissionId &&
      typeof saved.emailAddress === 'string' && saved.emailAddress) return saved
  } catch { /* The browser can block storage. */ }
}

export function forgetDriveAccount() {
  try { localStorage.removeItem(accountHintKey) } catch { /* The browser can block storage. */ }
}

export async function connectDrive(rememberAccount: boolean): Promise<void> {
  const auth = googleWindow.google?.accounts?.oauth2
  if (!auth || !clientId) throw new Error('Google Drive is still loading. Try again.')
  const expected = token?.account ?? (rememberAccount ? readAccountHint() : undefined)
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
    }).requestAccessToken({ prompt: '', ...(expected?.emailAddress && { login_hint: expected.emailAddress }) })
  })
  const details = rememberAccount ? 'permissionId,emailAddress' : 'permissionId'
  const response = await fetch(`https://www.googleapis.com/drive/v3/about?fields=user(${details})`, {
    redirect: 'error', cache: 'no-store', credentials: 'omit', headers: { Authorization: `Bearer ${candidate.value}` },
  })
  if (!response.ok) throw new Error('Google Drive could not confirm your account. Try again.')
  const { user }: { user?: DriveAccount } = await response.json()
  if (!user?.permissionId) throw new Error('Google Drive could not confirm your account. Try again.')
  if (expected && user.permissionId !== expected.permissionId) {
    throw new Error(token ? 'Reconnect with the same Google account. To switch accounts, disconnect Drive first.' :
      'Google returned a different account. Uncheck “Remember my Google account” to choose another account.')
  }
  token = { ...candidate, account: user }
  if (rememberAccount && typeof user.emailAddress === 'string' && user.emailAddress) {
    const { permissionId, emailAddress } = user
    try { localStorage.setItem(accountHintKey, JSON.stringify({ permissionId, emailAddress })) } catch { /* The browser can block storage. */ }
  }
}

export function disconnectDrive() {
  token = undefined
  forgetDriveAccount()
}

export function driveConnected() {
  return Boolean(token && token.expires > Date.now())
}

export const driveSessionExpiry = () => token?.expires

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
  if (response.status === 412) throw new Error('The file changed in Drive. Keep a copy of your work and reload from Drive before saving again.')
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
    throw new Error('Choose an editable file or folder you own in private My Drive.')
  }
  return { file, etag: response.headers.get('ETag') }
}

function fileKind(name: string): DriveDocument['kind'] {
  const extension = name.toLowerCase().split('.').at(-1)
  if (extension === 'sloper') return 'pattern'
  if (extension === 'slm') return 'profile'
  throw new Error('Choose an OpenSloper .sloper pattern or .slm profile.')
}

function checkedSource(source: string, kind: DriveDocument['kind'], name: string): string {
  if (new Blob([source]).size > maxBytes) throw new Error('Keep each DFAB file under 2 MB.')
  if (kind === 'profile') {
    readMeasurementFile(source, '', name)
    return source
  }
  return JSON.stringify({ ...readSloperSource(source), measurementFile: '' })
}

export async function readDriveDocument(id: string): Promise<DriveDocument> {
  const { file } = await metadata(id)
  const kind = fileKind(file.name)
  const revision = file.headRevisionId
  if (!revision || !file.size || Number(file.size) > maxBytes) throw new Error('Choose a DFAB file under 2 MB.')
  const response = await request(`${fileUrl(id)}?alt=media`)
  const source = await response.text()
  if ((await metadata(id)).file.headRevisionId !== revision) throw new Error('The file changed while opening. Try again.')
  checkedSource(source, kind, file.name)
  return { id, filename: file.name, kind, source, revision, legacyShorts: file.appProperties?.dfabShorts === localShorts.identity && matchesLocalShorts(source) }
}

const marked = (key: string, value: string) => `appProperties has { key='${key}' and value='${value}' }`
async function listWorkspaceFiles(filter: string): Promise<DriveFile[]> {
  const files: DriveFile[] = []
  const query = new URLSearchParams({
    q: `trashed = false and 'me' in owners and (${filter})`,
    fields: `files(${fields}),nextPageToken`, orderBy: 'modifiedTime desc', pageSize: '100',
  })
  let pageToken: string | undefined
  do {
    if (pageToken) query.set('pageToken', pageToken)
    const response = await request(`${api}?${query}`)
    const page: { files: DriveFile[]; nextPageToken?: string } = await response.json()
    files.push(...page.files)
    pageToken = page.nextPageToken
  } while (pageToken)
  return files
}

export async function listDriveWorkspace() {
  const files = await listWorkspaceFiles([
    marked(kindProperty, 'pattern'), marked(kindProperty, 'profile'), marked('dfabShorts', localShorts.identity), marked(kindProperty, 'workspace'),
  ].join(' or '))
  const folder = files.find((file) => file.mimeType === folderType && file.appProperties?.[kindProperty] === 'workspace' && file.shared === false && file.capabilities?.canAddChildren)
  const documents = files.filter((file) => file.mimeType !== folderType && file.shared === false)
  return { folder, documents }
}

async function pickDriveItem(folder: boolean): Promise<string | undefined> {
  if (!projectNumber || !pickerKey) throw new Error('Google Picker is not configured.')
  pickerScript ??= loadScript('https://apis.google.com/js/api.js').then(() => new Promise<void>((resolve, reject) => {
    const unavailable = () => reject(new Error('Google Picker could not load. Try again.'))
    if (!googleWindow.gapi) return unavailable()
    googleWindow.gapi.load('picker', { callback: resolve, onerror: unavailable, ontimeout: unavailable, timeout: 10_000 })
  })).catch((error) => { pickerScript = undefined; throw error })
  await pickerScript
  const picker = googleWindow.google?.picker
  if (!picker) throw new Error('Google Picker could not load. Try again.')
  const view = folder ? new picker.DocsView().setIncludeFolders(true).setSelectFolderEnabled(true).setMimeTypes(folderType) : picker.ViewId.DOCS
  return new Promise<string | undefined>((resolve, reject) => {
    new picker.PickerBuilder().addView(view)
      .setOrigin(location.origin).setAppId(projectNumber).setDeveloperKey(pickerKey).setOAuthToken(accessToken())
      .setCallback(({ action, docs }) => {
        if (action === picker.Action.PICKED) resolve(docs?.[0]?.id)
        if (action === picker.Action.CANCEL) resolve(undefined)
        if (action === picker.Action.ERROR) reject(new Error('Google Picker could not open. Try again.'))
      }).build().setVisible(true)
  })
}

async function markDriveItem(id: string, kind: 'pattern' | 'profile' | 'workspace') {
  await request(fileUrl(id), {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ appProperties: { [kindProperty]: kind } }),
  })
}

export async function chooseDriveDocument(): Promise<DriveDocument | undefined> {
  const id = await pickDriveItem(false)
  if (!id) return
  const document = await readDriveDocument(id)
  await markDriveItem(id, document.kind)
  return document
}

export async function chooseDriveFolder(): Promise<DriveFolder | undefined> {
  const id = await pickDriveItem(true)
  if (!id) return
  const { file } = await metadata(id)
  if (file.mimeType !== folderType || !file.capabilities?.canAddChildren) throw new Error('Choose a private folder you can write to.')
  await markDriveItem(id, 'workspace')
  return file
}

export async function createDriveFolder(): Promise<DriveFolder> {
  const response = await request(`${api}?fields=id,name`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'DFAB Sewing Patterns', mimeType: folderType, appProperties: { [kindProperty]: 'workspace' } }),
  })
  return response.json()
}

export async function saveDriveDocument(previous: DriveDocument, source: string): Promise<DriveDocument> {
  const body = checkedSource(source, previous.kind, previous.filename)
  const { file, etag } = await metadata(previous.id)
  if (file.headRevisionId !== previous.revision) {
    throw new Error('The file changed in Drive. Keep a copy of your work and reload from Drive before saving again.')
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

export async function createDriveDocument(folder: DriveFolder, filename: string, source: string): Promise<DriveDocument> {
  const kind = fileKind(filename)
  const contents = checkedSource(source, kind, filename)
  const boundary = crypto.randomUUID()
  const query = new URLSearchParams({ uploadType: 'multipart', fields: 'id,name,headRevisionId' })
  const metadata = JSON.stringify({
    name: filename,
    mimeType: 'application/octet-stream',
    parents: [folder.id],
    appProperties: { [kindProperty]: kind },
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
  const { id, name, headRevisionId }: DriveFile = await response.json()
  if (!id || !headRevisionId) throw new Error('Drive did not confirm the new file. Reload from Drive before trying again.')
  return { id, filename: name, kind, source: contents, revision: headRevisionId }
}
