export type ApiHealthStatus = 'online' | 'degraded' | 'offline'
export type ToastTone = 'success' | 'error' | 'warning' | 'info'

export class ApiError extends Error {
  readonly status: number
  readonly missing?: unknown
  readonly aborted: boolean

  constructor(message: string, status: number, missing?: unknown, aborted = false) {
    super(message)
    this.name = aborted ? 'AbortError' : 'ApiError'
    this.status = status
    this.missing = missing
    this.aborted = aborted
  }
}

export function isAbortError(error: unknown): boolean {
  if (error instanceof ApiError) return error.aborted
  if (error instanceof Error && error.name === 'AbortError') return true
  if (typeof DOMException !== 'undefined' && error instanceof DOMException) {
    return error.name === 'AbortError'
  }
  return false
}

export function isIdempotentRead(options: RequestInit = {}): boolean {
  const method = (options.method || 'GET').toUpperCase()
  return (method === 'GET' || method === 'HEAD') && options.body === undefined
}

export function isRetryableReadError(error: unknown): boolean {
  if (isAbortError(error)) return false
  if (error instanceof ApiError) {
    return (
      error.status === 0 || error.status === 502 || error.status === 503 || error.status === 504
    )
  }
  return false
}

/**
 * Distinguishes global API unavailability (`offline`), partial read degradation
 * (`degraded`) and isolated operation errors (`null`, keeping global status intact).
 */
export function classifyApiFailure(
  error: unknown,
  options: RequestInit = {},
): ApiHealthStatus | null {
  if (isAbortError(error)) return null
  if (error instanceof ApiError) {
    if (
      error.status === 0 ||
      error.status === 502 ||
      error.status === 503 ||
      error.status === 504
    ) {
      return 'offline'
    }
    // 4xx errors (validation, forbidden, not found, conflict, rate limit) are isolated operation errors.
    if (error.status >= 400 && error.status < 500) {
      return null
    }
    // An isolated write failure (e.g. external provider/action 500) should not mark the whole API offline.
    if (error.status >= 500) {
      return isIdempotentRead(options) ? 'degraded' : null
    }
    return null
  }
  return 'offline'
}

/**
 * Throttles sync clock updates to avoid triggering full App re-renders on every response
 * while preserving immediate updates on first sync, status recovery or minute transitions.
 */
export function shouldUpdateSyncTimestamp(
  previousMs: number | null,
  nowMs: number,
  previousStatus: ApiHealthStatus,
  minIntervalMs = 30_000,
): boolean {
  if (previousMs === null) return true
  if (previousStatus !== 'online') return true
  if (Math.floor(nowMs / 60_000) !== Math.floor(previousMs / 60_000)) return true
  return nowMs - previousMs >= minIntervalMs
}

const ERROR_TOAST_PATTERN =
  /^(erro|falha|não foi possível|nao foi possivel|sessão expirou|a api demorou|credenciais inválidas|acesso negado|sem permissão|inválid)|\b(erro|falha|indisponível|indisponivel|inválid[oa]|invalida|bloquead[oa]|recusad[oa]|excede o limite)\b/i

const WARNING_TOAST_PATTERN =
  /alguns dados não foram carregados|atenção|aviso|pendência|parcial|pausad[oa]|nenhum.*(selecionado|encontrado|veículo)|aguardando|expirad[oa]/i

export function inferToastTone(message: string): ToastTone {
  const clean = message.trim()
  if (!clean) return 'info'
  if (ERROR_TOAST_PATTERN.test(clean)) return 'error'
  if (WARNING_TOAST_PATTERN.test(clean)) return 'warning'
  return 'success'
}

function createAbortApiError(): ApiError {
  return new ApiError('Operação cancelada.', 0, undefined, true)
}

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(createAbortApiError())
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(createAbortApiError())
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export interface ResilientClientConfig {
  baseUrl: string
  fetchImpl?: typeof fetch
  timeoutMs?: number
  maxReadRetries?: number
  baseBackoffMs?: number
  maxBackoffMs?: number
  jitterRatio?: number
}

interface InFlightEntry {
  promise: Promise<unknown>
  controller: AbortController
  subscribers: number
}

/**
 * Shared HTTP client for AutoFlow UI:
 * - Single-flight deduplication for simultaneous identical GET reads
 * - Proper per-caller AbortSignal cancellation without cancelling active siblings
 * - Bounded exponential backoff with jitter for transient GET failures ONLY
 * - Zero automatic retries on writes (POST/PATCH/PUT/DELETE)
 */
export function createResilientRequestClient(config: ResilientClientConfig) {
  const {
    baseUrl,
    fetchImpl = fetch,
    timeoutMs = 20_000,
    maxReadRetries = 2,
    baseBackoffMs = 250,
    maxBackoffMs = 1500,
    jitterRatio = 0.25,
  } = config

  const inFlightGets = new Map<string, InFlightEntry>()

  async function executeSingleAttempt<T>(
    token: string,
    path: string,
    options: RequestInit,
    signal: AbortSignal,
  ): Promise<T> {
    if (signal.aborted) throw createAbortApiError()
    const attemptTimeout = AbortSignal.timeout(timeoutMs)
    const combinedSignal = AbortSignal.any([signal, attemptTimeout])
    let response: Response
    try {
      response = await fetchImpl(`${baseUrl}${path}`, {
        ...options,
        signal: combinedSignal,
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...options.headers,
        },
      })
    } catch (error) {
      if (signal.aborted) throw createAbortApiError()
      const timedOut =
        attemptTimeout.aborted ||
        (error instanceof Error && ['TimeoutError', 'AbortError'].includes(error.name))
      throw new ApiError(
        timedOut
          ? 'A API demorou para responder. Verifique se o AutoFlow está em execução e tente novamente.'
          : 'Não foi possível conectar à API. Confira os serviços 3333/5173 e a conexão do painel.',
        0,
      )
    }

    const data = (await response.json().catch(() => ({}))) as { error?: string; missing?: unknown }
    if (!response.ok) {
      throw new ApiError(
        data.error || 'Não foi possível concluir a operação.',
        response.status,
        data.missing,
      )
    }
    return data as T
  }

  async function executeWithPolicy<T>(
    token: string,
    path: string,
    options: RequestInit,
    signal: AbortSignal,
  ): Promise<T> {
    const retryable = isIdempotentRead(options)
    const maxAttempts = retryable ? 1 + maxReadRetries : 1

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        return await executeSingleAttempt<T>(token, path, options, signal)
      } catch (error) {
        const hasMoreAttempts = attempt + 1 < maxAttempts
        if (!retryable || !hasMoreAttempts || !isRetryableReadError(error)) {
          throw error
        }
        const rawDelay = Math.min(maxBackoffMs, baseBackoffMs * 2 ** attempt)
        const jitter = Math.round(rawDelay * jitterRatio * Math.random())
        await sleepWithSignal(rawDelay + jitter, signal)
      }
    }
    throw new ApiError('Não foi possível concluir a operação.', 0)
  }

  function request<T>(token: string, path: string, options: RequestInit = {}): Promise<T> {
    const callerSignal = options.signal ?? undefined
    if (callerSignal?.aborted) {
      return Promise.reject(createAbortApiError())
    }

    const canDedupe = isIdempotentRead(options) && !options.headers && options.cache === undefined
    if (!canDedupe) {
      const controller = new AbortController()
      const onCallerAbort = () => controller.abort()
      callerSignal?.addEventListener('abort', onCallerAbort, { once: true })
      return executeWithPolicy<T>(token, path, options, controller.signal).finally(() => {
        callerSignal?.removeEventListener('abort', onCallerAbort)
      })
    }

    const key = `${token}\0${path}`
    let entry = inFlightGets.get(key)
    if (!entry) {
      const controller = new AbortController()
      const promise = executeWithPolicy<T>(token, path, options, controller.signal).finally(() => {
        if (inFlightGets.get(key)?.controller === controller) {
          inFlightGets.delete(key)
        }
      })
      entry = { promise, controller, subscribers: 0 }
      inFlightGets.set(key, entry)
    }

    const activeEntry = entry
    activeEntry.subscribers++

    if (!callerSignal) {
      return (activeEntry.promise as Promise<T>).finally(() => {
        activeEntry.subscribers = Math.max(0, activeEntry.subscribers - 1)
      })
    }

    return new Promise<T>((resolve, reject) => {
      let settled = false
      const cleanup = () => {
        callerSignal.removeEventListener('abort', onAbort)
        activeEntry.subscribers = Math.max(0, activeEntry.subscribers - 1)
        if (activeEntry.subscribers === 0 && !activeEntry.controller.signal.aborted) {
          activeEntry.controller.abort()
        }
      }
      const onAbort = () => {
        if (settled) return
        settled = true
        cleanup()
        reject(createAbortApiError())
      }
      callerSignal.addEventListener('abort', onAbort, { once: true })
      ;(activeEntry.promise as Promise<T>).then(
        (value) => {
          if (settled) return
          settled = true
          callerSignal.removeEventListener('abort', onAbort)
          activeEntry.subscribers = Math.max(0, activeEntry.subscribers - 1)
          resolve(value)
        },
        (error) => {
          if (settled) return
          settled = true
          callerSignal.removeEventListener('abort', onAbort)
          activeEntry.subscribers = Math.max(0, activeEntry.subscribers - 1)
          reject(error)
        },
      )
    })
  }

  return {
    request,
    inFlightCount: () => inFlightGets.size,
  }
}
