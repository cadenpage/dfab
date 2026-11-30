import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { isAbsolute, resolve } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { unzipSync } from 'fflate'
import { defineConfig, loadEnv, normalizePath, transformWithEsbuild } from 'vite'
import type { Connect, Plugin } from 'vite'
import { viteSingleFile } from 'vite-plugin-singlefile'
import { localShorts, matchesLocalShorts } from './src/local-design.ts'

const maxDesignBytes = 2_000_000
const versionOf = (contents: Buffer) => `"${createHash('sha256').update(contents).digest('hex')}"`
const editorTypes: Record<string, string> = {
  html: 'text/html', js: 'text/javascript', mjs: 'text/javascript', css: 'text/css', svg: 'image/svg+xml',
  wasm: 'application/wasm', sloper: 'application/json', slm: 'application/json', txt: 'text/plain',
}

async function loadEditorAssets(root: string): Promise<Record<string, Uint8Array>> {
  const vendor = resolve(root, 'vendor/opensloper')
  const browserStore = resolve(root, 'src/browser-designs.ts')
  const [distribution, worker, bridge, engine, license, sourceNotice, storeSource] = await Promise.all([
    readFile(resolve(vendor, 'editor-assets.zip')), readFile(resolve(vendor, 'worker.js')),
    readFile(resolve(vendor, 'dfab-bridge.mjs')), readFile(resolve(vendor, 'engine_lib.wasm.gz')),
    readFile(resolve(vendor, 'LICENSE')), readFile(resolve(vendor, 'README.md')), readFile(browserStore, 'utf8'),
  ])
  const assets = unzipSync(distribution)
  const html = Buffer.from(assets['index.html']).toString('utf8')
  const main = Buffer.from(assets['main.js']).toString('utf8')
  const entry = /main\(\)\.catch\(showFailure\);\s*$/
  if (!html.includes('src="main.js"') || !entry.test(main)) throw new Error('Unexpected OpenSloper entry point')
  const { code } = await transformWithEsbuild(storeSource, browserStore, { format: 'esm', target: 'es2022' })
  return {
    ...assets,
    'index.html': Buffer.from(html.replace('src="main.js"', 'src="dfab-bridge.mjs"').replace('<link rel="manifest" href="manifest.webmanifest" />', '')),
    'main.js': Buffer.from(main.replace(entry, 'export { DesignApp, Engine, parseTables, showMessage, showFailure };')),
    'worker.js': worker,
    'dfab-bridge.mjs': bridge,
    'browser-designs.mjs': Buffer.from(code),
    'engine_lib.wasm': gunzipSync(engine),
    'LICENSE.txt': license,
    'SOURCE.txt': sourceNotice,
  }
}

function mountLocalDesign(server: { config: { root: string }; middlewares: Connect.Server }, shortsFile?: string) {
  const path = shortsFile ?? resolve(server.config.root, localShorts.path)
  const vendor = resolve(server.config.root, 'vendor/opensloper')
  let editorAssets: Promise<Record<string, Uint8Array>> | undefined
  let writes: Promise<unknown> = Promise.resolve()

  server.middlewares.use(async (request, response, next) => {
    const url = request.url?.split('?')[0] ?? ''
    const editorAsset = url.startsWith(localShorts.editor) ? url.slice(localShorts.editor.length) || 'index.html' : undefined
    if (url !== localShorts.endpoint && editorAsset === undefined) return next()

    const finish = (status: number) => {
      response.statusCode = status
      response.end()
    }
    const host = request.headers.host?.toLowerCase()
    const localHost = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/.test(host ?? '')
    const localClient = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(request.socket.remoteAddress ?? '')
    const fetchSite = request.headers['sec-fetch-site']
    const origin = request.headers.origin
    response.setHeader('Cache-Control', 'no-store')
    response.setHeader('X-Content-Type-Options', 'nosniff')
    if (!localHost || !localClient || (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') ||
        (origin && origin !== `http://${host}` && origin !== `https://${host}`)) return finish(403)

    try {
      if (editorAsset !== undefined) {
        if (request.method !== 'GET') return finish(405)
        let contents: Uint8Array
        if (editorAsset === 'engine_lib.wasm' && request.headers['accept-encoding']?.includes('gzip')) {
          response.setHeader('Content-Encoding', 'gzip')
          response.setHeader('Vary', 'Accept-Encoding')
          contents = await readFile(resolve(vendor, 'engine_lib.wasm.gz'))
        } else {
          editorAssets ??= loadEditorAssets(server.config.root)
          const assets = await editorAssets
          if (!Object.hasOwn(assets, editorAsset)) return finish(404)
          contents = assets[editorAsset]
        }
        response.setHeader('Content-Type', editorTypes[editorAsset.split('.').pop() ?? ''] ?? 'application/octet-stream')
        response.end(contents)
        return
      }

      if (request.method === 'PUT') {
        if (!origin) return finish(403)
        if (request.headers['content-type']?.split(';')[0] !== 'application/json') return finish(415)
        const expected = request.headers['if-match']
        if (!expected) return finish(428)
        if (Number(request.headers['content-length']) > maxDesignBytes) return finish(413)
        const chunks: Buffer[] = []
        let received = 0
        for await (const chunk of request.iterator({ destroyOnReturn: false })) {
          received += chunk.length
          if (received > maxDesignBytes) {
            request.resume()
            return finish(413)
          }
          chunks.push(chunk)
        }
        const contents = Buffer.concat(chunks)
        if (!matchesLocalShorts(contents.toString('utf8'))) return finish(422)

        const save = writes.then(async () => {
          if (versionOf(await readFile(path)) !== expected) return finish(412)
          const temporary = `${path}.${randomUUID()}.tmp`
          try {
            await writeFile(temporary, contents, { flag: 'wx', mode: (await stat(path)).mode & 0o777 })
            if (versionOf(await readFile(path)) !== expected) return finish(412)
            await rename(temporary, path)
          } finally {
            await rm(temporary, { force: true })
          }
          response.setHeader('ETag', versionOf(contents))
          finish(204)
        })
        writes = save.catch(() => {})
        await save
        return
      }

      if (request.method !== 'GET') return finish(405)
      const contents = await readFile(path)
      if (contents.length > maxDesignBytes) return finish(413)
      response.setHeader(localShorts.header, localShorts.filename)
      response.setHeader('Content-Type', 'application/json; charset=utf-8')
      response.setHeader('ETag', versionOf(contents))
      response.end(contents)
    } catch (error) {
      finish((error as NodeJS.ErrnoException).code === 'ENOENT' ? 404 : 500)
    }
  })
}

function staticEditorPlugin(): Plugin {
  let root: string
  return {
    name: 'dfab-static-opensloper',
    apply: 'build',
    enforce: 'post',
    configResolved: (config) => { root = config.root },
    generateBundle: {
      order: 'post',
      async handler() {
        for (const [name, source] of Object.entries(await loadEditorAssets(root))) {
          this.emitFile({ type: 'asset', fileName: localShorts.editor.slice(1) + name, source })
        }
      },
    },
  }
}

export default defineConfig(({ command, mode }) => {
  const shortsFile = command === 'serve'
    ? loadEnv(mode, process.cwd(), 'DFAB_SHORTS_FILE').DFAB_SHORTS_FILE?.trim()
    : undefined
  if (shortsFile && !isAbsolute(shortsFile)) throw new Error('DFAB_SHORTS_FILE must be an absolute path.')

  const deny = ['.env', '.env.*', '*.{crt,pem}', '**/.git/**', '**/local-designs/**']
  if (shortsFile) deny.push(normalizePath(shortsFile), `${normalizePath(shortsFile)}.*.tmp`)
  const localEstimates = resolve('local-designs/starter-estimates.json')
  const estimates = mode !== 'hosted' && existsSync(localEstimates)
    ? JSON.stringify(JSON.parse(readFileSync(localEstimates, 'utf8')))
    : 'undefined'
  const pickerKey = mode === 'hosted' ? '' : loadEnv(mode, process.cwd(), 'DFAB_LOCAL_GOOGLE_PICKER_KEY').DFAB_LOCAL_GOOGLE_PICKER_KEY ?? ''

  return {
    base: './',
    define: { __DFAB_LOCAL_ESTIMATES__: estimates, __DFAB_LOCAL_PICKER_KEY__: JSON.stringify(pickerKey) },
    server: { fs: { deny } },
    plugins: [
      {
        name: 'dfab-local-design',
        configureServer: (server) => mountLocalDesign(server, shortsFile || undefined),
        configurePreviewServer: (server) => mountLocalDesign(server, shortsFile || undefined),
      },
      {
        name: 'strip-source-file-launcher',
        apply: 'build',
        transformIndexHtml: {
          order: 'pre',
          handler: (html) => html.replace(/<script id="open-built-workbench">[\s\S]*?<\/script>/, ''),
        },
      },
      viteSingleFile({ removeViteModuleLoader: true }),
      staticEditorPlugin(),
    ],
  }
})
