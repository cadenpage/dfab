import { gunzipSync } from 'fflate'
import engineAsset from '../vendor/opensloper/engine_lib.wasm.gz?url&inline'
import workerSource from '../vendor/opensloper/worker.js?raw'

type Reply = { kind: 'loaded' } | { kind: 'reply'; reply: string } | { kind: 'failed'; message: string }
type EngineCall = (method: string, params?: object) => Promise<Record<string, unknown>>

let wasmBytes: Uint8Array<ArrayBuffer> | undefined

export async function withOpenSloper<T>(source: string, use: (call: EngineCall) => Promise<T>, signal?: AbortSignal): Promise<T> {
  wasmBytes ??= gunzipSync(new Uint8Array(await (await fetch(engineAsset)).arrayBuffer())).slice()
  signal?.throwIfAborted()
  const wasmUrl = URL.createObjectURL(new Blob([wasmBytes], { type: 'application/wasm' }))
  const workerUrl = URL.createObjectURL(new Blob([workerSource], { type: 'text/javascript' }))
  let worker: Worker | undefined
  try {
    worker = new Worker(workerUrl, { type: 'module' })
    const engine = worker
    function send(message: object): Promise<Exclude<Reply, { kind: 'failed' }>> {
      signal?.throwIfAborted()
      return new Promise((resolve, reject) => {
        const timer = window.setTimeout(() => finish(new Error('OpenSloper took too long to draft this pattern.')), 15000)
        function finish(error?: unknown) {
          clearTimeout(timer)
          engine.removeEventListener('message', receive)
          engine.removeEventListener('error', stopped)
          signal?.removeEventListener('abort', abort)
          if (error !== undefined) reject(error)
        }
        function abort() { finish(signal?.reason ?? new Error('Draft cancelled.')) }
        function stopped() { finish(new Error('The OpenSloper drafting engine could not run.')) }
        function receive({ data }: MessageEvent<Reply>) {
          if (data.kind === 'failed') finish(new Error(data.message))
          else {
            finish()
            resolve(data)
          }
        }
        engine.addEventListener('message', receive)
        engine.addEventListener('error', stopped)
        signal?.addEventListener('abort', abort, { once: true })
        try { engine.postMessage(message) } catch (error) { finish(error) }
      })
    }

    await send({ kind: 'load', id: 0, url: wasmUrl })
    let id = 0
    const call: EngineCall = async (method, params = {}) => {
      id++
      const answer = await send({ kind: 'call', id, request: JSON.stringify({ jsonrpc: '2.0', id, method, params }) })
      if (answer.kind !== 'reply') throw new Error('OpenSloper did not return a draft response.')
      const { result, error } = JSON.parse(answer.reply)
      if (error) throw new Error(error.message)
      return result
    }
    await call('open', { text: source })
    return await use(call)
  } finally {
    worker?.terminate()
    URL.revokeObjectURL(workerUrl)
    URL.revokeObjectURL(wasmUrl)
  }
}
