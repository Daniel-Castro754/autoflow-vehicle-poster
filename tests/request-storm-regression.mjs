import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  ApiError,
  classifyApiFailure,
  createResilientRequestClient,
  inferToastTone,
  isAbortError,
  isIdempotentRead,
  isRetryableReadError,
  shouldUpdateSyncTimestamp,
} from '../src/api-client.ts'

const read = (file) => readFileSync(new URL('../' + file, import.meta.url), 'utf8')

// ---------------------------------------------------------------------------
// 1. Structural guards against request storms & unstable callback loops
// ---------------------------------------------------------------------------
const app = read('src/App.tsx')
const vehicles = read('src/Vehicles.tsx')
const views = read('src/Views.tsx')
const readiness = read('server/services/system-readiness.ts')

assert(
  app.includes('const notify = useCallback('),
  'App.tsx must stabilize notify with useCallback',
)
assert(
  app.includes('toastTimerRef'),
  'App.tsx must manage toast timer cancellation and unmount cleanup',
)
assert(
  app.includes('notify={notify}'),
  'App.tsx must pass stable notify callback to VehiclesView instead of inline function',
)
assert(
  !app.includes('notify={(message) =>'),
  'Inline notify arrow function in App.tsx re-triggers VehiclesView fetch effects',
)
assert(
  app.includes('shouldUpdateSyncTimestamp('),
  'App.tsx must throttle lastSyncedAt updates instead of re-rendering root on every response',
)
assert(
  !app.includes('setLastSyncedAt(Date.now())\n        return result'),
  'api() must not unconditionally call setLastSyncedAt(Date.now()) on every response',
)
assert(
  app.includes('toast--${toast.tone}') && app.includes('data-tone={toast.tone}'),
  'App.tsx must render distinct semantic toast tones instead of always showing a green check',
)
assert(
  vehicles.includes('const notifyRef = useRef(notify)') &&
    vehicles.includes('const controller = new AbortController()') &&
    vehicles.includes('controller.abort()') &&
    vehicles.includes('[api, deferredQuery, status, page, refreshVersion]'),
  'Vehicles.tsx must abort stale queries and isolate notify via ref without disabling ESLint',
)
assert(
  !vehicles.includes('eslint-disable') && !app.includes('eslint-disable'),
  'Do not suppress react-hooks ESLint rules to hide unstable dependencies',
)
assert(
  views.includes('bumpRefresh: false'),
  'PublicationsView must not double-fetch paged queue and listing expiry on initial mount',
)
assert(
  readiness.includes('deepseek_api_key deepseek') &&
    readiness.includes("aiPreference === 'deepseek'"),
  'system-readiness.ts must evaluate DeepSeek key and preference consistently with AI Center',
)

// ---------------------------------------------------------------------------
// 2. Single-flight deduplication for simultaneous identical GET reads
// ---------------------------------------------------------------------------
{
  let networkCalls = 0
  let releaseResponse
  const gate = new Promise((resolve) => {
    releaseResponse = resolve
  })
  const client = createResilientRequestClient({
    baseUrl: '/api',
    fetchImpl: async () => {
      networkCalls++
      await gate
      return new Response(JSON.stringify({ vehicles: [{ id: 1 }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    },
  })

  const promises = Array.from({ length: 10 }, () =>
    client.request('tok-1', '/vehicles/paged?page=1&limit=25'),
  )
  assert.equal(client.inFlightCount(), 1, '10 simultaneous identical GETs must coalesce to 1')
  assert.equal(networkCalls, 1, 'Only 1 underlying network fetch may fire')
  releaseResponse()
  const results = await Promise.all(promises)
  assert.equal(results.length, 10)
  assert.equal(results[9].vehicles[0].id, 1)
  assert.equal(client.inFlightCount(), 0, 'In-flight entry must be cleaned up after settlement')
}

// ---------------------------------------------------------------------------
// 3. Per-caller AbortSignal cancellation without disrupting active siblings
// ---------------------------------------------------------------------------
{
  let abortedUpstream = false
  let resolveFetch
  const client = createResilientRequestClient({
    baseUrl: '/api',
    fetchImpl: (_url, init) =>
      new Promise((resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          abortedUpstream = true
          reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }))
        })
        resolveFetch = () =>
          resolve(
            new Response(JSON.stringify({ ok: true }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            }),
          )
      }),
  })

  const c1 = new AbortController()
  const c2 = new AbortController()
  const p1 = client.request('tok-1', '/vehicles/summary', { signal: c1.signal })
  const p2 = client.request('tok-1', '/vehicles/summary', { signal: c2.signal })
  c1.abort()
  await assert.rejects(p1, (err) => isAbortError(err))
  assert.equal(abortedUpstream, false, 'Aborting one caller must not abort shared active sibling')
  resolveFetch()
  assert.deepEqual(await p2, { ok: true })

  // When the sole caller aborts, upstream fetch MUST abort immediately.
  abortedUpstream = false
  const c3 = new AbortController()
  const p3 = client.request('tok-1', '/vehicles/summary?v=2', { signal: c3.signal })
  c3.abort()
  await assert.rejects(p3, (err) => isAbortError(err))
  assert.equal(abortedUpstream, true, 'Aborting the last caller must abort upstream fetch')
}

// ---------------------------------------------------------------------------
// 4. Bounded read backoff retry (GET only) & strict NO-retry on writes
// ---------------------------------------------------------------------------
{
  let attempts = 0
  const client = createResilientRequestClient({
    baseUrl: '/api',
    maxReadRetries: 2,
    baseBackoffMs: 10,
    maxBackoffMs: 30,
    jitterRatio: 0,
    fetchImpl: async () => {
      attempts++
      if (attempts < 3) {
        return new Response(JSON.stringify({ error: 'Temporariamente indisponível' }), {
          status: 503,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({ recovered: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    },
  })
  const res = await client.request('tok-1', '/vehicles/summary')
  assert.deepEqual(res, { recovered: true })
  assert.equal(attempts, 3, 'Transient 503 on GET must recover within bounded retries')

  // Permanent 503 stops after 1 + maxReadRetries (no infinite retry storm).
  let permanentAttempts = 0
  const permanentClient = createResilientRequestClient({
    baseUrl: '/api',
    maxReadRetries: 2,
    baseBackoffMs: 5,
    maxBackoffMs: 15,
    jitterRatio: 0,
    fetchImpl: async () => {
      permanentAttempts++
      return new Response(JSON.stringify({ error: 'Down' }), { status: 503 })
    },
  })
  await assert.rejects(
    permanentClient.request('tok-1', '/vehicles/summary'),
    (err) => err instanceof ApiError && err.status === 503,
  )
  assert.equal(permanentAttempts, 3, 'Retries must be strictly bounded to 1 + maxReadRetries')

  // 4xx on GET must NOT retry.
  let clientErrorAttempts = 0
  const clientErrClient = createResilientRequestClient({
    baseUrl: '/api',
    maxReadRetries: 2,
    baseBackoffMs: 5,
    fetchImpl: async () => {
      clientErrorAttempts++
      return new Response(JSON.stringify({ error: 'Filtro inválido' }), { status: 400 })
    },
  })
  await assert.rejects(
    clientErrClient.request('tok-1', '/vehicles/paged?page=abc'),
    (err) => err instanceof ApiError && err.status === 400,
  )
  assert.equal(clientErrorAttempts, 1, '4xx errors must never retry')

  // Writes (POST/PATCH/PUT/DELETE) must NEVER auto-retry even on 503 or network failure!
  for (const method of ['POST', 'PATCH', 'PUT', 'DELETE']) {
    let writeAttempts = 0
    const writeClient = createResilientRequestClient({
      baseUrl: '/api',
      maxReadRetries: 2,
      baseBackoffMs: 5,
      fetchImpl: async () => {
        writeAttempts++
        return new Response(JSON.stringify({ error: 'Service unavailable' }), { status: 503 })
      },
    })
    assert.equal(isIdempotentRead({ method }), false)
    await assert.rejects(
      writeClient.request('tok-1', '/vehicles', { method, body: JSON.stringify({ test: 1 }) }),
      (err) => err instanceof ApiError && err.status === 503,
    )
    assert.equal(writeAttempts, 1, `${method} write must NEVER auto-retry without idempotency`)
  }
}

// ---------------------------------------------------------------------------
// 5. Global API status classification, sync clock throttling & toast tones
// ---------------------------------------------------------------------------
assert.equal(classifyApiFailure(new ApiError('Cancelada', 0, undefined, true)), null)
assert.equal(classifyApiFailure(new ApiError('Offline', 0)), 'offline')
assert.equal(classifyApiFailure(new ApiError('503', 503)), 'offline')
assert.equal(classifyApiFailure(new ApiError('502', 502)), 'offline')
assert.equal(classifyApiFailure(new ApiError('504', 504)), 'offline')
assert.equal(classifyApiFailure(new ApiError('Bad request', 400), { method: 'POST' }), null)
assert.equal(classifyApiFailure(new ApiError('Conflict', 409), { method: 'POST' }), null)
assert.equal(classifyApiFailure(new ApiError('Not found', 404), { method: 'GET' }), null)
assert.equal(
  classifyApiFailure(new ApiError('Isolated write failure', 500), { method: 'POST' }),
  null,
  'Isolated write 500 must not mark global API offline',
)
assert.equal(
  classifyApiFailure(new ApiError('Read partial error', 500), { method: 'GET' }),
  'degraded',
  'Read 500 must report degraded rather than full offline',
)
assert.equal(isRetryableReadError(new ApiError('Offline', 0)), true)
assert.equal(isRetryableReadError(new ApiError('503', 503)), true)
assert.equal(isRetryableReadError(new ApiError('400', 400)), false)
assert.equal(isRetryableReadError(new ApiError('Aborted', 0, undefined, true)), false)

const t0 = Date.UTC(2026, 10, 30, 20, 10, 5)
assert.equal(shouldUpdateSyncTimestamp(null, t0, 'online'), true)
assert.equal(shouldUpdateSyncTimestamp(t0, t0 + 100, 'online'), false)
assert.equal(shouldUpdateSyncTimestamp(t0, t0 + 10_000, 'online'), false)
assert.equal(shouldUpdateSyncTimestamp(t0, t0 + 30_000, 'online'), true)
assert.equal(shouldUpdateSyncTimestamp(t0, Date.UTC(2026, 10, 30, 20, 11, 0), 'online'), true)
assert.equal(shouldUpdateSyncTimestamp(t0, t0 + 100, 'offline'), true)
assert.equal(shouldUpdateSyncTimestamp(t0, t0 + 100, 'degraded'), true)

assert.equal(inferToastTone('Erro ao carregar veículos'), 'error')
assert.equal(inferToastTone('Não foi possível atualizar o perfil.'), 'error')
assert.equal(inferToastTone('Falha na importação. Gere uma nova prévia.'), 'error')
assert.equal(inferToastTone('Alguns dados não foram carregados (2/5).'), 'warning')
assert.equal(inferToastTone('Automação do perfil pausada.'), 'warning')
assert.equal(inferToastTone('Vendedor adicionado'), 'success')
assert.equal(inferToastTone('Perfil Brave atualizado.'), 'success')

console.log(
  '✓ Request storm regression: stable callbacks, AbortSignal isolation, single-flight GETs, bounded read backoff, no write retries, global status classification and semantic toasts',
)
