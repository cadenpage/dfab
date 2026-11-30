export const IMPORTED_STORAGE_KEY = 'dfab.imported-patterns.v1'
export const editorMeasurementsKey = (profileId: string) => `dfab.linked-editor.measurements.${profileId}`

type ProjectDesign = { id: string; designVersion?: string; design?: { source: string; filename: string }; linkedLocalDesign?: boolean }
type Edit = { projectId: string; base: string; revision: string; source: string }
const storeName = 'edits'

export const designBase = (project: ProjectDesign) => project.designVersion ?? project.design?.source ?? ''

export function readBrowserProject(projectId: string) {
  const projects: ProjectDesign[] = JSON.parse(localStorage.getItem(IMPORTED_STORAGE_KEY) ?? '[]')
  const project = projects.find(({ id }) => id === projectId)
  const design = project?.design
  if (!project || project.linkedLocalDesign || typeof design?.source !== 'string' || typeof design.filename !== 'string') {
    throw new Error('Open the project from DFAB to edit it.')
  }
  return { ...design, base: designBase(project) }
}

function openDesignDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('dfab-browser-designs', 1)
    request.onupgradeneeded = () => request.result.createObjectStore(storeName, { keyPath: 'projectId' })
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

export async function readBrowserEdit(projectId: string, base: string): Promise<Edit | undefined> {
  const database = await openDesignDatabase()
  try {
    return await new Promise((resolve, reject) => {
      const request = database.transaction(storeName).objectStore(storeName).get(projectId)
      request.onsuccess = () => resolve(request.result?.base === base ? request.result : undefined)
      request.onerror = () => reject(request.error)
    })
  } finally {
    database.close()
  }
}

export async function saveBrowserEdit(projectId: string, base: string, expected: string | undefined, source: string) {
  const database = await openDesignDatabase()
  try {
    return await new Promise<string>((resolve, reject) => {
      const transaction = database.transaction(storeName, 'readwrite')
      const store = transaction.objectStore(storeName)
      const read = store.get(projectId)
      const revision = crypto.randomUUID()
      let failure: unknown
      transaction.oncomplete = () => resolve(revision)
      transaction.onabort = () => reject(failure ?? transaction.error)
      read.onsuccess = () => {
        try {
          const latest = read.result?.base === base ? read.result.revision : undefined
          if (readBrowserProject(projectId).base !== base || latest !== expected) {
            throw new Error('The design changed in another tab. Save a copy of your edits before reopening the project.')
          }
          store.put({ projectId, base, revision, source } satisfies Edit)
        } catch (error) {
          failure = error
          transaction.abort()
        }
      }
    })
  } finally {
    database.close()
  }
}
