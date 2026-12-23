if (typeof globalThis.importScripts === 'function') {
  if (!globalThis.AUTOFLOW_EXTENSION_BUILD) {
    try {
      globalThis.importScripts('build-info.js')
    } catch {
      // Fallback when build-info.js is absent in minimal unit test environments.
    }
  }
  if (!globalThis.AUTOFLOW_SELECTOR_CONFIG) {
    try {
      globalThis.importScripts('selector-config.js')
    } catch {
      // Fallback when executed outside a browser service worker context (e.g. unit tests).
    }
  }
}

const API_ORIGIN = 'http://127.0.0.1:3333'
const API = `${API_ORIGIN}/api`
const HEARTBEAT_ALARM = 'autoflow-heartbeat'
const MAX_LOCAL_EXECUTION_MS = 15 * 60 * 1000
const MAX_PENDING_COMMAND_START_MS = 3 * 60 * 1000
const MANAGED_APPLICATION_TTL_MS = 5 * 60 * 1000
const DISPATCH_FAILED_BACKOFF_MS = 2 * 60 * 1000
const MAX_DISPATCH_FAILED_AUTO_RECOVERIES = 3
const MAX_COMMAND_INIT_ATTEMPTS = 3
const MAX_ACTIVE_COMMAND_INIT_MS = 3 * 60 * 1000
const NAVIGATION_LOOP_WINDOW_MS = 60 * 1000
const MAX_NAVIGATIONS_PER_WINDOW = 3
let queueConsumerRunning = false
let manualLaunchRunning = false
let refreshInFlight = null
let recoveryInFlight = null
let stagedPolicyReceipt = null
let managedApplication = null
let stagedPresenceSequence = 0
let initializingCommandUid = null
const lastSentDiagnosticDigestByAccount = new Map()
const knownMarketplaceTabIds = new Set()
const programmaticallyClosedTabIds = new Set()

function loadedRuntimeVersions() {
  let extensionVersion = ''
  try {
    extensionVersion = String(chrome.runtime?.getManifest?.()?.version || '')
      .trim()
      .slice(0, 50)
  } catch {
    // Manifest unavailable in isolated mock environments.
  }
  const build = globalThis.AUTOFLOW_EXTENSION_BUILD || null
  const selectorConfigVersion = String(
    globalThis.AUTOFLOW_SELECTOR_CONFIG?.version || build?.selectorConfigVersion || '',
  )
    .trim()
    .slice(0, 50)
  const executionEngineVersion = String(build?.executionEngineVersion || '')
    .trim()
    .slice(0, 50)
  const evidenceContractVersion = String(build?.evidenceContractVersion || '')
    .trim()
    .slice(0, 50)
  const buildCommit = String(build?.buildCommit || '')
    .trim()
    .slice(0, 40)
  const buildFingerprint = String(build?.buildFingerprint || '')
    .trim()
    .slice(0, 64)
  const componentHashes =
    build?.componentHashes && typeof build.componentHashes === 'object'
      ? build.componentHashes
      : undefined
  return {
    extensionVersion,
    selectorConfigVersion,
    executionEngineVersion,
    evidenceContractVersion,
    buildCommit,
    buildFingerprint,
    componentHashes,
  }
}

function runtimeBuildPayload() {
  const v = loadedRuntimeVersions()
  return {
    ...(v.extensionVersion ? { extensionVersion: v.extensionVersion } : {}),
    ...(v.selectorConfigVersion ? { selectorConfigVersion: v.selectorConfigVersion } : {}),
    ...(v.executionEngineVersion ? { executionEngineVersion: v.executionEngineVersion } : {}),
    ...(v.evidenceContractVersion ? { evidenceContractVersion: v.evidenceContractVersion } : {}),
    ...(v.buildCommit ? { buildCommit: v.buildCommit } : {}),
    ...(v.buildFingerprint ? { buildFingerprint: v.buildFingerprint } : {}),
    ...(v.componentHashes ? { componentHashes: v.componentHashes } : {}),
  }
}

// Only the extension process uses the refresh secret; content scripts never receive it.
// A single in-flight rotation prevents racing requests from invalidating each other.
async function refreshSession() {
  if (refreshInFlight) return refreshInFlight
  refreshInFlight = (async () => {
    const { refreshToken } = await chrome.storage.local.get('refreshToken')
    if (!refreshToken) {
      await chrome.storage.local.set({ authNeeded: true })
      return null
    }
    let response
    try {
      response = await fetchWithRetry(
        `${API}/auth/extension/refresh`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ refreshToken }),
        },
        { attempts: 1, timeoutMs: 8000 },
      )
    } catch {
      // A temporary API outage must not log out the extension.
      return null
    }
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) {
        const current = await chrome.storage.local.get(['refreshToken', 'activeAccountId'])
        if (current.refreshToken === refreshToken) {
          await chrome.storage.local.remove(['token', 'refreshToken'])
          await chrome.storage.local.set({
            autoRun: false,
            autoRunManuallyPaused: true,
            authNeeded: true,
            localPauseReason: {
              accountId: current.activeAccountId,
              code: 'authentication_required',
            },
          })
        }
      }
      return null
    }
    const next = await response.json()
    if (!next.token || !next.refreshToken) return null
    // Do not restore credentials after an intervening logout or new login.
    if ((await chrome.storage.local.get('refreshToken')).refreshToken !== refreshToken) return null
    await chrome.storage.local.set({
      token: next.token,
      refreshToken: next.refreshToken,
      authNeeded: false,
    })
    return next.token
  })()
  try {
    return await refreshInFlight
  } finally {
    refreshInFlight = null
  }
}

async function authorizedFetch(url, options = {}, retryOptions = { attempts: 1 }) {
  const state = await chrome.storage.local.get('token')
  let token = state.token || (await refreshSession())
  if (!token) return new Response('{}', { status: 401 })
  const request = (value) =>
    fetchWithRetry(
      url,
      {
        ...options,
        headers: { ...(options.headers || {}), Authorization: 'Bearer ' + value },
      },
      retryOptions,
    )
  let response = await request(token)
  if (response.status === 401) {
    token = await refreshSession()
    if (token) response = await request(token)
  }
  return response
}

async function recordTabClosureEvent(code, context = {}) {
  try {
    const { tabClosureHistory } = await chrome.storage.local.get('tabClosureHistory')
    const history = Array.isArray(tabClosureHistory) ? tabClosureHistory : []
    const entry = {
      code,
      at: Date.now(),
      ...(Number.isInteger(context.tabId) ? { tabId: context.tabId } : {}),
      ...(Number.isSafeInteger(context.jobId) && context.jobId > 0 ? { jobId: context.jobId } : {}),
      ...(Number.isSafeInteger(context.accountId) && context.accountId > 0
        ? { accountId: context.accountId }
        : {}),
      ...(typeof context.commandUid === 'string' && context.commandUid
        ? { commandUid: context.commandUid.slice(0, 120) }
        : {}),
      ...(typeof context.commandPurpose === 'string' && context.commandPurpose
        ? { commandPurpose: context.commandPurpose.slice(0, 32) }
        : {}),
      ...(typeof context.stage === 'string' && context.stage
        ? { stage: context.stage.slice(0, 40) }
        : {}),
      ...(typeof context.reason === 'string' && context.reason
        ? { reason: context.reason.slice(0, 80) }
        : {}),
      ...(typeof context.error === 'string' && context.error
        ? { error: context.error.slice(0, 120) }
        : {}),
    }
    history.push(entry)
    await chrome.storage.local.set({ tabClosureHistory: history.slice(-20) })
  } catch {
    /* telemetry best-effort */
  }
}

async function safeRemoveTab(tabId, context = {}) {
  if (!Number.isInteger(tabId) || tabId < 1 || typeof chrome.tabs?.remove !== 'function') {
    return { requested: false, closed: false, tabId, error: 'invalid_tab_or_api' }
  }
  if (programmaticallyClosedTabIds.size > 100) programmaticallyClosedTabIds.clear()
  programmaticallyClosedTabIds.add(tabId)
  knownMarketplaceTabIds.delete(tabId)
  await recordTabClosureEvent('execution_tab_close_requested', { ...context, tabId })
  try {
    await chrome.tabs.remove(tabId)
    await recordTabClosureEvent('execution_tab_closed', { ...context, tabId })
    return { requested: true, closed: true, tabId }
  } catch (error) {
    programmaticallyClosedTabIds.delete(tabId)
    const errorMsg = String(error?.message || error || 'tab_remove_failed').slice(0, 120)
    await recordTabClosureEvent('execution_tab_close_failed', {
      ...context,
      tabId,
      error: errorMsg,
    })
    return { requested: true, closed: false, tabId, error: errorMsg }
  }
}

async function recordNavigationTelemetry(entry) {
  try {
    const { navigationTelemetry } = await chrome.storage.local.get('navigationTelemetry')
    const history = Array.isArray(navigationTelemetry) ? navigationTelemetry : []
    const sanitized = {
      at: Date.now(),
      ...(Number.isSafeInteger(entry.accountId) && entry.accountId > 0
        ? { accountId: entry.accountId }
        : {}),
      ...(Number.isSafeInteger(entry.jobId) && entry.jobId > 0 ? { jobId: entry.jobId } : {}),
      ...(typeof entry.commandUid === 'string' && entry.commandUid
        ? { commandUid: entry.commandUid.slice(0, 120) }
        : {}),
      ...(Number.isSafeInteger(entry.tabId) && entry.tabId > 0 ? { tabId: entry.tabId } : {}),
      ...(typeof entry.documentId === 'string' && entry.documentId
        ? { documentId: entry.documentId.slice(0, 120) }
        : {}),
      ...(typeof entry.navReason === 'string' && entry.navReason
        ? { navReason: entry.navReason.slice(0, 64) }
        : {}),
      ...(typeof entry.component === 'string' && entry.component
        ? { component: entry.component.slice(0, 48) }
        : {}),
      ...(Number.isSafeInteger(entry.attempts) && entry.attempts >= 0
        ? { attempts: entry.attempts }
        : {}),
      ...(typeof entry.previousStage === 'string' && entry.previousStage
        ? { previousStage: entry.previousStage.slice(0, 64) }
        : {}),
      ...(typeof entry.executionStage === 'string' && entry.executionStage
        ? { executionStage: entry.executionStage.slice(0, 64) }
        : {}),
      ...(Number.isSafeInteger(entry.elapsedMs) && entry.elapsedMs >= 0
        ? { elapsedMs: entry.elapsedMs }
        : {}),
      ...(typeof entry.buildFingerprint === 'string' && entry.buildFingerprint
        ? { buildFingerprint: entry.buildFingerprint.slice(0, 64) }
        : {}),
      ...(typeof entry.abortReason === 'string' && entry.abortReason
        ? { abortReason: entry.abortReason.slice(0, 64) }
        : {}),
    }
    const next = [...history, sanitized].slice(-40)
    await chrome.storage.local.set({ navigationTelemetry: next })
    return next
  } catch {
    return []
  }
}

async function checkAndRecordNavigationBudget(accountId, cmd, meta = {}) {
  const now = Date.now()
  const { navigationWindow } = await chrome.storage.local.get('navigationWindow')
  const recent = (Array.isArray(navigationWindow) ? navigationWindow : []).filter(
    (item) => Number.isFinite(item?.at) && now - item.at <= NAVIGATION_LOOP_WINDOW_MS,
  )
  const matching = recent.filter(
    (item) =>
      item.accountId === accountId &&
      (item.commandUid === cmd.commandUid || item.jobId === cmd.jobId),
  )
  const attempts = matching.length + 1
  const earliestAt = matching.length ? matching[0].at : now
  const elapsedMs = Math.max(0, now - earliestAt)
  const buildFingerprint = loadedRuntimeVersions().buildFingerprint
  if (matching.length >= MAX_NAVIGATIONS_PER_WINDOW) {
    const telemetry = {
      accountId,
      jobId: cmd.jobId,
      commandUid: cmd.commandUid,
      tabId: meta.tabId || 0,
      documentId: meta.documentId || '',
      navReason: meta.navReason || 'command_init_tab',
      component: meta.component || 'background.consumeManagedCommand',
      attempts,
      previousStage: meta.previousStage || meta.executionStage || '',
      executionStage: 'init_aborted',
      elapsedMs,
      buildFingerprint,
      abortReason: 'navigation_loop_detected',
    }
    await recordNavigationTelemetry(telemetry)
    await recordConsumerDecision(accountId, 'navigation_loop_detected', telemetry)
    return { allowed: false, attempts, elapsedMs, abortReason: 'navigation_loop_detected' }
  }
  const nextWindow = [
    ...recent,
    { at: now, accountId, commandUid: cmd.commandUid, jobId: cmd.jobId },
  ].slice(-30)
  await chrome.storage.local.set({ navigationWindow: nextWindow })
  await recordNavigationTelemetry({
    accountId,
    jobId: cmd.jobId,
    commandUid: cmd.commandUid,
    tabId: meta.tabId || 0,
    documentId: meta.documentId || '',
    navReason: meta.navReason || 'command_init_tab',
    component: meta.component || 'background.consumeManagedCommand',
    attempts,
    previousStage: meta.previousStage || '',
    executionStage: meta.executionStage || 'tab_creating',
    elapsedMs,
    buildFingerprint,
  })
  return { allowed: true, attempts, elapsedMs }
}

async function marketplaceReady(tabId, attempts = 50, commandDeadline = Infinity) {
  const maxAttempts =
    Number.isInteger(globalThis.__AUTOFLOW_READY_ATTEMPTS) &&
    globalThis.__AUTOFLOW_READY_ATTEMPTS > 0
      ? globalThis.__AUTOFLOW_READY_ATTEMPTS
      : attempts
  const pollMs =
    Number.isInteger(globalThis.__AUTOFLOW_READY_POLL_MS) && globalThis.__AUTOFLOW_READY_POLL_MS > 0
      ? Math.min(300, globalThis.__AUTOFLOW_READY_POLL_MS)
      : 300
  const expectedFingerprint = loadedRuntimeVersions().buildFingerprint
  const startedAt = Date.now()
  let sawLoading = false
  let sawComplete = false
  let contentScriptResponded = false
  let lastState = null
  const deadline = Math.min(commandDeadline, startedAt + maxAttempts * pollMs)
  const callbackResult = (send) =>
    new Promise((resolve) => {
      const timer = setTimeout(
        () => resolve(undefined),
        Math.max(0, Math.min(1000, deadline - Date.now())),
      )
      send((value) => {
        clearTimeout(timer)
        resolve(chrome.runtime.lastError || !value ? null : value)
      })
    })
  for (let i = 0; i < maxAttempts && Date.now() < deadline; i++) {
    const tab = await callbackResult((done) => chrome.tabs.get(tabId, done))
    if (tab === null) {
      return {
        ready: false,
        tabClosed: true,
        failureCode: 'tab_closed',
        elapsedMs: Math.max(0, Date.now() - startedAt),
        reason: 'A aba do Facebook foi fechada.',
      }
    }
    if (tab?.status === 'loading') {
      sawLoading = true
    } else if (tab?.status === 'complete') {
      sawComplete = true
      const state = await callbackResult((done) =>
        chrome.tabs.sendMessage(tabId, { type: 'AUTOFLOW_MARKETPLACE_SESSION_STATUS' }, done),
      )
      if (state && typeof state === 'object') {
        contentScriptResponded = true
        lastState = state
        const reportedFingerprint = String(state.buildFingerprint || '').trim()
        if (
          expectedFingerprint &&
          reportedFingerprint &&
          reportedFingerprint !== expectedFingerprint
        ) {
          return {
            ready: false,
            blocked: false,
            buildMismatch: true,
            failureCode: 'content_script_build_mismatch',
            reportedBuildFingerprint: reportedFingerprint,
            expectedBuildFingerprint: expectedFingerprint,
            elapsedMs: Math.max(0, Date.now() - startedAt),
            reason:
              'Content script desatualizado na aba do Marketplace; recarregue a extensão e a aba.',
          }
        }
        if (state.ready) {
          return { ...state, elapsedMs: Math.max(0, Date.now() - startedAt) }
        }
        if (state.blocked) {
          return { ...state, elapsedMs: Math.max(0, Date.now() - startedAt) }
        }
      }
    }
    await new Promise((resolve) =>
      setTimeout(resolve, Math.max(0, Math.min(pollMs, deadline - Date.now()))),
    )
  }
  const elapsedMs = Math.max(0, Date.now() - startedAt)
  if (Date.now() >= commandDeadline) {
    return { ready: false, failureCode: 'pre_start_command_expired', elapsedMs }
  }
  if (sawLoading && !sawComplete) {
    return {
      ready: false,
      blocked: false,
      failureCode: 'page_load_timeout',
      elapsedMs,
      reason: 'A página do Marketplace demorou além do limite para concluir o carregamento.',
    }
  }
  if (sawComplete && !contentScriptResponded) {
    return {
      ready: false,
      blocked: false,
      contentScriptUnavailable: true,
      failureCode: 'content_script_unavailable',
      elapsedMs,
      reason: 'O content script da extensão não respondeu na aba do Marketplace.',
    }
  }
  return {
    ready: false,
    blocked: false,
    failureCode: lastState?.failureCode || 'marketplace_form_timeout',
    elapsedMs,
    reason: lastState?.reason || 'O formulário do Marketplace não ficou disponível.',
  }
}

// A manual launch must outlive the popup: Brave closes its popup as soon as
// the Facebook tab takes focus. Keep creation, reservation and delivery in
// the background service worker, and only acknowledge an accepted fill task.
async function sendManualFill(tabId, task) {
  let lastFailure = 'A aba ainda não recebeu o comando de preenchimento.'
  for (let attempt = 0; attempt < 10; attempt++) {
    const tab = await chrome.tabs.get(tabId).catch(() => null)
    if (!tab) throw new Error('A aba do Marketplace foi fechada antes do preenchimento.')
    if (tab.status === 'complete') {
      const result = await new Promise((resolve) => {
        chrome.tabs.sendMessage(tabId, { type: 'FILL_VEHICLE', task }, (response) => {
          const error = chrome.runtime.lastError
          resolve(error ? { ok: false, transportError: true, error: error.message } : response)
        })
      })
      if (result?.ok && result.accepted) return
      if (result?.ok === false && !result.transportError)
        throw new Error(result.error || 'O formulário rejeitou o comando de preenchimento.')
      lastFailure = result?.error || lastFailure
    }
    await new Promise((resolve) => setTimeout(resolve, 400))
  }
  throw new Error(lastFailure + ' Recarregue a extensão e abra novamente a fila.')
}

async function launchManualJob(jobId, accountId, instanceId) {
  if (manualLaunchRunning || queueConsumerRunning)
    return { ok: false, error: 'A extensão já está iniciando outra execução.' }
  manualLaunchRunning = true
  let tab
  let reserved = false
  try {
    if (
      !Number.isSafeInteger(jobId) ||
      jobId < 1 ||
      !Number.isSafeInteger(accountId) ||
      accountId < 1
    )
      throw new Error('Trabalho ou perfil inválido.')
    if (!/^[a-zA-Z0-9_-]{12,100}$/.test(instanceId))
      throw new Error('Identificação local da extensão inválida. Reabra a extensão.')
    const { pendingJob, pendingResults, centralManagedSeen } = await chrome.storage.local.get([
      'pendingJob',
      'pendingResults',
      'centralManagedSeen',
    ])
    if (centralManagedSeen)
      throw new Error(
        'Perfil gerenciado pela Central de Autonomia. Use o painel AutoFlow (modo manual) para disparar execuções.',
      )
    if (hasQuarantinedResult(pendingResults, jobId))
      throw new Error(
        'Este trabalho possui resultado em conflito. Confira Publicações e o Facebook antes de qualquer nova execução.',
      )
    if (pendingJob?.jobId)
      throw new Error(
        `O trabalho #${pendingJob.jobId} já está ativo. Conclua-o ou feche a aba anterior.`,
      )
    tab = await chrome.tabs.create({
      url: 'https://www.facebook.com/marketplace/create/vehicle',
      active: true,
    })
    if (!tab?.id) throw new Error('O Brave não retornou o identificador da aba.')
    const status = await marketplaceReady(tab.id)
    if (!status.ready) {
      await chrome.storage.local.set({
        facebookSession: {
          accountId,
          ready: false,
          reason: status.reason,
          checkedAt: Date.now(),
        },
      })
      // Keep the tab for the person to log in or complete any challenge.
      throw new Error(status.reason || 'Confirme seu acesso ao Facebook.')
    }
    const response = await authorizedFetch(`${API}/extension/jobs/${jobId}/prepare`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        accountId,
        instanceId,
        tabId: tab.id,
        document: '/marketplace/create/vehicle',
      }),
    })
    const result = await response.json().catch(() => ({}))
    if (!response.ok)
      throw new Error(
        result.error || `Não foi possível preparar o trabalho #${jobId} (HTTP ${response.status}).`,
      )
    await chrome.storage.local.set({ pendingJob: result })
    reserved = true
    await sendManualFill(tab.id, result)
    await chrome.storage.local.remove('lastManualLaunchError')
    return { ok: true, jobId, tabId: tab.id }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    await chrome.storage.local.set({
      lastManualLaunchError: { jobId, message, at: Date.now() },
    })
    // An open tab is retained so a person can review login, session or
    // delivery errors. Never silently erase a server-side publication lease.
    console.warn('AutoFlow: abertura manual interrompida', message)
    return { ok: false, error: message, tabId: tab?.id || null, reserved }
  } finally {
    manualLaunchRunning = false
  }
}

// Backoff para o reenvio de um resultado pendente: evita bater no servidor a cada
// batimento (~60s) indefinidamente se ele estiver fora do ar por muito tempo.
function pendingResultRetryDelayMs(attempts) {
  return Math.min(30000 * Math.pow(2, Math.max(0, attempts)), 300000)
}

// Backoff curto para chamadas em primeiro plano, dentro do fluxo síncrono de
// preenchimento (diferente do reenvio durável acima, que pode esperar minutos).
function quickRetryDelayMs(attempt) {
  return Math.min(500 * Math.pow(2, attempt), 4000)
}

// Repete apenas falhas de transporte (rede fora do ar, DNS, timeout via AbortController).
// Uma resposta HTTP que chegou — mesmo 4xx/409 — nunca é repetida: é devolvida normalmente
// para quem chamou decidir, já que ela representa uma rejeição legítima do servidor.
async function fetchWithRetry(url, options, { attempts = 3, timeoutMs = 8000 } = {}) {
  let lastError
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt > 0)
      await new Promise((resolve) => setTimeout(resolve, quickRetryDelayMs(attempt - 1)))
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      return await fetch(url, { ...options, signal: controller.signal })
    } catch (error) {
      lastError = error
    } finally {
      clearTimeout(timer)
    }
  }
  throw lastError
}

function sendFillResult(jobId, token, payload) {
  return authorizedFetch(
    `${API}/extension/jobs/${jobId}/fill-result`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify(payload),
    },
    { attempts: 1, timeoutMs: 8000 },
  ).then(async (response) => {
    const data = await response.json().catch(() => ({}))
    if (!response.ok) {
      const error = new Error(data.error || 'Falha ao atualizar o trabalho')
      error.status = response.status
      error.conflictCode = data.conflictCode
      error.conflictId = data.conflictId
      throw error
    }
    return data
  })
}

function pendingPublishes(data) {
  const entries = { ...(data.pendingPublishes || {}) }
  if (data.pendingPublish?.jobId && !entries[data.pendingPublish.jobId])
    entries[data.pendingPublish.jobId] = data.pendingPublish
  return entries
}
function isPostPublishMarketplacePath(pathname) {
  const normalized = String(pathname || '').replace(/\/+$/, '')
  return (
    /^\/marketplace\/item\/[A-Za-z0-9_-]+(?:\/.*)?$/.test(normalized) ||
    /^\/marketplace\/you\/(?:selling|dashboard)$/.test(normalized)
  )
}
function senderMatchesExecution(
  sender,
  job,
  requireDocumentId = true,
  allowPostPublishPath = false,
) {
  if (sender.tab?.id !== job?.tabId || sender.frameId !== 0) return false
  try {
    const url = new URL(sender.url || '')
    const expectedPath = String(job.document || '').replace(/\/+$/, '')
    const actualPath = url.pathname.replace(/\/+$/, '')
    const pathMatches =
      actualPath === expectedPath ||
      (allowPostPublishPath && isPostPublishMarketplacePath(actualPath))
    return (
      ['facebook.com', 'www.facebook.com'].includes(url.hostname) &&
      url.protocol === 'https:' &&
      pathMatches &&
      (!requireDocumentId || (Boolean(job.documentId) && sender.documentId === job.documentId))
    )
  } catch {
    return false
  }
}
function removePendingPublish(jobId, callback, leaseToken) {
  chrome.storage.local.get(['pendingPublishes', 'pendingPublish'], (data) => {
    const entries = pendingPublishes(data)
    if (!leaseToken || entries[jobId]?.leaseToken === leaseToken) delete entries[jobId]
    chrome.storage.local.set({ pendingPublishes: entries }, () =>
      chrome.storage.local.remove('pendingPublish', callback),
    )
  })
}
function ensureHeartbeatAlarm() {
  chrome.alarms.get(HEARTBEAT_ALARM, (alarm) => {
    if (!alarm) chrome.alarms.create(HEARTBEAT_ALARM, { delayInMinutes: 0.5, periodInMinutes: 1 })
  })
}
// Bounded local history; diagnostics must never change the consumer's decision.
async function recordConsumerDecision(accountId, code, details = {}) {
  if (!Number.isSafeInteger(accountId) || accountId <= 0) return
  try {
    const { consumerDiagnostics } = await chrome.storage.local.get('consumerDiagnostics')
    const history = Array.isArray(consumerDiagnostics) ? consumerDiagnostics : []
    const last = [...history].reverse().find((entry) => entry.accountId === accountId)
    const data = { accountId, code }
    for (const key of [
      'jobId',
      'httpStatus',
      'queueSize',
      'retryAfterSeconds',
      'pendingResultCount',
      'leaseRemainingSeconds',
      'stageCode',
      'transitionPending',
      'tabId',
      'attempts',
      'elapsedMs',
    ]) {
      if (Number.isSafeInteger(details[key]) && details[key] >= 0) data[key] = details[key]
    }
    for (const key of [
      'commandUid',
      'executionStage',
      'leaseState',
      'previousStage',
      'documentId',
      'navReason',
      'component',
      'buildFingerprint',
      'abortReason',
    ]) {
      if (typeof details[key] === 'string' && details[key].trim())
        data[key] = details[key].trim().slice(0, 120)
    }
    if (
      last?.code === code &&
      last.jobId === data.jobId &&
      last.commandUid === data.commandUid &&
      last.executionStage === data.executionStage &&
      last.leaseState === data.leaseState &&
      last.httpStatus === data.httpStatus &&
      last.tabId === data.tabId &&
      last.abortReason === data.abortReason &&
      last.attempts === data.attempts &&
      Date.now() - last.at < 300000
    )
      return
    const entry = { ...data, at: Date.now() }
    await chrome.storage.local.set({ consumerDiagnostics: [...history, entry].slice(-200) })
    console.info('AutoFlow: decisão operacional', entry)
  } catch {
    // Telemetry is best-effort and never blocks a publication or recovery.
  }
}

// A legacy pause may mean an operator choice or an unresolved safety block.
// Do not guess from old history or clear the pause during migration.
// Release is a marker for one exact voluntary pause, never a write that
// clears the original pause or can overwrite a new safety/emergency pause.
function localPaused(state) {
  if (!state.autoRunManuallyPaused) return false
  const reason = state.localPauseReason
  const release =
    reason?.code === 'emergency_pause' ? state.releasedEmergencyPause : state.releasedVoluntaryPause
  return !(
    state.centralManagedSeen &&
    ['operator_pause', 'emergency_pause'].includes(reason?.code) &&
    reason.accountId === state.activeAccountId &&
    typeof reason.pauseId === 'string' &&
    /^[a-zA-Z0-9_-]{12,100}$/.test(reason.pauseId) &&
    release?.accountId === state.activeAccountId &&
    release?.instanceId === state.instanceId &&
    release?.pauseId === reason.pauseId
  )
}
async function acceptVoluntaryRelease(command, policy, original, offer) {
  if (
    !command ||
    !offer ||
    command.pauseId !== offer.pauseId ||
    command.revision !== offer.revision ||
    !isKnownPolicy(policy, original.activeAccountId) ||
    policy.enforcement !== 'managed_guard' ||
    !policy.profile.desiredAutomaticConsumption ||
    command.revision !== policy.revision ||
    command.accountId !== original.activeAccountId ||
    command.instanceId !== original.instanceId ||
    !Number.isSafeInteger(command.expiresAt) ||
    command.expiresAt <= Date.now() ||
    command.expiresAt > Date.now() + 180000 ||
    typeof command.pauseId !== 'string' ||
    !/^[a-zA-Z0-9_-]{12,100}$/.test(command.pauseId)
  )
    return
  const state = await chrome.storage.local.get([
    'activeAccountId',
    'instanceId',
    'token',
    'refreshToken',
    'centralManagedSeen',
    'autoRunManuallyPaused',
    'localPauseReason',
    'releasedVoluntaryPause',
    'releasedEmergencyPause',
    'authNeeded',
    'pendingJob',
    'pendingPublish',
    'pendingPublishes',
    'pendingResult',
    'pendingResults',
  ])
  if (
    !state.centralManagedSeen ||
    state.activeAccountId !== original.activeAccountId ||
    state.instanceId !== original.instanceId ||
    (!state.token && !state.refreshToken) ||
    state.authNeeded ||
    classifiedLocalPause(state) !== 'operator_pause' ||
    state.localPauseReason?.pauseId !== command.pauseId ||
    state.pendingJob ||
    state.pendingPublish ||
    state.pendingResult ||
    Object.keys(state.pendingPublishes || {}).length ||
    Object.values(state.pendingResults || {}).some((e) => !e.resolvedAt)
  )
    return
  // Even a concurrent new emergency pause is not affected by this marker.
  await chrome.storage.local.set({
    releasedVoluntaryPause: {
      accountId: state.activeAccountId,
      instanceId: state.instanceId,
      pauseId: command.pauseId,
    },
  })
  managedApplication = null
}
function classifiedLocalPause(state) {
  if (state.authNeeded) return 'authentication_required'
  if (!localPaused(state)) return 'none'
  const reason = state.localPauseReason
  return reason?.accountId === state.activeAccountId &&
    [
      'operator_pause',
      'maintenance_pause',
      'authentication_required',
      'facebook_not_ready',
      'dispatch_failed',
      'result_conflict',
      'emergency_pause',
    ].includes(reason.code)
    ? reason.code
    : 'legacy_unknown'
}
function stagedObservation(state) {
  if (typeof state.instanceId !== 'string' || !/^[a-zA-Z0-9_-]{1,120}$/.test(state.instanceId))
    return undefined
  const activeApplication =
    managedApplication?.accountId === state.activeAccountId &&
    managedApplication?.instanceId === state.instanceId
      ? managedApplication
      : state.managedApplicationSnapshot?.accountId === state.activeAccountId &&
          state.managedApplicationSnapshot?.instanceId === state.instanceId
        ? state.managedApplicationSnapshot
        : null
  const receipt =
    activeApplication ||
    (stagedPolicyReceipt?.accountId === state.activeAccountId &&
    stagedPolicyReceipt?.instanceId === state.instanceId
      ? stagedPolicyReceipt
      : state.stagedPolicyReceiptSnapshot?.accountId === state.activeAccountId &&
          state.stagedPolicyReceiptSnapshot?.instanceId === state.instanceId
        ? state.stagedPolicyReceiptSnapshot
        : null)
  return {
    protocol: /^[a-zA-Z0-9_-]{12,100}$/.test(state.instanceId) ? 3 : 1,
    instanceId: state.instanceId,
    receivedRevision:
      receipt?.accountId === state.activeAccountId && receipt?.instanceId === state.instanceId
        ? receipt.revision
        : null,
    localPause: classifiedLocalPause(state),
  }
}
function buildCentralSyncMetadata(state) {
  const autonomySync = stagedObservation(state)
  const application =
    managedApplication?.accountId === state.activeAccountId &&
    managedApplication?.instanceId === state.instanceId
      ? managedApplication
      : state.managedApplicationSnapshot?.accountId === state.activeAccountId &&
          state.managedApplicationSnapshot?.instanceId === state.instanceId
        ? state.managedApplicationSnapshot
        : null
  const autonomyApplication =
    application &&
    application.accountId === state.activeAccountId &&
    application.instanceId === state.instanceId &&
    application.revision === autonomySync?.receivedRevision &&
    application.running === Boolean(state.autoRun) &&
    (!application.running || classifiedLocalPause(state) === 'none') &&
    Date.now() >= application.checkedAt &&
    Date.now() - application.checkedAt <= MANAGED_APPLICATION_TTL_MS
      ? {
          instanceId: application.instanceId,
          revision: application.revision,
          running: application.running,
        }
      : undefined
  const autonomyPause =
    autonomySync &&
    autonomySync.protocol >= 2 &&
    autonomySync.localPause === 'operator_pause' &&
    Number.isSafeInteger(autonomySync.receivedRevision) &&
    !state.autoRun &&
    typeof state.localPauseReason?.pauseId === 'string' &&
    /^[a-zA-Z0-9_-]{12,100}$/.test(state.localPauseReason.pauseId)
      ? {
          instanceId: state.instanceId,
          pauseId: state.localPauseReason.pauseId,
          revision: autonomySync.receivedRevision,
        }
      : undefined
  const rawDiagnostic = Array.isArray(state.consumerDiagnostics)
    ? [...state.consumerDiagnostics]
        .reverse()
        .find((entry) => entry.accountId === state.activeAccountId)
    : undefined
  // Do not re-broadcast a stale execution_pending diagnostic once no active execution remains.
  const hasActiveExecution = Boolean(state.pendingJob || state.pendingCommandStart)
  const diagnostic =
    rawDiagnostic && rawDiagnostic.code === 'execution_pending' && !hasActiveExecution
      ? undefined
      : rawDiagnostic
  const diagnosticHistory = Array.isArray(state.consumerDiagnostics)
    ? state.consumerDiagnostics
        .filter((entry) => entry.accountId === state.activeAccountId)
        .slice(-200)
        .map((entry) => {
          const {
            code,
            at,
            jobId,
            httpStatus,
            queueSize,
            retryAfterSeconds,
            commandUid,
            executionStage,
            leaseState,
            abortReason,
          } = entry
          return {
            code,
            at,
            jobId,
            httpStatus,
            queueSize,
            retryAfterSeconds,
            ...(commandUid ? { commandUid } : {}),
            ...(executionStage ? { executionStage } : {}),
            ...(leaseState ? { leaseState } : {}),
            ...(abortReason ? { abortReason } : {}),
          }
        })
    : []
  const facebookSession =
    state.facebookSession && state.facebookSession.accountId === state.activeAccountId
      ? {
          ready: Boolean(state.facebookSession.ready),
          reason: String(state.facebookSession.reason || '').slice(0, 160),
        }
      : undefined
  return {
    autonomySync,
    autonomyApplication,
    autonomyPause,
    diagnostic,
    diagnosticHistory,
    facebookSession,
  }
}
function isKnownPolicy(value, accountId) {
  return (
    value?.schemaVersion === 1 &&
    ['staged_only', 'managed_guard'].includes(value.enforcement) &&
    Number.isSafeInteger(value.revision) &&
    value.revision >= 0 &&
    typeof value.enabled === 'boolean' &&
    value.profile?.accountId === accountId &&
    ['disabled', 'manual', 'supervised', 'full'].includes(value.profile?.desiredMode) &&
    value.profile.desiredAutomaticConsumption ===
      (value.enabled && ['supervised', 'full'].includes(value.profile.desiredMode))
  )
}
// This only reports that the local extension can reach AutoFlow.
// It does not assert Facebook login, DOM readiness or a successful publication.
async function reportExtensionPresence(previousReport) {
  const state = await chrome.storage.local.get([
    'activeAccountId',
    'token',
    'refreshToken',
    'consumerDiagnostics',
    'facebookSession',
    'autoRun',
    'instanceId',
    'autoRunManuallyPaused',
    'authNeeded',
    'localPauseReason',
    'centralManagedSeen',
    'releasedVoluntaryPause',
    'releasedEmergencyPause',
    'stagedPolicyReceiptSnapshot',
    'managedApplicationSnapshot',
  ])
  if (!state.activeAccountId || (!state.token && !state.refreshToken)) return
  // Compare only operational metadata, never credentials.
  const {
    autonomySync,
    autonomyApplication,
    autonomyPause,
    diagnostic,
    diagnosticHistory,
    facebookSession,
  } = buildCentralSyncMetadata(state)
  const buildFields = runtimeBuildPayload()
  const diagDigest = `${diagnosticHistory.length}:${diagnosticHistory[diagnosticHistory.length - 1]?.at || ''}:${diagnosticHistory[diagnosticHistory.length - 1]?.code || ''}`
  const shouldSendHistory =
    diagnosticHistory.length > 0 &&
    lastSentDiagnosticDigestByAccount.get(state.activeAccountId) !== diagDigest
  const reportKey = JSON.stringify([
    state.activeAccountId,
    Boolean(state.autoRun),
    diagnostic,
    autonomySync,
    autonomyApplication,
    autonomyPause,
    facebookSession,
    buildFields.extensionVersion || '',
    buildFields.selectorConfigVersion || '',
    buildFields.buildFingerprint || '',
  ])
  if (reportKey === previousReport) return reportKey
  const sequence = ++stagedPresenceSequence
  try {
    const response = await authorizedFetch(`${API}/extension/presence`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        accountId: state.activeAccountId,
        autoRun: Boolean(state.autoRun),
        ...buildFields,
        autonomySync,
        autonomyApplication,
        autonomyPause,
        facebookSession,
        diagnostic,
        // Send full local buffer only when diagnostics actually changed since last delivery.
        ...(shouldSendHistory ? { diagnosticHistory } : {}),
      }),
    })
    if (response.ok) {
      if (shouldSendHistory)
        lastSentDiagnosticDigestByAccount.set(state.activeAccountId, diagDigest)
      const data = await response.json().catch(() => null)
      const current = await chrome.storage.local.get([
        'activeAccountId',
        'instanceId',
        'autoRun',
        'autoRunManuallyPaused',
        'localPauseReason',
        'releasedVoluntaryPause',
        'releasedEmergencyPause',
        'authNeeded',
      ])
      if (
        sequence === stagedPresenceSequence &&
        current.activeAccountId === state.activeAccountId &&
        current.instanceId === state.instanceId
      ) {
        if (
          data?.autonomyPolicy?.enforcement === 'managed_guard' &&
          data.autonomyPolicy.profile?.accountId === state.activeAccountId
        ) {
          // Sticky installation-wide fence: a missing or downgraded response cannot restore legacy consumption.
          const serverPaused = Boolean(data.autonomyPolicy.profile.serverPaused)
          const pausedOrStopped = Boolean(
            serverPaused ||
            !data.autonomyPolicy.enabled ||
            !['supervised', 'full'].includes(data.autonomyPolicy.profile.desiredMode) ||
            localPaused(current) ||
            current.authNeeded,
          )
          const snapshot = {
            accountId: state.activeAccountId,
            revision: data.autonomyPolicy.revision,
            enabled: Boolean(data.autonomyPolicy.enabled),
            mode: data.autonomyPolicy.profile.desiredMode,
            serverPaused,
            updatedAt: Date.now(),
          }
          const receiptSnapshot = {
            accountId: state.activeAccountId,
            instanceId: state.instanceId,
            revision: data.autonomyPolicy.revision,
          }
          const storagePatch = {
            centralManagedSeen: true,
            centralPolicySnapshot: snapshot,
            stagedPolicyReceiptSnapshot: receiptSnapshot,
          }
          // When the profile is paused (locally or by the server) or disabled, confirm the
          // non-running application immediately so server policySync leaves received_not_applied.
          if (pausedOrStopped) {
            const stoppedApp = {
              accountId: state.activeAccountId,
              instanceId: state.instanceId,
              revision: data.autonomyPolicy.revision,
              running: false,
              checkedAt: Date.now(),
            }
            managedApplication = stoppedApp
            storagePatch.autoRun = false
            storagePatch.autoRunManaged = true
            storagePatch.managedApplicationSnapshot = stoppedApp
          }
          await chrome.storage.local.set(storagePatch)
        }
        if (
          managedApplication &&
          (!isKnownPolicy(data?.autonomyPolicy, state.activeAccountId) ||
            data.autonomyPolicy.enforcement !== 'managed_guard' ||
            data.autonomyPolicy.revision !== managedApplication.revision)
        ) {
          managedApplication = null
          await chrome.storage.local.remove('managedApplicationSnapshot').catch(() => {})
        }
        stagedPolicyReceipt = isKnownPolicy(data?.autonomyPolicy, state.activeAccountId)
          ? {
              accountId: state.activeAccountId,
              instanceId: state.instanceId,
              revision: data.autonomyPolicy.revision,
            }
          : null
        await acceptVoluntaryRelease(
          data?.autonomyRelease,
          data?.autonomyPolicy,
          state,
          autonomyPause,
        )
      }
      return reportKey
    }
  } catch {
    // A temporary outage does not change manual pause or authentication state.
  }
}
function scheduleConsumer(nextAt) {
  const delay = Math.max(
    1,
    Math.min(30 * 60, Math.ceil((Date.parse(String(nextAt)) - Date.now()) / 1000)),
  )
  chrome.alarms.create(HEARTBEAT_ALARM, {
    delayInMinutes: Math.min(1, delay / 60),
    periodInMinutes: 1,
  })
}
// A transient central communication failure stops consumption but does not
// create a permanent local pause. The next alarm must obtain fresh policy.
async function markManagedUnavailable(original) {
  managedApplication = null
  if (!original) {
    await chrome.storage.local.remove('managedApplicationSnapshot').catch(() => {})
    return false
  }
  try {
    const current = await chrome.storage.local.get([
      'activeAccountId',
      'instanceId',
      'centralManagedSeen',
    ])
    if (
      !current.centralManagedSeen ||
      current.activeAccountId !== original.activeAccountId ||
      current.instanceId !== original.instanceId
    ) {
      await chrome.storage.local.remove('managedApplicationSnapshot').catch(() => {})
      return false
    }
    await chrome.storage.local.set({
      autoRun: false,
      autoRunManaged: true,
      managedApplicationSnapshot: null,
    })
    return true
  } catch {
    return Boolean(original.centralManagedSeen)
  }
}
function isValidCentralCommand(cmd, policy, accountId, instanceId) {
  if (!cmd || typeof cmd !== 'object' || Array.isArray(cmd)) return false
  const expiresAtMs = Date.parse(String(cmd.expiresAt || ''))
  const purpose = cmd.commandPurpose === undefined ? 'publish' : cmd.commandPurpose
  if (purpose !== 'publish' && purpose !== 'draft_validation') return false
  const expectedAutoPublish = purpose === 'draft_validation' ? false : cmd.mode === 'full'
  return (
    cmd.protocol === 3 &&
    typeof cmd.commandUid === 'string' &&
    /^[a-zA-Z0-9_-]{12,120}$/.test(cmd.commandUid) &&
    Number.isSafeInteger(cmd.jobId) &&
    cmd.jobId > 0 &&
    cmd.accountId === accountId &&
    cmd.instanceId === instanceId &&
    (policy?.enabled === true || cmd.immediateCampaignOverride === true) &&
    cmd.policyRevision === policy.revision &&
    ['manual', 'supervised', 'full'].includes(cmd.mode) &&
    cmd.mode === policy.profile?.desiredMode &&
    cmd.autoPublish === expectedAutoPublish &&
    typeof cmd.reservationToken === 'string' &&
    /^[a-f0-9]{24,128}$/.test(cmd.reservationToken) &&
    Number.isFinite(expiresAtMs) &&
    expiresAtMs > Date.now()
  )
}
function mapCentralDecisionCode(decision) {
  return (
    {
      blocked_capacity: 'daily_limit',
      blocked_interval: 'operational_interval',
      scheduled_wait: 'scheduled_wait',
      queue_empty: 'queue_empty',
      no_eligible_job: 'no_eligible_job',
      awaiting_policy_confirmation: 'consumer_paused',
      selector_recovery_dispatched: 'selector_recovery_pending',
      execution_recovery_required: 'selector_recovery_pending',
      recovered_lost_start: 'selector_recovery_pending',
      execution_in_progress: 'execution_pending',
      blocked_executor_busy: 'executor_busy',
      blocked_unresolved_work: 'unresolved_work_blocked',
      blocked_other_instance: 'other_instance_active',
      blocked_instance_busy: 'executor_busy',
    }[decision] || 'consumer_paused'
  )
}
async function listOpenMarketplaceTabIds() {
  if (typeof chrome.tabs?.query !== 'function') return undefined
  try {
    const tabs = await new Promise((resolve) =>
      chrome.tabs.query({}, (items) =>
        resolve(chrome.runtime.lastError || !Array.isArray(items) ? null : items),
      ),
    )
    if (!tabs) return undefined
    return tabs
      .filter(
        (tab) =>
          Number.isInteger(tab?.id) &&
          tab.id > 0 &&
          !tab.discarded &&
          /^https:\/\/(?:www\.)?facebook\.com\/marketplace\/create\/vehicle(?:[/?#]|$)/.test(
            String(tab.url || ''),
          ),
      )
      .map((tab) => tab.id)
      .slice(0, 50)
  } catch {
    return undefined
  }
}
async function isMarketplaceTabOpen(tabId) {
  if (!Number.isInteger(tabId) || tabId < 1 || typeof chrome.tabs?.get !== 'function') return false
  const tab = await new Promise((resolve) =>
    chrome.tabs.get(tabId, (found) => resolve(chrome.runtime.lastError ? null : found)),
  )
  return Boolean(
    tab &&
    !tab.discarded &&
    /^https:\/\/(?:www\.)?facebook\.com\/marketplace\/create\/vehicle(?:[/?#]|$)/.test(
      String(tab.url || ''),
    ),
  )
}
async function acknowledgeCentralCommand(
  commandUid,
  accountId,
  instanceId,
  status,
  reason = '',
  policyRevision = undefined,
) {
  const buildFields = runtimeBuildPayload()
  return authorizedFetch(`${API}/extension/commands/${encodeURIComponent(commandUid)}/ack`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      accountId,
      instanceId,
      status,
      ...(Number.isSafeInteger(policyRevision) ? { policyRevision } : {}),
      ...buildFields,
      ...(reason ? { reason } : {}),
    }),
  })
}
async function executeCentralStart(state, cmd, tabId, { isRecovery = false, onCheckpoint } = {}) {
  const accountId = Number(state.activeAccountId) || 0
  const purpose = cmd.commandPurpose === 'draft_validation' ? 'draft_validation' : 'publish'
  const buildFields = runtimeBuildPayload()
  knownMarketplaceTabIds.add(tabId)
  const checkpoint = {
    commandUid: cmd.commandUid,
    accountId,
    instanceId: state.instanceId,
    jobId: cmd.jobId,
    tabId,
    document: '/marketplace/create/vehicle',
    reservationToken: cmd.reservationToken,
    policyRevision: cmd.policyRevision,
    mode: cmd.mode,
    commandPurpose: purpose,
    autoPublish: purpose === 'draft_validation' ? false : Boolean(cmd.autoPublish),
    startedAt: Date.now(),
  }
  // Persist the checkpoint BEFORE calling /start so a wire drop + service worker
  // restart can reconcile the exact server reservation without duplicating dispatch.
  await chrome.storage.local.set({ pendingCommandStart: checkpoint })
  onCheckpoint?.()
  let reserved = false
  let startResponse
  try {
    startResponse = await authorizedFetch(
      `${API}/extension/commands/${encodeURIComponent(cmd.commandUid)}/start`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          accountId,
          instanceId: state.instanceId,
          tabId,
          document: '/marketplace/create/vehicle',
          reservationToken: cmd.reservationToken,
          policyRevision: cmd.policyRevision,
          ...buildFields,
        }),
      },
    )
  } catch (networkError) {
    // Keep pendingCommandStart and tab open: server may have committed /start
    // before the response was lost. Next alarm/startup will recover idempotently.
    await recordConsumerDecision(accountId, 'consumer_check_failed', { jobId: cmd.jobId })
    throw networkError
  }
  const prepared = await startResponse.json().catch(() => ({}))
  if (!startResponse.ok) {
    if (startResponse.status >= 400 && startResponse.status < 500) {
      await chrome.storage.local.remove(['pendingCommandStart', 'activeCommandInit'])
      await recordConsumerDecision(accountId, 'prepare_rejected', {
        jobId: cmd.jobId,
        commandUid: cmd.commandUid,
        tabId,
        httpStatus: startResponse.status,
        abortReason: String(prepared.centralBlock || prepared.code || 'start_rejected').slice(
          0,
          64,
        ),
        buildFingerprint: loadedRuntimeVersions().buildFingerprint,
      })
      if (startResponse.status === 409 && prepared.capacity?.retryAfterSeconds) {
        chrome.alarms.create(HEARTBEAT_ALARM, {
          delayInMinutes: Math.max(1, Math.ceil(prepared.capacity.retryAfterSeconds / 60)),
          periodInMinutes: 1,
        })
      }
      if (prepared.commandRevoked !== true) {
        await acknowledgeCentralCommand(
          cmd.commandUid,
          accountId,
          state.instanceId,
          'rejected',
          String(prepared.centralBlock || 'start_rejected').slice(0, 64),
          cmd.policyRevision,
        ).catch(() => {})
      }
      if (!isRecovery) await safeRemoveTab(tabId)
      return false
    }
    // Transient 5xx: preserve pendingCommandStart & tab for idempotent recovery.
    await recordConsumerDecision(accountId, 'queue_http_error', {
      jobId: cmd.jobId,
      commandUid: cmd.commandUid,
      tabId,
      httpStatus: startResponse.status,
    })
    return false
  }
  try {
    const pendingTask = {
      ...prepared,
      commandUid: cmd.commandUid,
      commandPurpose: purpose,
      instanceId: state.instanceId,
      policyRevision: cmd.policyRevision,
      startedAt: Date.now(),
    }
    await chrome.storage.local.set({ pendingJob: pendingTask })
    await chrome.storage.local.remove(['pendingCommandStart', 'activeCommandInit'])
    reserved = true

    const expectedAutoPublish = purpose === 'draft_validation' ? false : cmd.mode === 'full'
    const validationMismatch =
      purpose === 'draft_validation' &&
      (prepared.automation?.validationOnly !== true || prepared.automation?.autoPublish !== false)
    if (
      prepared.centralReservation?.protocol !== 3 ||
      prepared.centralReservation.commandUid !== cmd.commandUid ||
      prepared.centralReservation.revision !== cmd.policyRevision ||
      prepared.centralReservation.mode !== cmd.mode ||
      prepared.centralReservation.autoPublish !== expectedAutoPublish ||
      prepared.automation?.autoPublish !== expectedAutoPublish ||
      validationMismatch
    ) {
      throw new Error('Resposta de execução central divergente do comando autorizado.')
    }
    const afterStart = await chrome.storage.local.get([
      'activeAccountId',
      'instanceId',
      'centralManagedSeen',
      'autoRunManuallyPaused',
      'localPauseReason',
      'releasedVoluntaryPause',
      'releasedEmergencyPause',
      'authNeeded',
      'token',
      'refreshToken',
    ])
    if (
      afterStart.activeAccountId !== state.activeAccountId ||
      afterStart.instanceId !== state.instanceId ||
      localPaused(afterStart) ||
      afterStart.authNeeded ||
      (!afterStart.token && !afterStart.refreshToken)
    ) {
      throw new Error('Autorização local mudou após a reserva; preserve o trabalho para revisão.')
    }

    await sendManualFill(tabId, pendingTask)
    await chrome.storage.local.remove('dispatchFailedRecoveryCount').catch(() => {})
    await recordConsumerDecision(accountId, 'dispatch_confirmed', { jobId: cmd.jobId })
    return true
  } catch (error) {
    if (reserved) {
      await recordConsumerDecision(accountId, 'dispatch_failed', { jobId: cmd.jobId })
      await chrome.storage.local.set({
        autoRun: false,
        autoRunManuallyPaused: true,
        localPauseReason: {
          accountId,
          code: 'dispatch_failed',
          at: Date.now(),
          jobId: cmd.jobId,
        },
        lastManualLaunchError: {
          jobId: cmd.jobId,
          message: error instanceof Error ? error.message : String(error),
          at: Date.now(),
        },
      })
    } else if (!isRecovery) {
      await chrome.storage.local.remove('activeCommandInit').catch(() => {})
      await safeRemoveTab(tabId)
    }
    throw error
  }
}
async function recoverPendingCommandStart(state) {
  const start = state?.pendingCommandStart
  if (!start || typeof start !== 'object') return false
  if (
    state.pendingJob ||
    start.accountId !== state.activeAccountId ||
    start.instanceId !== state.instanceId
  ) {
    await chrome.storage.local.remove('pendingCommandStart')
    return false
  }
  const tabOpen = await isMarketplaceTabOpen(start.tabId)
  if (
    !tabOpen ||
    (Number.isFinite(start.startedAt) &&
      Date.now() - start.startedAt > MAX_PENDING_COMMAND_START_MS)
  ) {
    await chrome.storage.local.remove('pendingCommandStart')
    return false
  }
  await executeCentralStart(state, start, start.tabId, { isRecovery: true })
  return true
}
// Subordinate Protocol 3 executor: the server decides which job runs, in which
// mode (manual, supervised, full) and whether publication is authorized.
// The extension never selects from /extension/queue in managed mode.
async function consumeManagedCommand(state, retriedAfterPolicySync = false) {
  const accountId = Number(state.activeAccountId) || 0
  if (typeof state.instanceId !== 'string' || !/^[a-zA-Z0-9_-]{12,100}$/.test(state.instanceId)) {
    await markManagedUnavailable(state)
    await recordConsumerDecision(accountId, 'consumer_check_failed')
    return
  }
  if (await recoverPendingCommandStart(state)) return
  const {
    autonomySync,
    autonomyApplication,
    autonomyPause,
    diagnostic,
    diagnosticHistory,
    facebookSession,
  } = buildCentralSyncMetadata(state)
  const quarantinedJobIds = Object.values(state.pendingResults || {})
    .filter((entry) => entry.rejectedAt && !entry.resolvedAt && Number.isSafeInteger(entry.jobId))
    .map((entry) => entry.jobId)
  const hasUnresolvedResults = Object.values(state.pendingResults || {}).some(
    (entry) => !entry.resolvedAt,
  )
  const hasPendingWork = Boolean(
    state.pendingJob ||
    state.pendingCommandStart ||
    state.pendingPublish ||
    Object.keys(state.pendingPublishes || {}).length > 0,
  )
  const openMarketplaceTabIds = await listOpenMarketplaceTabIds()
  if (Array.isArray(openMarketplaceTabIds)) {
    for (const id of openMarketplaceTabIds) knownMarketplaceTabIds.add(id)
  }
  const buildFields = runtimeBuildPayload()
  const diagDigest = `${diagnosticHistory.length}:${diagnosticHistory[diagnosticHistory.length - 1]?.at || ''}:${diagnosticHistory[diagnosticHistory.length - 1]?.code || ''}`
  const shouldSendHistory =
    diagnosticHistory.length > 0 && lastSentDiagnosticDigestByAccount.get(accountId) !== diagDigest
  const pollResponse = await authorizedFetch(`${API}/extension/commands/poll`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      accountId,
      instanceId: state.instanceId,
      protocol: 3,
      receivedRevision: autonomySync?.receivedRevision ?? null,
      localPause: classifiedLocalPause(state),
      autoRun: Boolean(state.autoRun),
      ...buildFields,
      facebookSession,
      hasPendingWork,
      hasUnresolvedResults,
      quarantinedJobIds,
      ...(openMarketplaceTabIds !== undefined ? { openMarketplaceTabIds } : {}),
      autonomyApplication,
      autonomyPause,
      diagnostic,
      ...(shouldSendHistory ? { diagnosticHistory } : {}),
    }),
  })
  if (pollResponse.ok && shouldSendHistory) {
    lastSentDiagnosticDigestByAccount.set(accountId, diagDigest)
  }
  if (pollResponse.status === 401) {
    const { authNeeded } = await chrome.storage.local.get('authNeeded')
    if (authNeeded)
      await chrome.storage.local.set({
        autoRun: false,
        autoRunManuallyPaused: true,
        localPauseReason: { accountId, code: 'authentication_required' },
      })
    await markManagedUnavailable(state)
    await recordConsumerDecision(accountId, 'api_unauthorized', { httpStatus: 401 })
    return
  }
  if (!pollResponse.ok) {
    await markManagedUnavailable(state)
    await recordConsumerDecision(accountId, 'queue_http_error', {
      httpStatus: pollResponse.status,
    })
    return
  }
  const poll = await pollResponse.json().catch(() => null)
  if (
    !poll ||
    poll.managed !== true ||
    poll.protocol !== 3 ||
    !isKnownPolicy(poll.centralPolicy, accountId) ||
    poll.centralPolicy.enforcement !== 'managed_guard'
  ) {
    await markManagedUnavailable(state)
    await recordConsumerDecision(accountId, 'consumer_check_failed')
    return
  }
  const policy = poll.centralPolicy
  const serverPaused = Boolean(policy.profile.serverPaused)
  const receiptSnapshot = {
    accountId,
    instanceId: state.instanceId,
    revision: policy.revision,
  }
  await chrome.storage.local.set({
    centralManagedSeen: true,
    stagedPolicyReceiptSnapshot: receiptSnapshot,
    centralPolicySnapshot: {
      accountId,
      revision: policy.revision,
      enabled: Boolean(policy.enabled),
      mode: policy.profile.desiredMode,
      serverPaused,
      decision: String(poll.decision || ''),
      reason: String(poll.reason || ''),
      updatedAt: Date.now(),
    },
  })
  stagedPolicyReceipt = receiptSnapshot
  await acceptVoluntaryRelease(poll.autonomyRelease, policy, state, autonomyPause)

  const current = await chrome.storage.local.get([
    'activeAccountId',
    'instanceId',
    'centralManagedSeen',
    'autoRunManuallyPaused',
    'localPauseReason',
    'releasedVoluntaryPause',
    'releasedEmergencyPause',
    'authNeeded',
    'token',
    'refreshToken',
    'pendingJob',
    'pendingCommandStart',
    'pendingPublish',
    'pendingPublishes',
    'pendingResults',
  ])
  if (current.activeAccountId !== state.activeAccountId || current.instanceId !== state.instanceId)
    return
  const currentUnresolved = Boolean(
    current.pendingJob ||
    current.pendingCommandStart ||
    current.pendingPublish ||
    Object.keys(current.pendingPublishes || {}).length > 0 ||
    Object.values(current.pendingResults || {}).some((entry) => !entry.resolvedAt),
  )
  const automaticRunning = Boolean(
    policy.enabled &&
    ['supervised', 'full'].includes(policy.profile.desiredMode) &&
    !serverPaused &&
    !localPaused(current) &&
    !current.authNeeded &&
    (current.token || current.refreshToken) &&
    !currentUnresolved,
  )
  managedApplication = {
    accountId: current.activeAccountId,
    instanceId: current.instanceId,
    revision: policy.revision,
    running: automaticRunning,
    checkedAt: Date.now(),
  }
  await chrome.storage.local.set({
    autoRun: automaticRunning,
    autoRunManaged: true,
    managedApplicationSnapshot: managedApplication,
  })

  const nextWakeups = [poll.nextScheduledAt, poll.nextAllowedAt]
    .map((ts) => Date.parse(String(ts || '')))
    .filter((ms) => Number.isFinite(ms))
  if (nextWakeups.length) {
    scheduleConsumer(new Date(Math.min(...nextWakeups)).toISOString())
  }

  // Cold-restart recovery after lost /start response when even pendingCommandStart
  // was not persisted: server identifies the already-started open tab and requests
  // idempotent reconciliation via /start without issuing any new job.
  if (poll.decision === 'execution_recovery_required' && poll.recoveryCommand) {
    const recoveryCmd = poll.recoveryCommand
    if (
      !localPaused(current) &&
      !current.authNeeded &&
      (current.token || current.refreshToken) &&
      !currentUnresolved &&
      !hasQuarantinedResult(current.pendingResults, recoveryCmd.jobId) &&
      isValidCentralCommand(recoveryCmd, policy, accountId, state.instanceId) &&
      Number.isInteger(recoveryCmd.tabId) &&
      (await isMarketplaceTabOpen(recoveryCmd.tabId))
    ) {
      await executeCentralStart(state, recoveryCmd, recoveryCmd.tabId, { isRecovery: true })
      return
    }
  }

  // Two-step policy revision confirmation: once the executor receives and applies a
  // new policy revision (running OR legitimately paused/disabled), perform one immediate
  // confirmation poll so server policySync leaves received_not_applied immediately.
  if (
    poll.decision === 'awaiting_policy_confirmation' &&
    !retriedAfterPolicySync &&
    !current.authNeeded &&
    (current.token || current.refreshToken) &&
    !currentUnresolved
  ) {
    await consumeManagedCommand(
      {
        ...state,
        ...current,
        autoRun: automaticRunning,
        managedApplicationSnapshot: managedApplication,
      },
      true,
    )
    return
  }

  const cmd = poll.command
  if (!cmd) {
    const blockingJobId = Number(poll.blockingJobId || poll.activeCommand?.jobId || 0)
    await recordConsumerDecision(accountId, mapCentralDecisionCode(poll.decision), {
      ...(Number.isSafeInteger(blockingJobId) && blockingJobId > 0 ? { jobId: blockingJobId } : {}),
      ...(poll.activeCommand?.commandUid ? { commandUid: poll.activeCommand.commandUid } : {}),
      ...(Number.isSafeInteger(poll.capacity?.retryAfterSeconds) &&
      poll.capacity.retryAfterSeconds > 0
        ? { retryAfterSeconds: poll.capacity.retryAfterSeconds }
        : {}),
    })
    return
  }

  if (!isValidCentralCommand(cmd, policy, accountId, state.instanceId)) {
    if (typeof cmd.commandUid === 'string' && /^[a-zA-Z0-9_-]{12,120}$/.test(cmd.commandUid)) {
      await acknowledgeCentralCommand(
        cmd.commandUid,
        accountId,
        state.instanceId,
        'rejected',
        'invalid_command_contract',
      ).catch(() => {})
    }
    await markManagedUnavailable(state)
    await recordConsumerDecision(accountId, 'consumer_check_failed')
    return
  }

  if (
    localPaused(current) ||
    current.authNeeded ||
    (!current.token && !current.refreshToken) ||
    currentUnresolved ||
    hasQuarantinedResult(current.pendingResults, cmd.jobId)
  ) {
    await acknowledgeCentralCommand(
      cmd.commandUid,
      accountId,
      state.instanceId,
      'rejected',
      localPaused(current) ? 'local_pause' : 'executor_busy',
      cmd.policyRevision,
    ).catch(() => {})
    await recordConsumerDecision(accountId, 'consumer_paused', { jobId: cmd.jobId })
    return
  }

  if (initializingCommandUid && initializingCommandUid === cmd.commandUid) {
    return
  }
  initializingCommandUid = cmd.commandUid
  let acknowledged = false
  let startInitiated = false
  let tabId = null
  let initFailure = 'pre_start_initialization_failed'
  try {
    const { activeCommandInit } = await chrome.storage.local.get('activeCommandInit')
    const initExpired =
      activeCommandInit &&
      Number.isFinite(activeCommandInit.startedAt) &&
      Date.now() - activeCommandInit.startedAt > MAX_ACTIVE_COMMAND_INIT_MS
    const matchingInit =
      !initExpired &&
      activeCommandInit?.commandUid === cmd.commandUid &&
      activeCommandInit.accountId === accountId &&
      activeCommandInit.instanceId === state.instanceId
        ? activeCommandInit
        : null
    if (activeCommandInit && !matchingInit) {
      await chrome.storage.local.remove('activeCommandInit').catch(() => {})
    }

    const nextAttempts = (Number(matchingInit?.attempts) || 0) + 1
    const initStartedAt = Number.isFinite(matchingInit?.startedAt)
      ? matchingInit.startedAt
      : Date.now()
    const buildFingerprint = loadedRuntimeVersions().buildFingerprint
    if (nextAttempts > MAX_COMMAND_INIT_ATTEMPTS) {
      const elapsedMs = Math.max(0, Date.now() - initStartedAt)
      const abortMeta = {
        accountId,
        jobId: cmd.jobId,
        commandUid: cmd.commandUid,
        tabId: Number.isInteger(matchingInit?.tabId) ? matchingInit.tabId : 0,
        navReason: 'init_attempts_limit',
        component: 'background.consumeManagedCommand',
        attempts: nextAttempts,
        previousStage: matchingInit?.executionStage || 'command_acked',
        executionStage: 'init_aborted',
        elapsedMs,
        buildFingerprint,
        abortReason: 'init_attempts_exhausted',
      }
      await recordNavigationTelemetry(abortMeta)
      await recordConsumerDecision(accountId, 'init_attempts_exhausted', abortMeta)
      await acknowledgeCentralCommand(
        cmd.commandUid,
        accountId,
        state.instanceId,
        'rejected',
        'init_attempts_exhausted',
        cmd.policyRevision,
      ).catch(() => {})
      await chrome.storage.local.remove('activeCommandInit').catch(() => {})
      return
    }

    const initCheckpoint = {
      ...matchingInit,
      commandUid: cmd.commandUid,
      jobId: cmd.jobId,
      accountId,
      instanceId: state.instanceId,
      attempts: nextAttempts,
      startedAt: initStartedAt,
      updatedAt: Date.now(),
      buildFingerprint,
    }
    await chrome.storage.local.set({ activeCommandInit: initCheckpoint })
    const ackResponse = await acknowledgeCentralCommand(
      cmd.commandUid,
      accountId,
      state.instanceId,
      'accepted',
      '',
      cmd.policyRevision,
    )
    if (!ackResponse.ok) {
      await chrome.storage.local.remove('activeCommandInit').catch(() => {})
      await recordConsumerDecision(accountId, 'prepare_rejected', {
        jobId: cmd.jobId,
        commandUid: cmd.commandUid,
        httpStatus: ackResponse.status,
      })
      return
    }

    acknowledged = true
    await recordConsumerDecision(accountId, 'job_selected', {
      jobId: cmd.jobId,
      commandUid: cmd.commandUid,
      attempts: nextAttempts,
      buildFingerprint,
    })

    let reusedTab = false
    if (Number.isInteger(matchingInit?.tabId) && (await isMarketplaceTabOpen(matchingInit.tabId))) {
      tabId = matchingInit.tabId
      reusedTab = true
      knownMarketplaceTabIds.add(tabId)
      const reusedRecord = {
        ...initCheckpoint,
        previousStage: matchingInit.executionStage || 'tab_created',
        executionStage: 'tab_reused',
        buildFingerprint,
      }
      await chrome.storage.local.set({ activeCommandInit: reusedRecord })
      await recordNavigationTelemetry({
        accountId,
        jobId: cmd.jobId,
        commandUid: cmd.commandUid,
        tabId,
        navReason: 'tab_reused',
        component: 'background.consumeManagedCommand',
        attempts: nextAttempts,
        previousStage: reusedRecord.previousStage,
        executionStage: 'tab_reused',
        elapsedMs: Math.max(0, Date.now() - initStartedAt),
        buildFingerprint,
      })
    } else {
      const budget = await checkAndRecordNavigationBudget(accountId, cmd, {
        navReason: 'command_init_tab',
        component: 'background.consumeManagedCommand',
        previousStage: matchingInit?.executionStage || 'command_acked',
        executionStage: 'tab_creating',
      })
      if (!budget.allowed) {
        await acknowledgeCentralCommand(
          cmd.commandUid,
          accountId,
          state.instanceId,
          'rejected',
          'navigation_loop_detected',
          cmd.policyRevision,
        ).catch(() => {})
        await chrome.storage.local.remove('activeCommandInit').catch(() => {})
        await chrome.storage.local.set({
          autoRun: false,
          autoRunManuallyPaused: true,
          localPauseReason: {
            accountId,
            code: 'dispatch_failed',
            at: Date.now(),
            jobId: cmd.jobId,
          },
          lastManualLaunchError: {
            jobId: cmd.jobId,
            message:
              'Loop de navegação detectado ao abrir o Marketplace; execução interrompida com segurança.',
            at: Date.now(),
          },
        })
        return
      }
      initFailure = 'tab_create_failed'
      const tab = await chrome.tabs.create({
        url: 'https://www.facebook.com/marketplace/create/vehicle',
        active: true,
      })
      if (!tab?.id)
        throw new Error('O navegador não retornou o identificador da aba do Marketplace.')
      initFailure = 'pre_start_initialization_failed'
      tabId = tab.id
      knownMarketplaceTabIds.add(tabId)
      await chrome.storage.local.set({
        activeCommandInit: {
          commandUid: cmd.commandUid,
          jobId: cmd.jobId,
          accountId,
          instanceId: state.instanceId,
          tabId,
          attempts: nextAttempts,
          startedAt: initStartedAt,
          updatedAt: Date.now(),
          previousStage: matchingInit?.executionStage || 'command_acked',
          executionStage: 'tab_created',
          buildFingerprint,
        },
      })
    }

    try {
      const commandDeadline = Date.parse(cmd.expiresAt)
      const status = await marketplaceReady(tabId, 50, commandDeadline)
      if (!status.ready || Date.now() >= commandDeadline) {
        await chrome.storage.local.remove('activeCommandInit').catch(() => {})
        const failureCode =
          Date.now() >= commandDeadline
            ? 'pre_start_command_expired'
            : String(status.failureCode || '')
        if (failureCode === 'pre_start_command_expired') {
          await recordConsumerDecision(accountId, 'command_init_aborted', {
            jobId: cmd.jobId,
            commandUid: cmd.commandUid,
            tabId,
            abortReason: failureCode,
          })
          await acknowledgeCentralCommand(
            cmd.commandUid,
            accountId,
            state.instanceId,
            'rejected',
            failureCode,
            cmd.policyRevision,
          ).catch(() => {})
          await safeRemoveTab(tabId, {
            jobId: cmd.jobId,
            accountId,
            commandUid: cmd.commandUid,
            reason: failureCode,
          })
          return
        }
        const isTechnicalInitFailure =
          status.buildMismatch === true ||
          failureCode === 'content_script_build_mismatch' ||
          failureCode === 'content_script_unavailable' ||
          failureCode === 'page_load_timeout' ||
          failureCode === 'tab_closed'
        if (isTechnicalInitFailure) {
          const diagnosticCode = failureCode === 'tab_closed' ? 'command_init_aborted' : failureCode
          const abortTelemetry = {
            accountId,
            jobId: cmd.jobId,
            commandUid: cmd.commandUid,
            tabId,
            navReason: reusedTab ? 'tab_reused' : 'command_init_tab',
            component: 'background.marketplaceReady',
            attempts: nextAttempts,
            previousStage: reusedTab ? 'tab_reused' : 'tab_created',
            executionStage: 'init_aborted',
            elapsedMs: Number.isSafeInteger(status.elapsedMs)
              ? status.elapsedMs
              : Math.max(0, Date.now() - initStartedAt),
            buildFingerprint,
            abortReason: failureCode || 'init_aborted',
          }
          await recordNavigationTelemetry(abortTelemetry)
          await recordConsumerDecision(accountId, diagnosticCode, abortTelemetry)
          await acknowledgeCentralCommand(
            cmd.commandUid,
            accountId,
            state.instanceId,
            'rejected',
            failureCode || 'command_init_aborted',
            cmd.policyRevision,
          ).catch(() => {})
          await chrome.storage.local.set({
            autoRun: false,
            autoRunManuallyPaused: true,
            localPauseReason: {
              accountId,
              code: 'dispatch_failed',
              at: Date.now(),
              jobId: cmd.jobId,
            },
            lastManualLaunchError: {
              jobId: cmd.jobId,
              message: status.reason || 'Falha técnica ao preparar a aba do Marketplace.',
              at: Date.now(),
            },
          })
          // Keep open tab intact (preserves any draft and prevents reload loops).
          return
        }
        await chrome.storage.local.set({
          facebookSession: {
            accountId: state.activeAccountId,
            ready: false,
            reason: status.reason,
            checkedAt: Date.now(),
          },
          autoRun: false,
          autoRunManuallyPaused: true,
          localPauseReason: { accountId, code: 'facebook_not_ready' },
        })
        await acknowledgeCentralCommand(
          cmd.commandUid,
          accountId,
          state.instanceId,
          'rejected',
          status.blocked
            ? status.failureCode || 'facebook_not_ready'
            : failureCode || 'facebook_not_ready',
          cmd.policyRevision,
        ).catch(() => {})
        await recordConsumerDecision(accountId, 'facebook_not_ready', {
          jobId: cmd.jobId,
          commandUid: cmd.commandUid,
          tabId,
        })
        // Keep the Facebook tab open for the human to log in or complete a security check.
        return
      }
      await chrome.storage.local.set({
        facebookSession: { accountId: state.activeAccountId, ready: true, checkedAt: Date.now() },
      })
      const beforeStart = await chrome.storage.local.get([
        'activeAccountId',
        'instanceId',
        'centralManagedSeen',
        'autoRunManuallyPaused',
        'localPauseReason',
        'releasedVoluntaryPause',
        'releasedEmergencyPause',
        'authNeeded',
        'token',
        'refreshToken',
        'pendingJob',
        'pendingCommandStart',
        'pendingResults',
      ])
      if (
        beforeStart.activeAccountId !== state.activeAccountId ||
        beforeStart.instanceId !== state.instanceId ||
        localPaused(beforeStart) ||
        beforeStart.authNeeded ||
        (!beforeStart.token && !beforeStart.refreshToken) ||
        beforeStart.pendingJob ||
        beforeStart.pendingCommandStart ||
        hasQuarantinedResult(beforeStart.pendingResults, cmd.jobId)
      ) {
        await chrome.storage.local.remove('activeCommandInit').catch(() => {})
        await acknowledgeCentralCommand(
          cmd.commandUid,
          accountId,
          state.instanceId,
          'rejected',
          'local_state_changed',
          cmd.policyRevision,
        ).catch(() => {})
        await safeRemoveTab(tabId)
        return
      }

      if (Date.now() >= commandDeadline) {
        await chrome.storage.local.remove('activeCommandInit').catch(() => {})
        await recordConsumerDecision(accountId, 'command_init_aborted', {
          jobId: cmd.jobId,
          commandUid: cmd.commandUid,
          tabId,
          abortReason: 'pre_start_command_expired',
        })
        await safeRemoveTab(tabId, {
          jobId: cmd.jobId,
          accountId,
          commandUid: cmd.commandUid,
          reason: 'pre_start_command_expired',
        })
        return
      }
      await executeCentralStart(state, cmd, tabId, {
        onCheckpoint: () => {
          startInitiated = true
        },
      })
    } catch (error) {
      await chrome.storage.local.remove('activeCommandInit').catch(() => {})
      if (startInitiated) throw error
      const reason = 'pre_start_readiness_failed'
      await recordConsumerDecision(accountId, 'command_init_aborted', {
        jobId: cmd.jobId,
        commandUid: cmd.commandUid,
        tabId,
        abortReason: reason,
      })
      await acknowledgeCentralCommand(
        cmd.commandUid,
        accountId,
        state.instanceId,
        'rejected',
        reason,
        cmd.policyRevision,
      ).catch(() => {})
      await safeRemoveTab(tabId, {
        reason,
        jobId: cmd.jobId,
        accountId,
        commandUid: cmd.commandUid,
      })
    }
  } catch (error) {
    // Once /start could have reached the API, the durable checkpoint owns recovery.
    if (!acknowledged || startInitiated) throw error
    await acknowledgeCentralCommand(
      cmd.commandUid,
      accountId,
      state.instanceId,
      'rejected',
      initFailure,
      cmd.policyRevision,
    ).catch(() => {})
    await chrome.storage.local.remove('activeCommandInit').catch(() => {})
    await recordConsumerDecision(accountId, 'command_init_aborted', {
      jobId: cmd.jobId,
      commandUid: cmd.commandUid,
      tabId,
      abortReason: initFailure,
    })
    if (Number.isInteger(tabId))
      await safeRemoveTab(tabId, {
        jobId: cmd.jobId,
        accountId,
        commandUid: cmd.commandUid,
        reason: initFailure,
      })
    // An explicitly rejected publish leaves the worker available for a new command.
    // Recovery probes retain their bounded local dispatch backoff.
    if (initFailure === 'tab_create_failed' && cmd.commandPurpose !== 'draft_validation') return
    const live = await chrome.storage.local.get([
      'activeAccountId',
      'instanceId',
      'autoRunManuallyPaused',
      'authNeeded',
    ])
    if (
      live.activeAccountId !== accountId ||
      live.instanceId !== state.instanceId ||
      live.autoRunManuallyPaused ||
      live.authNeeded
    )
      return
    await chrome.storage.local.set({
      autoRun: false,
      autoRunManuallyPaused: true,
      localPauseReason: { accountId, code: 'dispatch_failed', at: Date.now(), jobId: cmd.jobId },
    })
  } finally {
    if (initializingCommandUid === cmd.commandUid) initializingCommandUid = null
  }
}
// After a one-time administrator opt-in (autopilot + auto-advance +
// auto-publish), the extension starts consuming its own queue again after
// a Brave restart. A user-initiated pause always takes precedence.
// In central mode, execution decisions are owned exclusively by the server.
async function synchronizeAutonomousConsumption() {
  const state = await chrome.storage.local.get([
    'activeAccountId',
    'instanceId',
    'centralManagedSeen',
    'token',
    'refreshToken',
    'autoRun',
    'autoRunManaged',
    'autoRunManuallyPaused',
    'localPauseReason',
    'releasedVoluntaryPause',
    'releasedEmergencyPause',
    'authNeeded',
  ])
  if (state.authNeeded || localPaused(state)) return false
  if (!state.activeAccountId || (!state.token && !state.refreshToken)) return false
  if (state.centralManagedSeen) {
    return /^[a-zA-Z0-9_-]{12,100}$/.test(String(state.instanceId || ''))
  }
  let response
  try {
    response = await authorizedFetch(
      `${API}/extension/queue?accountId=${encodeURIComponent(state.activeAccountId)}`,
    )
  } catch {
    if (await markManagedUnavailable(state)) return false
    return Boolean(state.autoRun)
  }
  if (!response.ok) {
    if (await markManagedUnavailable(state)) return false
    return Boolean(state.autoRun)
  }
  const queue = await response.json().catch(() => null)
  if (queue && Object.hasOwn(queue, 'centralPolicy')) {
    await chrome.storage.local.set({ centralManagedSeen: true })
    if (
      isKnownPolicy(queue.centralPolicy, state.activeAccountId) &&
      queue.centralPolicy.enforcement === 'managed_guard'
    ) {
      await chrome.storage.local.set({
        centralPolicySnapshot: {
          accountId: state.activeAccountId,
          revision: queue.centralPolicy.revision,
          enabled: Boolean(queue.centralPolicy.enabled),
          mode: queue.centralPolicy.profile.desiredMode,
          updatedAt: Date.now(),
        },
      })
    }
    return /^[a-zA-Z0-9_-]{12,100}$/.test(String(state.instanceId || ''))
  }
  // Re-read the user's choice after network I/O, including a changed profile.
  const current = await chrome.storage.local.get([
    'activeAccountId',
    'instanceId',
    'centralManagedSeen',
    'autoRun',
    'autoRunManaged',
    'autoRunManuallyPaused',
    'localPauseReason',
    'releasedVoluntaryPause',
    'releasedEmergencyPause',
    'authNeeded',
  ])
  if (
    current.activeAccountId !== state.activeAccountId ||
    current.instanceId !== state.instanceId ||
    current.centralManagedSeen ||
    current.authNeeded ||
    localPaused(current)
  )
    return false
  if (queue?.automation?.autonomousMode === true) {
    if (!current.autoRun) {
      await chrome.storage.local.set({ autoRun: true, autoRunManaged: true })
      return true
    }
  } else if (current.autoRunManaged) {
    // Only an explicit opt-out changes the stored choice. An incomplete
    // response is not an authorization to dispatch or a permanent pause.
    if (queue?.automation?.autonomousMode === false)
      await chrome.storage.local.set({ autoRun: false, autoRunManaged: false })
    return false
  }
  return Boolean(current.autoRun)
}

async function consumeQueue() {
  if (queueConsumerRunning || manualLaunchRunning) return
  queueConsumerRunning = true
  let accountId = 0
  let currentJobId = 0
  let queueHttpError = false
  let consumerScope = null
  try {
    const state = await chrome.storage.local.get([
      'autoRun',
      'centralManagedSeen',
      'autoRunManuallyPaused',
      'localPauseReason',
      'releasedVoluntaryPause',
      'releasedEmergencyPause',
      'authNeeded',
      'activeAccountId',
      'token',
      'refreshToken',
      'instanceId',
      'facebookSession',
      'consumerDiagnostics',
      'pendingJob',
      'pendingCommandStart',
      'pendingPublishes',
      'pendingPublish',
      'pendingResults',
      'stagedPolicyReceiptSnapshot',
      'managedApplicationSnapshot',
      'dispatchFailedRecoveryCount',
    ])
    consumerScope = state
    accountId = Number(state.activeAccountId) || 0
    if (!accountId) return
    // Controlled technical auto-recovery for transient dispatch_failed ONLY after backoff
    // expires, when no pending work/publish/result remains and recovery attempts are bounded.
    // Pre-v45 legacy dispatch_failed records lacking a timestamp receive a one-time backoff
    // timestamp when no open work exists, while manual operator_pause, emergency_pause,
    // result_conflict, facebook_not_ready and unknown/legacy pauses are NEVER cleared.
    if (
      state.centralManagedSeen &&
      state.localPauseReason?.accountId === accountId &&
      state.localPauseReason?.code === 'dispatch_failed'
    ) {
      const hasOpenWork = Boolean(
        state.pendingJob ||
        state.pendingCommandStart ||
        state.pendingPublish ||
        Object.keys(state.pendingPublishes || {}).length > 0 ||
        Object.values(state.pendingResults || {}).some((entry) => !entry.resolvedAt),
      )
      const count = Number(state.dispatchFailedRecoveryCount) || 0
      if (!Number.isFinite(state.localPauseReason.at)) {
        if (!hasOpenWork && count < MAX_DISPATCH_FAILED_AUTO_RECOVERIES) {
          const stampedReason = {
            ...state.localPauseReason,
            at: Date.now(),
            legacyBackfilled: true,
          }
          await chrome.storage.local.set({ localPauseReason: stampedReason })
          state.localPauseReason = stampedReason
        }
      } else if (
        Date.now() - state.localPauseReason.at >= DISPATCH_FAILED_BACKOFF_MS &&
        !hasOpenWork &&
        count < MAX_DISPATCH_FAILED_AUTO_RECOVERIES
      ) {
        const previousJobId = Number(state.localPauseReason.jobId) || undefined
        await chrome.storage.local.set({
          autoRunManuallyPaused: false,
          localPauseReason: null,
          dispatchFailedRecoveryCount: count + 1,
        })
        state.autoRunManuallyPaused = false
        state.localPauseReason = null
        await recordConsumerDecision(accountId, 'dispatch_failed_auto_recovered', {
          jobId: previousJobId,
        })
      }
    }
    if ((!state.autoRun && !state.centralManagedSeen) || localPaused(state) || state.authNeeded) {
      await recordConsumerDecision(accountId, 'consumer_paused')
      return
    }
    if (state.pendingJob) {
      const pendingJob = state.pendingJob
      const pendingResults = state.pendingResults || {}
      const pendingResultCount = Object.keys(pendingResults).filter((key) =>
        key.startsWith(`${pendingJob.jobId}:`),
      ).length
      const leaseExpiresAt = Date.parse(String(pendingJob.leaseExpiresAt || ''))
      const leaseRemainingSeconds = Number.isFinite(leaseExpiresAt)
        ? Math.max(0, Math.floor((leaseExpiresAt - Date.now()) / 1000))
        : 0
      const leaseState = Number.isFinite(leaseExpiresAt)
        ? leaseRemainingSeconds > 0
          ? 'active'
          : 'expired'
        : 'unknown'
      const stageCode =
        {
          advance_dispatched: 2,
          audience_loading: 3,
          audience_mounted: 4,
          audience_ready: 5,
          groups_validating: 6,
          selecting_groups: 6,
          publishing: 7,
        }[pendingJob.executionStage] || 0
      const transitionPending =
        pendingJob.executionStage === 'advance_dispatched' ||
        pendingJob.executionStage === 'audience_loading' ||
        pendingJob.executionStage === 'audience_mounted' ||
        pendingJob.executionStage === 'groups_validating'
      await recordConsumerDecision(accountId, 'execution_pending', {
        jobId: pendingJob.jobId,
        commandUid: pendingJob.commandUid || pendingJob.centralReservation?.commandUid || '',
        executionStage: pendingJob.executionStage || '',
        leaseState,
        leaseRemainingSeconds,
        pendingResultCount,
        stageCode,
        transitionPending: transitionPending ? 1 : 0,
      })
      return
    }
    if (!state.token && !state.refreshToken) {
      await recordConsumerDecision(accountId, 'session_missing')
      return
    }
    // Central mode: never select from /extension/queue locally; poll server orchestrator.
    if (state.centralManagedSeen) {
      await consumeManagedCommand(state)
      return
    }
    const response = await authorizedFetch(
      `${API}/extension/queue?accountId=${encodeURIComponent(state.activeAccountId)}`,
      {
        headers: { Authorization: 'Bearer ' + state.token },
      },
    )
    if (response.status === 401) {
      const { authNeeded } = await chrome.storage.local.get('authNeeded')
      // An API outage during refresh is transient: retry on the next alarm.
      if (authNeeded)
        await chrome.storage.local.set({
          autoRun: false,
          autoRunManuallyPaused: true,
          localPauseReason: { accountId, code: 'authentication_required' },
        })
      await markManagedUnavailable(state)
      await recordConsumerDecision(accountId, 'api_unauthorized', { httpStatus: 401 })
      return
    }
    if (!response.ok) {
      queueHttpError = true
      await recordConsumerDecision(accountId, 'queue_http_error', { httpStatus: response.status })
    }
    if (!response.ok) throw new Error(`Falha ao consultar a fila: HTTP ${response.status}`)
    const queue = await response.json()
    if (queue && Object.hasOwn(queue, 'centralPolicy')) {
      await chrome.storage.local.set({ centralManagedSeen: true })
      await consumeManagedCommand({ ...state, centralManagedSeen: true })
      return
    }
    // Legacy staged mode (central_managed=0): preserve pre-cutover queue flow.
    const refreshed = await chrome.storage.local.get([
      'activeAccountId',
      'instanceId',
      'centralManagedSeen',
      'autoRun',
      'autoRunManaged',
      'autoRunManuallyPaused',
      'localPauseReason',
      'releasedVoluntaryPause',
      'releasedEmergencyPause',
      'authNeeded',
      'pendingJob',
    ])
    if (
      refreshed.activeAccountId !== state.activeAccountId ||
      refreshed.instanceId !== state.instanceId ||
      !refreshed.autoRun ||
      refreshed.centralManagedSeen ||
      localPaused(refreshed) ||
      refreshed.authNeeded ||
      refreshed.pendingJob
    )
      return
    if (refreshed.autoRunManaged && queue?.automation?.autonomousMode !== true) {
      if (queue?.automation?.autonomousMode === false) {
        await chrome.storage.local.set({ autoRun: false, autoRunManaged: false })
        await recordConsumerDecision(accountId, 'consumer_paused')
      } else {
        await recordConsumerDecision(accountId, 'consumer_check_failed')
      }
      return
    }
    if (queue.nextScheduledAt) scheduleConsumer(queue.nextScheduledAt)
    if (queue.capacity?.blockedByDailyLimit) {
      await recordConsumerDecision(accountId, 'daily_limit')
      return
    }
    if (Number(queue.capacity?.retryAfterSeconds) > 0) {
      if (queue.capacity.nextAllowedAt) scheduleConsumer(queue.capacity.nextAllowedAt)
      await recordConsumerDecision(accountId, 'operational_interval', {
        retryAfterSeconds: queue.capacity.retryAfterSeconds,
      })
      return
    }
    const job = queue.jobs.find(
      (item) =>
        item.jobStatus === 'pending' &&
        !item.locked &&
        !item.publishUncertain &&
        !hasQuarantinedResult(state.pendingResults, item.jobId),
    )
    if (!job) {
      await recordConsumerDecision(
        accountId,
        queue.jobs.length
          ? 'no_eligible_job'
          : queue.nextScheduledAt
            ? 'scheduled_wait'
            : 'queue_empty',
        { queueSize: queue.jobs.length },
      )
      return
    }
    currentJobId = job.jobId
    await recordConsumerDecision(accountId, 'job_selected', {
      jobId: currentJobId,
      queueSize: queue.jobs.length,
    })
    const tab = await chrome.tabs.create({
      url: 'https://www.facebook.com/marketplace/create/vehicle',
      active: true,
    })
    if (!tab.id) throw new Error('O navegador não retornou o identificador da aba do Marketplace.')
    let reserved = false
    try {
      const status = await marketplaceReady(tab.id)
      if (!status.ready) {
        await chrome.storage.local.set({
          facebookSession: {
            accountId: state.activeAccountId,
            ready: false,
            reason: status.reason,
          },
          autoRun: false,
          autoRunManuallyPaused: true,
          localPauseReason: { accountId, code: 'facebook_not_ready' },
        })
        await recordConsumerDecision(accountId, 'facebook_not_ready', { jobId: currentJobId })
        // Keep the Facebook tab for the human to log in or complete a challenge.
        return
      }
      await chrome.storage.local.set({
        facebookSession: { accountId: state.activeAccountId, ready: true, checkedAt: Date.now() },
      })
      const current = await chrome.storage.local.get([
        'activeAccountId',
        'instanceId',
        'centralManagedSeen',
        'autoRun',
        'autoRunManuallyPaused',
        'localPauseReason',
        'releasedVoluntaryPause',
        'releasedEmergencyPause',
        'authNeeded',
        'pendingResults',
      ])
      if (
        current.activeAccountId !== state.activeAccountId ||
        current.instanceId !== state.instanceId ||
        !current.autoRun ||
        localPaused(current) ||
        current.authNeeded ||
        current.centralManagedSeen ||
        hasQuarantinedResult(current.pendingResults, job.jobId)
      ) {
        await safeRemoveTab(tab.id, {
          jobId: job.jobId,
          accountId: state.activeAccountId,
          reason: 'legacy_prepare_state_changed',
        })
        return
      }
      const prepareResponse = await authorizedFetch(`${API}/extension/jobs/${job.jobId}/prepare`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + state.token },
        body: JSON.stringify({
          accountId: state.activeAccountId,
          instanceId: state.instanceId,
          tabId: tab.id,
          document: '/marketplace/create/vehicle',
        }),
      })
      const prepared = await prepareResponse.json()
      if (!prepareResponse.ok) {
        await recordConsumerDecision(accountId, 'prepare_rejected', {
          jobId: currentJobId,
          httpStatus: prepareResponse.status,
        })
        if (prepareResponse.status === 409 && prepared.capacity?.retryAfterSeconds) {
          chrome.alarms.create(HEARTBEAT_ALARM, {
            delayInMinutes: Math.max(1, Math.ceil(prepared.capacity.retryAfterSeconds / 60)),
            periodInMinutes: 1,
          })
        }
        throw new Error(prepared.error || `Falha ao reservar trabalho #${job.jobId}.`)
      }
      await chrome.storage.local.set({ pendingJob: prepared })
      reserved = true
      // The automatic consumer must also wait for an acknowledged dispatch.
      await sendManualFill(tab.id, prepared)
      await recordConsumerDecision(accountId, 'dispatch_confirmed', { jobId: currentJobId })
    } catch (error) {
      if (reserved)
        await recordConsumerDecision(accountId, 'dispatch_failed', { jobId: currentJobId })
      if (!reserved) await safeRemoveTab(tab.id)
      else
        await chrome.storage.local.set({
          autoRun: false,
          autoRunManuallyPaused: true,
          localPauseReason: {
            accountId,
            code: 'dispatch_failed',
            at: Date.now(),
            jobId: job.jobId,
          },
          lastManualLaunchError: {
            jobId: job.jobId,
            message: error instanceof Error ? error.message : String(error),
            at: Date.now(),
          },
        })
      // Keep the tab and reservation after a failed delivery; never silently
      // retry a possibly started task or lose publication evidence.
      throw error
    }
  } catch (error) {
    await markManagedUnavailable(consumerScope)
    if (!currentJobId && !queueHttpError)
      await recordConsumerDecision(accountId, 'consumer_check_failed')
    console.warn(
      'AutoFlow: consumidor da fila pausado até a próxima verificação',
      error instanceof Error ? error.message : String(error),
    )
  } finally {
    queueConsumerRunning = false
  }
}
async function clearPendingExecution(job) {
  const { pendingJob } = await chrome.storage.local.get('pendingJob')
  if (
    pendingJob?.jobId === job.jobId &&
    pendingJob?.leaseToken === job.leaseToken &&
    pendingJob?.tabId === job.tabId
  ) {
    await chrome.storage.local.remove('pendingJob')
  }
}
async function validatePendingTab() {
  const { pendingJob: job } = await chrome.storage.local.get('pendingJob')
  if (!job?.jobId || !job?.leaseToken) return
  const { pendingPublishes: storedPublishes, pendingPublish } = await chrome.storage.local.get([
    'pendingPublishes',
    'pendingPublish',
  ])
  const hasPublishInFlight = Boolean(
    pendingPublishes({ pendingPublishes: storedPublishes, pendingPublish })[job.jobId],
  )
  const deadlineMs = job.maxExecutionDeadlineAt ? Date.parse(job.maxExecutionDeadlineAt) : NaN
  const localExceeded =
    !hasPublishInFlight &&
    ((Number.isFinite(deadlineMs) && Date.now() > deadlineMs + 60_000) ||
      (Number.isFinite(job.startedAt) && Date.now() - job.startedAt > MAX_LOCAL_EXECUTION_MS))
  if (localExceeded) {
    await clearPendingExecution(job)
    return
  }
  const tab = await new Promise((resolve) =>
    chrome.tabs.get(job.tabId, (tab) => resolve(chrome.runtime.lastError ? null : tab)),
  )
  if (
    !tab ||
    tab.discarded ||
    (!(hasPublishInFlight && tab.status === 'loading') &&
      !/^https:\/\/(?:www\.)?facebook\.com\/marketplace\/(?:create\/vehicle|item\/|you\/selling|you\/dashboard)/.test(
        String(tab.url || ''),
      ))
  ) {
    await clearPendingExecution(job)
    return
  }
  if (job.documentId && tab.status === 'complete') {
    const active = await new Promise((resolve) =>
      chrome.tabs.sendMessage(
        job.tabId,
        { type: 'AUTOFLOW_EXECUTION_PROBE', jobId: job.jobId },
        { documentId: job.documentId },
        (response) => resolve(!chrome.runtime.lastError && response?.active === true),
      ),
    )
    if (!active) await clearPendingExecution(job)
  }
}
chrome.tabs.onRemoved.addListener((tabId) => {
  const wasProgrammaticClose = programmaticallyClosedTabIds.delete(tabId)
  void chrome.storage.local
    .get([
      'pendingJob',
      'pendingCommandStart',
      'activeCommandInit',
      'pendingPublishes',
      'pendingPublish',
      'pendingResults',
    ])
    .then(
      async ({
        pendingJob,
        pendingCommandStart,
        activeCommandInit,
        pendingPublishes: stored,
        pendingPublish,
        pendingResults,
      }) => {
        const pendingPublishesMap = pendingPublishes({ pendingPublishes: stored, pendingPublish })
        const matchingPublish = Object.values(pendingPublishesMap).find(
          (entry) => entry.tabId === tabId,
        )
        const wasTrackedMarketplace =
          pendingJob?.tabId === tabId ||
          pendingCommandStart?.tabId === tabId ||
          activeCommandInit?.tabId === tabId ||
          Boolean(matchingPublish) ||
          knownMarketplaceTabIds.delete(tabId)
        if (
          !wasProgrammaticClose &&
          (matchingPublish ||
            (pendingJob?.tabId === tabId && pendingJob.commandPurpose !== 'draft_validation'))
        ) {
          const targetJobId = matchingPublish?.jobId || pendingJob?.jobId || 0
          const targetCommandUid =
            matchingPublish?.commandUid ||
            pendingJob?.commandUid ||
            pendingJob?.centralReservation?.commandUid ||
            ''
          const resultReceived = Object.values(pendingResults || {}).some(
            (entry) => entry?.jobId === targetJobId,
          )
          await chrome.storage.local.set({
            lastPublishTabClosure: {
              jobId: targetJobId,
              commandUid: targetCommandUid,
              publishInFlight: Boolean(matchingPublish),
              publishPhase: matchingPublish?.phase || '',
              stage: pendingJob?.executionStage || '',
              resultReceived,
              reason: matchingPublish
                ? 'premature_tab_closed_during_publish'
                : 'tab_closed_during_execution',
              closedAt: Date.now(),
            },
          })
          await recordTabClosureEvent('premature_tab_closed_during_publish', {
            tabId,
            jobId: targetJobId,
            commandUid: targetCommandUid,
            commandPurpose: pendingJob?.commandPurpose || 'publish',
            stage: pendingJob?.executionStage || '',
            reason: matchingPublish
              ? 'premature_tab_closed_during_publish'
              : 'tab_closed_during_execution',
          })
        }
        if (pendingJob?.tabId === tabId) {
          if (pendingJob.commandPurpose === 'draft_validation') {
            const resultReceived = Object.values(pendingResults || {}).some(
              (entry) =>
                entry?.jobId === pendingJob.jobId && entry?.leaseToken === pendingJob.leaseToken,
            )
            const transitionPending = [
              'advance_dispatched',
              'audience_loading',
              'audience_mounted',
              'groups_validating',
            ].includes(String(pendingJob.executionStage || ''))
            await chrome.storage.local.set({
              lastValidationTabClosure: {
                jobId: pendingJob.jobId,
                commandUid:
                  pendingJob.commandUid || pendingJob.centralReservation?.commandUid || '',
                reason: transitionPending
                  ? 'tab_closed_with_transition_pending'
                  : resultReceived
                    ? 'tab_closed_result_pending_delivery'
                    : 'tab_closed_before_result',
                stage: pendingJob.executionStage || '',
                resultReceived,
                transitionPending,
                closedAt: Date.now(),
              },
            })
          }
          await clearPendingExecution(pendingJob)
        }
        if (pendingCommandStart?.tabId === tabId)
          await chrome.storage.local.remove('pendingCommandStart')
        if (activeCommandInit?.tabId === tabId)
          await chrome.storage.local.remove('activeCommandInit')
        // Programmatic cleanup (e.g. rejected /start or completed validation tab) must NEVER
        // trigger an immediate re-poll loop.
        if (wasProgrammaticClose || !wasTrackedMarketplace) return
        if (queueConsumerRunning || recoveryInFlight || initializingCommandUid) return
        // Publication evidence and the result outbox survive tab closure.
        await consumeQueue()
      },
    )
    .catch((error) => console.warn('AutoFlow: falha ao liberar a aba', error))
})
// Startup and alarms share one recovery pass. Deliver durable results and
// validate old tab identity before consulting new work. Never renew a lease
// solely from browser startup or an alarm.
async function recoverConsumer() {
  if (recoveryInFlight) return recoveryInFlight
  recoveryInFlight = (async () => {
    const { activeAccountId } = await chrome.storage.local.get('activeAccountId')
    try {
      await validatePendingTab()
      await flushPendingResults()
      await consultPendingPublications()
      await synchronizeConflictResolutions()
      await synchronizeAutonomousConsumption()
      const previousReport = await reportExtensionPresence()
      await consumeQueue()
      // Only send a post-check presence update when state actually changed during consumeQueue.
      await reportExtensionPresence(previousReport)
    } catch (error) {
      // A failed recovery pre-check is not permission to dispatch. Report
      // liveness and the failure best-effort, only for the original profile.
      try {
        const current = await chrome.storage.local.get('activeAccountId')
        if (activeAccountId && current.activeAccountId === activeAccountId) {
          await recordConsumerDecision(Number(activeAccountId), 'consumer_check_failed')
          await reportExtensionPresence()
        }
      } catch {
        // If local storage or the API is unavailable, retry on the next alarm.
      }
      throw error
    }
  })()
  try {
    await recoveryInFlight
  } finally {
    recoveryInFlight = null
  }
}
chrome.runtime.onInstalled.addListener(() => {
  console.info('AutoFlow instalado no Brave')
  ensureHeartbeatAlarm()
  void recoverConsumer().catch((error) =>
    console.warn('AutoFlow: falha ao retomar piloto automático', error),
  )
})
chrome.runtime.onStartup.addListener(() => {
  ensureHeartbeatAlarm()
  void recoverConsumer().catch((error) =>
    console.warn('AutoFlow: falha ao retomar piloto automático', error),
  )
})
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== HEARTBEAT_ALARM) return
  void recoverConsumer().catch((error) =>
    console.warn('AutoFlow: falha na verificação da fila', error),
  )
})
ensureHeartbeatAlarm()

function extractMarketplaceItemId(url) {
  try {
    const parsed = new URL(String(url || ''))
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '')
    if (host !== 'facebook.com' && host !== 'm.facebook.com') return ''
    const match = parsed.pathname.match(/\/marketplace\/item\/([A-Za-z0-9_-]+)/)
    return match ? match[1].slice(0, 200) : ''
  } catch {
    return ''
  }
}

function collectBackgroundPreexistingItemIds(initialUrl, knownIds) {
  const ids = new Set()
  const fromPath = extractMarketplaceItemId(initialUrl)
  if (fromPath) ids.add(fromPath)
  try {
    const parsed = new URL(String(initialUrl || ''))
    for (const param of ['item_id', 'listing_id', 'draft_id']) {
      const val = String(parsed.searchParams.get(param) || '').trim()
      if (val && /^[A-Za-z0-9_-]{3,200}$/.test(val)) ids.add(val)
    }
  } catch {
    /* ignore invalid initialUrl */
  }
  if (Array.isArray(knownIds)) {
    for (const raw of knownIds) {
      const clean = String(raw || '').trim()
      if (clean && /^[A-Za-z0-9_-]{1,200}$/.test(clean)) ids.add(clean)
      if (ids.size >= 200) break
    }
  }
  return [...ids]
}

function sanitizeExpectedListingForBackground(raw, fallbackVehicle) {
  const src =
    raw && typeof raw === 'object'
      ? raw
      : fallbackVehicle && typeof fallbackVehicle === 'object'
        ? fallbackVehicle
        : null
  if (!src) return null
  const make = String(src.make || '')
    .trim()
    .slice(0, 80)
  const model = String(src.model || '')
    .trim()
    .slice(0, 120)
  const year = src.year ? String(src.year).trim().slice(0, 12) : ''
  const price = Number(src.price) > 0 ? Math.round(Number(src.price)) : null
  const rawMileage = src.mileage ?? src.km
  const mileage = Number(rawMileage) > 0 ? Math.round(Number(rawMileage)) : null
  const title = String(src.title || [year, make, model].filter(Boolean).join(' '))
    .trim()
    .slice(0, 180)
  if (!make && !model && !year && !price && !mileage && !title) return null
  return { make, model, year, price, mileage, title }
}

function isGenericMarketplaceDestination(url) {
  return /^https:\/\/(?:www\.)?facebook\.com\/marketplace\/you\/(?:selling|dashboard)(?:\/|$|\?)/.test(
    String(url || ''),
  )
}

const POSITIVE_TAB_CONFIRMATION_STATUSES = new Set([
  'confirmed_listing_url',
  'confirmed_correlated_selling_list',
  'confirmed_under_review',
  'confirmed_published_dom',
])
const VALID_CONFIRMED_LISTING_STATES = new Set(['active', 'under_review', 'submitted'])

function verifyTabPublicationTarget(tabId, pending) {
  if (!Number.isInteger(tabId) || typeof chrome.tabs?.sendMessage !== 'function') {
    return Promise.resolve(null)
  }
  return new Promise((resolve) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      resolve(null)
    }, 2500)
    const finish = (val) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(val)
    }
    try {
      const maybePromise = chrome.tabs.sendMessage(
        tabId,
        {
          type: 'AUTOFLOW_VERIFY_PUBLICATION_TARGET',
          jobId: pending.jobId,
          accountId: pending.accountId || null,
          initialUrl: pending.initialUrl || '',
          expectedListing: pending.expectedListing || null,
          expectedListingTokens: Array.isArray(pending.expectedListingTokens)
            ? pending.expectedListingTokens
            : [],
          knownPreexistingItemIds: collectBackgroundPreexistingItemIds(
            pending.initialUrl,
            pending.knownPreexistingItemIds,
          ),
        },
        (response) => {
          if (chrome.runtime?.lastError) {
            finish(null)
            return
          }
          finish(response && typeof response === 'object' ? response : null)
        },
      )
      if (maybePromise && typeof maybePromise.then === 'function') {
        maybePromise
          .then((response) => finish(response && typeof response === 'object' ? response : null))
          .catch(() => finish(null))
      }
    } catch {
      finish(null)
    }
  })
}

// An alarm can miss the navigation event after a service worker restart.
// This activity only inspects the original tab. No preparation, dispatch or second click.
async function consultPendingPublications() {
  const data = await chrome.storage.local.get([
    'pendingPublishes',
    'pendingPublish',
    'activeAccountId',
    'instanceId',
    'token',
    'pendingResults',
    'confirmedPublishes',
  ])
  if (!data.token || !data.activeAccountId || !data.instanceId) return
  for (const pending of Object.values(pendingPublishes(data))) {
    if (
      !pending ||
      pending.phase !== 'click_dispatched' ||
      pending.commandPurpose !== 'publish' ||
      pending.instanceId !== data.instanceId ||
      Number(data.activeAccountId) !== pending.accountId ||
      !pending.commandUid ||
      !pending.leaseToken ||
      !pending.expectedListing ||
      !Number.isInteger(pending.tabId)
    )
      continue
    const key = pending.jobId + ':' + pending.leaseToken
    const age = Date.now() - Number(pending.clickDispatchedAt)
    const count = Number(pending.consultations) || 0
    const next = Number(pending.nextConsultationAt) || 0
    if (
      !Number.isFinite(age) ||
      age < 30000 ||
      age > 30 * 60000 ||
      count >= 5 ||
      next > Date.now() ||
      data.confirmedPublishes?.[key] ||
      data.pendingResults?.[key]?.payload?.published
    )
      continue
    const tab = await new Promise((resolve) =>
      chrome.tabs.get(pending.tabId, (item) => resolve(chrome.runtime.lastError ? null : item)),
    )
    if (
      !tab ||
      tab.discarded ||
      tab.status !== 'complete' ||
      !/^https:\/\/(?:www\.)?facebook\.com\/marketplace\/(?:item\/\d+|you\/(?:selling|dashboard))(?:[/?#]|$)/.test(
        tab.url || '',
      )
    )
      continue
    const live = await chrome.storage.local.get([
      'pendingPublishes',
      'activeAccountId',
      'instanceId',
    ])
    const current = live.pendingPublishes?.[pending.jobId]
    if (
      current?.leaseToken !== pending.leaseToken ||
      current.commandUid !== pending.commandUid ||
      current.phase !== 'click_dispatched' ||
      live.activeAccountId !== data.activeAccountId ||
      live.instanceId !== data.instanceId
    )
      continue
    current.consultations = count + 1
    current.nextConsultationAt = Date.now() + 60000 * 2 ** count
    await chrome.storage.local.set({ pendingPublishes: live.pendingPublishes })
    await handlePendingTabNavigation(pending.tabId, tab.url, 'complete', current, data.token, true)
    return
  }
}
async function handlePendingTabNavigation(
  tabId,
  observedUrl,
  status,
  pending,
  token,
  consultation = false,
) {
  // Intenção persistida sem clique comprovadamente disparado NUNCA pode confirmar publicação.
  if (!pending || pending.phase !== 'click_dispatched') return
  const key = `${pending.jobId}:${pending.leaseToken}`
  const storedState = await chrome.storage.local.get([
    'confirmedPublishes',
    'pendingResults',
    'pendingPublishes',
    'pendingPublish',
  ])
  if (
    storedState.confirmedPublishes?.[key] ||
    storedState.pendingResults?.[key]?.payload?.published === true
  ) {
    // Confirmação definitiva já registrada: navegação intermediária posterior nunca sobrescreve.
    return
  }

  const itemId = extractMarketplaceItemId(observedUrl)
  const isGenericNav = !itemId && isGenericMarketplaceDestination(observedUrl)
  if (!itemId && !isGenericNav) return

  const preexistingIds = new Set(
    collectBackgroundPreexistingItemIds(pending.initialUrl, pending.knownPreexistingItemIds),
  )

  // Registra a navegação como evidência intermediária durável (sobrevive a restart do SW).
  const currentEntries = pendingPublishes(storedState)
  if (currentEntries[pending.jobId]?.leaseToken === pending.leaseToken) {
    currentEntries[pending.jobId] = {
      ...currentEntries[pending.jobId],
      observedNavigation: {
        url: String(observedUrl).slice(0, 500),
        itemId: itemId || '',
        status: String(status || ''),
        observedAt: Date.now(),
      },
    }
    await chrome.storage.local.set({ pendingPublishes: currentEntries })
  }

  if (itemId && preexistingIds.has(itemId)) {
    if (consultation) return
    reconcileUncertainTabNavigation(pending, token, 'uncertain_preexisting_listing', {
      intermediateNavigation: true,
    })
    return
  }

  // Navegação isolada (mesmo para /marketplace/item/<id> diferente do inicial) NUNCA comprova
  // que o anúncio pertence ao veículo executado nem que está 'active'. Exige verificação positiva
  // correlacionada do DOM da aba de destino.
  const verification = await verifyTabPublicationTarget(tabId, pending)
  const verifiedId =
    String(verification?.externalListingId || '').trim() ||
    extractMarketplaceItemId(verification?.resultUrl || '')
  const verifiedNotPreexisting = !verifiedId || !preexistingIds.has(verifiedId)
  const isPositiveCorrelated = Boolean(
    verification?.ok === true &&
    verification.confirmed === true &&
    verification.identityVerified === true &&
    !verification.blocked &&
    !verification.errorBanner &&
    verifiedNotPreexisting &&
    POSITIVE_TAB_CONFIRMATION_STATUSES.has(String(verification.confirmationStatus || '')) &&
    VALID_CONFIRMED_LISTING_STATES.has(String(verification.listingState || '')),
  )

  if (consultation) {
    const state = await chrome.storage.local.get([
      'token',
      'activeAccountId',
      'instanceId',
      'pendingPublishes',
      'pendingResults',
      'confirmedPublishes',
    ])
    const live = state.pendingPublishes?.[pending.jobId]
    if (
      state.token !== token ||
      !isPositiveCorrelated ||
      !verifiedId ||
      (itemId && itemId !== verifiedId) ||
      live?.leaseToken !== pending.leaseToken ||
      live.commandUid !== pending.commandUid ||
      live.phase !== 'click_dispatched' ||
      state.confirmedPublishes?.[key] ||
      state.pendingResults?.[key]?.payload?.published ||
      Number(state.activeAccountId) !== pending.accountId ||
      state.instanceId !== pending.instanceId
    )
      return
  }
  if (isPositiveCorrelated) {
    await reconcilePublishedTab(verification.resultUrl || observedUrl, pending, token, verification)
    return
  }

  const uncertainStatus =
    verification?.ok === true &&
    typeof verification.confirmationStatus === 'string' &&
    verification.confirmationStatus.startsWith('uncertain_')
      ? verification.confirmationStatus
      : itemId
        ? 'uncertain_uncorrelated_listing'
        : 'uncertain_generic_navigation'

  reconcileUncertainTabNavigation(pending, token, uncertainStatus, {
    intermediateNavigation: true,
    observedUrl,
    observedItemId: itemId || '',
  })
}

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  const observedUrl = changeInfo.url || (changeInfo.status === 'complete' ? tab?.url || '' : '')
  if (!observedUrl) return
  const itemId = extractMarketplaceItemId(observedUrl)
  const isGenericNav = !itemId && isGenericMarketplaceDestination(observedUrl)
  if (!itemId && !isGenericNav) return
  chrome.storage.local.get(['pendingPublishes', 'pendingPublish', 'token'], (data) => {
    const matches = Object.values(pendingPublishes(data)).filter(
      (pending) => pending.tabId === tabId,
    )
    for (const pending of matches) {
      if (pending.phase !== 'click_dispatched') continue
      void handlePendingTabNavigation(
        tabId,
        observedUrl,
        changeInfo.status || '',
        pending,
        data.token,
      ).catch(() => {})
    }
  })
})
function reconcilePublishedTab(resultUrl, pending, token, verification) {
  if (!pending || pending.phase !== 'click_dispatched') return
  if (
    !verification ||
    verification.confirmed !== true ||
    verification.identityVerified !== true ||
    !POSITIVE_TAB_CONFIRMATION_STATUSES.has(String(verification.confirmationStatus || '')) ||
    !VALID_CONFIRMED_LISTING_STATES.has(String(verification.listingState || ''))
  ) {
    return
  }
  const verifiedItemId =
    String(verification.externalListingId || '').trim() || extractMarketplaceItemId(resultUrl)
  if (
    !verifiedItemId &&
    ['confirmed_listing_url', 'confirmed_correlated_selling_list'].includes(
      verification.confirmationStatus,
    )
  ) {
    return
  }
  const canonicalUrl = verifiedItemId
    ? `https://www.facebook.com/marketplace/item/${verifiedItemId}`
    : ''
  const buildFields = runtimeBuildPayload()
  const payload = {
    ...buildFields,
    ...pending.report,
    leaseToken: pending.leaseToken,
    tabId: pending.tabId,
    document: pending.document,
    documentId: pending.documentId,
    ...(pending.commandUid ? { commandUid: pending.commandUid } : {}),
    ...(pending.instanceId ? { instanceId: pending.instanceId } : {}),
    ...(Number.isSafeInteger(pending.policyRevision)
      ? { policyRevision: pending.policyRevision }
      : {}),
    published: true,
    publishAttempted: true,
    clickDispatched: true,
    ...(verifiedItemId ? { externalListingId: verifiedItemId } : {}),
    listingState: verification.listingState,
    executionStage: 'published',
    terminalStage: 'published',
    confirmationStatus: verification.confirmationStatus,
    externalConfirmationOrigin: 'background_tab_verified',
    ...(Array.isArray(verification.matchedAttributes) && verification.matchedAttributes.length
      ? { matchedListingAttributes: verification.matchedAttributes.slice(0, 8) }
      : {}),
    ...(canonicalUrl ? { resultUrl: canonicalUrl } : {}),
    extensionVersion: chrome.runtime.getManifest().version,
  }
  return queueFillResult(pending.jobId, token, payload).catch(() => {})
}
function reconcileUncertainTabNavigation(pending, token, confirmationStatus, meta = {}) {
  if (!pending || pending.phase !== 'click_dispatched') return
  const buildFields = runtimeBuildPayload()
  const existingIssues = Array.isArray(pending.report?.flowIssues) ? pending.report.flowIssues : []
  const issueMessageByStatus = {
    uncertain_preexisting_listing:
      'A aba navegou para um anúncio preexistente após o clique; confirmação recusada para reconciliação.',
    uncertain_unrelated_listing:
      'A aba navegou para um anúncio de outro veículo após o clique; confirmação recusada para reconciliação.',
    uncertain_uncorrelated_listing:
      'A aba navegou para uma URL de anúncio sem correlação comprovada com o veículo executado; resultado preservado como incerto.',
    uncertain_ambiguous_listing:
      'Foram encontrados múltiplos anúncios candidatos na lista do Marketplace após o clique; confirmação recusada por ambiguidade.',
    uncertain_error_banner:
      'Banner de erro detectado no Marketplace após o clique; resultado preservado como incerto.',
    uncertain_challenge:
      'Desafio de segurança detectado no Marketplace após o clique; resultado preservado como incerto.',
    uncertain_generic_navigation:
      'A aba navegou para uma página genérica do Marketplace após o clique sem comprovar o anúncio específico; resultado preservado como incerto.',
  }
  const issueMessage =
    issueMessageByStatus[confirmationStatus] || issueMessageByStatus.uncertain_generic_navigation
  const payload = {
    ...buildFields,
    ...pending.report,
    leaseToken: pending.leaseToken,
    tabId: pending.tabId,
    document: pending.document,
    documentId: pending.documentId,
    ...(pending.commandUid ? { commandUid: pending.commandUid } : {}),
    ...(pending.instanceId ? { instanceId: pending.instanceId } : {}),
    ...(Number.isSafeInteger(pending.policyRevision)
      ? { policyRevision: pending.policyRevision }
      : {}),
    published: false,
    publishAttempted: true,
    clickDispatched: true,
    publishPhase: 'result_unknown',
    listingState: 'uncertain',
    executionStage: 'publication_uncertain',
    terminalStage: 'publication_uncertain',
    confirmationStatus,
    ...(meta.intermediateNavigation ? { intermediateNavigation: true } : {}),
    resultUrl: '',
    flowIssues: [...existingIssues, issueMessage].slice(0, 10),
    extensionVersion: chrome.runtime.getManifest().version,
  }
  void queueFillResult(pending.jobId, token, payload).catch(() => {})
}

// Retain results from different jobs/leases independently, including late navigation
// confirmations. Serialize storage writes; an old acknowledgement cannot erase a newer result.
let resultStoreOperation = Promise.resolve()
let resultSequence = 0
let flushingResults = false
function changePendingResults(change) {
  const operation = resultStoreOperation.then(async () => {
    const stored = await chrome.storage.local.get(['pendingResults', 'pendingResult'])
    const entries = { ...(stored.pendingResults || {}) }
    if (stored.pendingResult?.jobId && stored.pendingResult?.leaseToken) {
      const legacy = stored.pendingResult
      const key = `${legacy.jobId}:${legacy.leaseToken}`
      if (!entries[key]) entries[key] = { ...legacy, version: legacy.version || 'legacy' }
    }
    const result = change(entries)
    await chrome.storage.local.set({ pendingResults: entries })
    await chrome.storage.local.remove('pendingResult')
    return result
  })
  resultStoreOperation = operation.catch(() => {})
  return operation
}
function hasQuarantinedResult(entries, jobId) {
  return Object.values(entries || {}).some(
    (entry) => entry.rejectedAt && !entry.resolvedAt && entry.jobId === jobId,
  )
}
const conflictCodes = new Set([
  'lease_mismatch',
  'identity_mismatch',
  'lease_expired',
  'status_changed',
  'result_conflict',
])
async function quarantineResult(entry, error) {
  const key = `${entry.jobId}:${entry.leaseToken}`
  const code = conflictCodes.has(error.conflictCode) ? error.conflictCode : 'unknown_conflict'
  await changePendingResults((entries) => {
    const current = entries[key] || entry
    // Preserve the original rejected report and any newer report in flight.
    entries[key] = {
      ...current,
      rejectedAt: current.rejectedAt || Date.now(),
      conflictCode: code,
      conflictId:
        Number.isSafeInteger(error.conflictId) && error.conflictId > 0 ? error.conflictId : null,
      firstRejectedPayload: current.firstRejectedPayload || entry.payload,
    }
  })
  const state = await chrome.storage.local.get(['pendingJob', 'activeAccountId'])
  const sameExecution =
    state.pendingJob?.jobId === entry.jobId && state.pendingJob.leaseToken === entry.leaseToken
  if (sameExecution) await clearPendingExecution(state.pendingJob)
  if (sameExecution || (entry.accountId && entry.accountId === state.activeAccountId)) {
    await chrome.storage.local.set({
      autoRun: false,
      autoRunManuallyPaused: true,
      localPauseReason: {
        accountId: entry.accountId || state.activeAccountId,
        code: 'result_conflict',
      },
    })
  }
  // Retain pendingPublishes and all evidence; do not retry the rejected lease.
}
async function recordConfirmedPublish(entry, serverResponse) {
  if (!entry?.jobId || !entry?.leaseToken) return
  const serverStatus =
    typeof serverResponse?.status === 'string' ? serverResponse.status.trim() : ''
  const serverConfirmed =
    serverResponse?.ok === true && (serverStatus === 'completed' || serverStatus === 'removed')
  if (!serverConfirmed) return
  if (entry.payload?.published !== true && serverResponse.preservedConfirmedPublication !== true)
    return
  const key = `${entry.jobId}:${entry.leaseToken}`
  const { confirmedPublishes } = await chrome.storage.local.get('confirmedPublishes')
  const next = { ...(confirmedPublishes || {}) }
  next[key] = {
    jobId: entry.jobId,
    leaseToken: entry.leaseToken,
    serverStatus,
    externalListingId: String(entry.payload.externalListingId || ''),
    listingState: String(entry.payload.listingState || ''),
    confirmationStatus: String(entry.payload.confirmationStatus || ''),
    resultUrl: String(entry.payload.resultUrl || ''),
    confirmedAt: Date.now(),
  }
  const keys = Object.keys(next)
  if (keys.length > 50) {
    keys
      .sort((a, b) => Number(next[a]?.confirmedAt || 0) - Number(next[b]?.confirmedAt || 0))
      .slice(0, keys.length - 50)
      .forEach((oldKey) => delete next[oldKey])
  }
  await chrome.storage.local.set({ confirmedPublishes: next })
}
async function annotatePendingPublishServerAck(jobId, leaseToken, ackInfo) {
  const stored = await chrome.storage.local.get(['pendingPublishes', 'pendingPublish'])
  const entries = pendingPublishes(stored)
  const current = entries[jobId]
  if (!current || (leaseToken && current.leaseToken !== leaseToken)) return
  entries[jobId] = {
    ...current,
    lastServerAck: {
      status: String(ackInfo.status || 'ambiguous'),
      downgraded: ackInfo.downgraded === true,
      ...(ackInfo.reviewKind ? { reviewKind: String(ackInfo.reviewKind) } : {}),
      at: Date.now(),
    },
  }
  await chrome.storage.local.set({ pendingPublishes: entries })
}
async function acknowledgeResult(entry, serverResponse = null) {
  const key = `${entry.jobId}:${entry.leaseToken}`
  const resp = serverResponse && typeof serverResponse === 'object' ? serverResponse : null
  const serverStatus = typeof resp?.status === 'string' ? resp.status.trim() : ''
  const hasExplicitServerDecision = resp?.ok === true && Boolean(serverStatus)
  const serverConfirmedCompletion =
    hasExplicitServerDecision && (serverStatus === 'completed' || serverStatus === 'removed')
  const serverAwaitingConfirmation =
    hasExplicitServerDecision &&
    (serverStatus === 'awaiting_confirmation' || resp?.publishResultUnknown === true)
  const isPublishPayload =
    entry?.payload?.published === true || entry?.payload?.publishAttempted === true
  const serverDowngradedPublish = entry?.payload?.published === true && serverAwaitingConfirmation

  // HTTP 200 sem decisão explícita do servidor (ex.: resposta ambígua/incompleta sem status)
  // NUNCA comprova publicação externa: preserva outbox, pendingPublishes e não marca confirmedPublishes.
  if (isPublishPayload && !hasExplicitServerDecision) {
    await changePendingResults((entries) => {
      if (entries[key]?.version !== entry.version || entries[key]?.rejectedAt) return false
      entries[key] = {
        ...entries[key],
        lastServerStatus: serverStatus || 'ambiguous',
        ambiguousAckAt: Date.now(),
      }
      return true
    })
    await annotatePendingPublishServerAck(entry.jobId, entry.leaseToken, {
      status: serverStatus || 'ambiguous',
      downgraded: false,
    })
    return
  }

  const acknowledged = await changePendingResults((entries) => {
    if (entries[key]?.version !== entry.version || entries[key]?.rejectedAt) return false
    delete entries[key]
    return true
  })
  if (!acknowledged) return

  // Somente registra confirmação definitiva quando o SERVIDOR confirmar conclusão (completed/removed).
  if (
    serverConfirmedCompletion &&
    (entry.payload.published === true || resp?.preservedConfirmedPublication === true)
  ) {
    await recordConfirmedPublish(entry, resp)
  } else if (isPublishPayload && serverAwaitingConfirmation) {
    // Servidor retornou awaiting_confirmation (incluindo rebaixamento de published:true):
    // preserva pendingPublishes e registra a decisão efetiva para sobreviver a restart do SW.
    await annotatePendingPublishServerAck(entry.jobId, entry.leaseToken, {
      status: serverStatus || 'awaiting_confirmation',
      downgraded: serverDowngradedPublish,
      reviewKind: resp?.reviewKind || null,
    })
  }

  const { pendingJob } = await chrome.storage.local.get('pendingJob')
  const isIntermediateNavigation =
    entry.payload.intermediateNavigation === true && entry.payload.published !== true
  if (
    !isIntermediateNavigation &&
    pendingJob?.jobId === entry.jobId &&
    pendingJob.leaseToken === entry.leaseToken
  ) {
    const isDraftValidation = pendingJob.commandPurpose === 'draft_validation'
    const closeValidationTab =
      isDraftValidation &&
      hasExplicitServerDecision &&
      typeof resp.draftValidation?.passed === 'boolean' &&
      !entry.payload.published &&
      !entry.payload.publishAttempted &&
      entry.payload.clickDispatched !== true &&
      entry.payload.draftValidation?.validationCompleted === true &&
      entry.payload.draftValidation?.validationTerminal === true &&
      ['audience_ready_groups_validated', 'terminal_validation_failure'].includes(
        entry.payload.draftValidation?.tabCloseReason,
      ) &&
      entry.payload.draftValidation?.audienceStage?.transitionPending === false &&
      (!pendingJob.documentId || pendingJob.documentId === entry.payload.documentId) &&
      Number.isInteger(pendingJob.tabId)
    if (
      !isDraftValidation ||
      closeValidationTab ||
      entry.payload.draftValidation?.audienceStage?.transitionPending !== true
    ) {
      await clearPendingExecution(pendingJob)
    }
    if (closeValidationTab && typeof chrome.tabs?.remove === 'function') {
      const requestedAt = Date.now()
      const commandUid = pendingJob.commandUid || pendingJob.centralReservation?.commandUid || ''
      const closeReason = entry.payload.draftValidation.tabCloseReason
      const stage = entry.payload.draftValidation.audienceStage?.state || ''
      const closeResult = await safeRemoveTab(pendingJob.tabId, {
        jobId: entry.jobId,
        accountId: pendingJob.accountId,
        commandUid,
        commandPurpose: 'draft_validation',
        stage,
        reason: closeReason,
      })
      await chrome.storage.local.set({
        lastValidationTabClosure: {
          jobId: entry.jobId,
          commandUid,
          reason: closeReason,
          stage,
          resultReceived: true,
          transitionPending: false,
          serverDecision: resp.draftValidation.aborted
            ? 'aborted'
            : resp.draftValidation.passed
              ? 'passed'
              : 'failed',
          requested: closeResult.requested,
          closed: closeResult.closed,
          ...(closeResult.error ? { closeError: closeResult.error } : {}),
          requestedAt,
          closedAt: closeResult.closed ? Date.now() : null,
        },
      })
    }
  }
  const canReleasePendingPublish =
    serverConfirmedCompletion ||
    (entry.payload.publishNotClicked === true &&
      !entry.payload.published &&
      !entry.payload.publishAttempted &&
      hasExplicitServerDecision)
  if (canReleasePendingPublish) {
    removePendingPublish(entry.jobId, undefined, entry.leaseToken)
  }
  if (!recoveryInFlight && !isIntermediateNavigation) void consumeQueue()
}
async function deliverResult(entry, token) {
  const key = `${entry.jobId}:${entry.leaseToken}`
  const { pendingResults } = await chrome.storage.local.get('pendingResults')
  if (pendingResults?.[key]?.rejectedAt)
    throw new Error('Resultado em conflito, preservado para revisão.')
  try {
    const data = await sendFillResult(entry.jobId, token, entry.payload)
    await acknowledgeResult(entry, data)
    return data
  } catch (error) {
    if (error.status === 409) await quarantineResult(entry, error)
    throw error
  }
}
async function queueFillResult(jobId, token, payload) {
  const key = `${jobId}:${payload.leaseToken}`
  const { pendingJob, activeAccountId, confirmedPublishes } = await chrome.storage.local.get([
    'pendingJob',
    'activeAccountId',
    'confirmedPublishes',
  ])
  // Um resultado intermediário ou incerto atrasado NUNCA sobrescreve uma confirmação definitiva já persistida.
  if (confirmedPublishes?.[key] && payload.published !== true) {
    return { ok: true, status: 'completed', preservedConfirmed: true }
  }
  const accountId =
    pendingJob?.jobId === jobId && pendingJob.leaseToken === payload.leaseToken
      ? Number(pendingJob.accountId || activeAccountId) || null
      : null
  let skippedDowngrade = false
  const entry = await changePendingResults((entries) => {
    const previous = entries[key]
    if (previous?.rejectedAt) {
      if (payload.published === true && previous.payload.published !== true)
        entries[key] = {
          ...previous,
          payload,
          version: `${Date.now()}:${++resultSequence}`,
          resolvedAt: null,
          resolution: null,
        }
      return entries[key]
    }
    if (previous?.payload.published && !payload.published) {
      skippedDowngrade = true
      return previous
    }
    const next = {
      jobId,
      accountId: accountId || previous?.accountId || null,
      leaseToken: payload.leaseToken,
      payload,
      queuedAt: Date.now(),
      lastAttemptAt: Date.now(),
      attempts: 0,
      version: `${Date.now()}:${++resultSequence}`,
    }
    entries[key] = next
    return next
  })
  if (skippedDowngrade) {
    return { ok: true, preservedConfirmed: true, entry }
  }
  if (!token) {
    // Preserve durably in pendingResults outbox when session/network is transiently unavailable
    // so recoverConsumer() / alarm flushes it once auth returns without losing publish evidence.
    return { queuedOffline: true, entry }
  }
  return deliverResult(entry, token)
}
// Only archive a server-verified terminal decision for this exact rejected request.
async function synchronizeConflictResolutions() {
  const { pendingResults, token, refreshToken } = await chrome.storage.local.get([
    'pendingResults',
    'token',
    'refreshToken',
  ])
  if (!token && !refreshToken) return
  const entries = Object.values(pendingResults || {})
    .filter(
      (e) =>
        e.rejectedAt && !e.resolvedAt && Number.isSafeInteger(e.conflictId) && e.conflictId > 0,
    )
    .slice(0, 20)
  for (const entry of entries) {
    try {
      const original = entry.firstRejectedPayload || entry.payload
      const response = await authorizedFetch(
        API + '/extension/conflicts/status',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            conflictId: entry.conflictId,
            jobId: entry.jobId,
            leaseToken: entry.leaseToken,
            tabId: original.tabId,
            document: original.document,
            documentId: original.documentId,
          }),
        },
        { attempts: 1, timeoutMs: 8000 },
      )
      if (!response.ok) continue
      const result = await response.json()
      if (
        result.resolved !== true ||
        result.conflictId !== entry.conflictId ||
        result.jobId !== entry.jobId ||
        !['published', 'not_published', 'removed'].includes(result.outcome)
      )
        continue
      await changePendingResults((all) => {
        const key = entry.jobId + ':' + entry.leaseToken,
          current = all[key]
        if (
          !current ||
          current.version !== entry.version ||
          current.conflictId !== entry.conflictId ||
          current.resolvedAt
        )
          return
        // Stronger evidence received after the rejection needs independent review.
        if (current.payload?.published === true && original.published !== true) return
        all[key] = { ...current, resolvedAt: Date.now(), resolution: result.outcome }
      })
    } catch {
      /* Preserve quarantine on unavailable or invalid server response. */
    }
  }
}
async function flushPendingResults() {
  if (flushingResults) return
  flushingResults = true
  try {
    const { token } = await chrome.storage.local.get('token')
    if (!token && !(await chrome.storage.local.get('refreshToken')).refreshToken) return
    const due = await changePendingResults((entries) =>
      Object.values(entries).filter((entry) => {
        if (entry.rejectedAt) return false
        if (
          Date.now() - (entry.lastAttemptAt || entry.queuedAt || 0) <
          pendingResultRetryDelayMs(entry.attempts || 0)
        )
          return false
        entry.attempts = (entry.attempts || 0) + 1
        entry.lastAttemptAt = Date.now()
        return true
      }),
    )
    for (const entry of due) await deliverResult(entry, token).catch(() => {})
  } finally {
    flushingResults = false
  }
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message.type === 'AUTOFLOW_REFRESH_SESSION') {
    void refreshSession()
      .then((token) => sendResponse(token ? { ok: true, token } : { ok: false }))
      .catch(() => sendResponse({ ok: false }))
    return true
  }
  if (message.type === 'AUTOFLOW_GET_RELOAD_JOB') {
    // A content script must never start another tab's pending job.
    void chrome.storage.local
      .get('pendingJob')
      .then(({ pendingJob }) => {
        const authorized = Boolean(
          pendingJob?.leaseToken && senderMatchesExecution(_sender, pendingJob, false),
        )
        sendResponse({ ok: true, task: authorized ? pendingJob : null })
      })
      .catch(() => sendResponse({ ok: true, task: null }))
    return true
  }
  if (message.type === 'AUTOFLOW_START_MANUAL_JOB') {
    void launchManualJob(
      Number(message.jobId),
      Number(message.accountId),
      String(message.instanceId || ''),
    )
      .then(sendResponse)
      .catch((error) =>
        sendResponse({ ok: false, error: error instanceof Error ? error.message : String(error) }),
      )
    return true
  }
  if (message.type === 'AUTOFLOW_CHECK_MARKETPLACE') {
    const tabId = Number(message.tabId)
    if (!Number.isInteger(tabId) || tabId < 1) {
      sendResponse({ ready: false, reason: 'Aba inválida.' })
      return
    }
    void chrome.tabs
      .get(tabId)
      .then((tab) => {
        if (!/^https:\/\/www\.facebook\.com\/marketplace\/create\/vehicle/.test(tab.url || ''))
          return { ready: false, reason: 'Abra o formulário de veículo no Facebook.' }
        return marketplaceReady(tabId)
      })
      .then(async (status) => {
        const { activeAccountId } = await chrome.storage.local.get('activeAccountId')
        await chrome.storage.local.set({
          facebookSession: {
            accountId: activeAccountId,
            ready: Boolean(status.ready),
            reason: status.reason,
            checkedAt: Date.now(),
          },
        })
        sendResponse(status)
      })
      .catch(() => sendResponse({ ready: false, reason: 'A aba do Facebook não está acessível.' }))
    return true
  }
  if (message.type === 'AUTOFLOW_SYNC_AUTONOMY') {
    void reportExtensionPresence()
    void synchronizeAutonomousConsumption()
      .then(async (enabled) => {
        if (enabled) await consumeQueue()
        const { autoRun } = await chrome.storage.local.get('autoRun')
        sendResponse({ ok: true, autoRun: Boolean(autoRun) })
      })
      .catch((error) =>
        sendResponse({ ok: false, error: error instanceof Error ? error.message : String(error) }),
      )
    return true
  }
  if (message.type === 'AUTOFLOW_RUN_QUEUE') {
    void consumeQueue().then(() => sendResponse({ ok: true }))
    return true
  }
  if (message.type === 'AUTOFLOW_EXECUTION_STARTED') {
    const documentId = String(_sender.documentId || '')
    if (!/^[a-zA-Z0-9_-]{8,200}$/.test(documentId)) {
      sendResponse({ ok: false, error: 'Este navegador não forneceu a identidade do documento.' })
      return
    }
    chrome.storage.local.get(['pendingJob', 'token', 'instanceId'], (data) => {
      const job = data.pendingJob
      if (
        !job ||
        job.jobId !== message.jobId ||
        !senderMatchesExecution(_sender, job, false) ||
        message.document !== job.document ||
        !data.token
      ) {
        sendResponse({ ok: false, error: 'A execução não corresponde a esta aba.' })
        return
      }
      const commandUid = job.commandUid || job.centralReservation?.commandUid
      const resolvedInstanceId = commandUid ? job.instanceId || data.instanceId : undefined
      const policyRevision = Number.isSafeInteger(job.policyRevision)
        ? job.policyRevision
        : job.centralReservation?.revision
      authorizedFetch(`${API}/extension/jobs/${job.jobId}/bind-document`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + data.token },
        body: JSON.stringify({
          leaseToken: job.leaseToken,
          tabId: job.tabId,
          document: job.document,
          documentId,
          ...(commandUid ? { commandUid } : {}),
          ...(resolvedInstanceId ? { instanceId: resolvedInstanceId } : {}),
          ...(Number.isSafeInteger(policyRevision) ? { policyRevision } : {}),
        }),
      })
        .then(async (response) => {
          const result = await response.json()
          if (!response.ok)
            throw new Error(result.error || 'Não foi possível vincular o documento.')
          const boundJob = { ...job, documentId }
          chrome.storage.local.set({ pendingJob: boundJob }, () =>
            sendResponse({ ok: true, documentId }),
          )
        })
        .catch((error) => sendResponse({ ok: false, error: error.message || String(error) }))
    })
    return true
  }
  if (message.type === 'AUTOFLOW_EXECUTION_ACTIVITY') {
    chrome.storage.local.get(
      ['pendingJob', 'token', 'instanceId'],
      ({ pendingJob, token, instanceId }) => {
        if (
          !token ||
          !pendingJob?.leaseToken ||
          pendingJob.jobId !== message.jobId ||
          message.document !== pendingJob.document ||
          message.documentId !== pendingJob.documentId ||
          !senderMatchesExecution(_sender, pendingJob)
        ) {
          sendResponse({
            ok: false,
            error: 'A atividade não corresponde ao documento em execução.',
          })
          return
        }
        const commandUid = pendingJob.commandUid || pendingJob.centralReservation?.commandUid
        const resolvedInstanceId = commandUid ? pendingJob.instanceId || instanceId : undefined
        const policyRevision = Number.isSafeInteger(pendingJob.policyRevision)
          ? pendingJob.policyRevision
          : pendingJob.centralReservation?.revision
        const stage =
          typeof message.stage === 'string' && /^[a-z0-9_-]{1,40}$/.test(message.stage)
            ? message.stage
            : ''
        authorizedFetch(`${API}/extension/jobs/${pendingJob.jobId}/heartbeat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
          body: JSON.stringify({
            leaseToken: pendingJob.leaseToken,
            tabId: pendingJob.tabId,
            document: pendingJob.document,
            documentId: pendingJob.documentId,
            ...(stage ? { stage } : {}),
            ...(commandUid ? { commandUid } : {}),
            ...(resolvedInstanceId ? { instanceId: resolvedInstanceId } : {}),
            ...(Number.isSafeInteger(policyRevision) ? { policyRevision } : {}),
          }),
        })
          .then(async (response) => {
            const result = await response.json()
            if (!response.ok) {
              if (response.status === 409) chrome.storage.local.remove('pendingJob')
              sendResponse({
                ok: false,
                status: response.status,
                code: result.code || '',
                error: result.error || 'O bloqueio desta execução expirou.',
              })
              return
            }
            const current = await chrome.storage.local.get('pendingJob')
            if (
              current.pendingJob?.jobId === pendingJob.jobId &&
              current.pendingJob.leaseToken === pendingJob.leaseToken
            ) {
              await chrome.storage.local.set({
                pendingJob: {
                  ...current.pendingJob,
                  ...(result.leaseExpiresAt ? { leaseExpiresAt: result.leaseExpiresAt } : {}),
                  ...(result.executionStage ? { executionStage: result.executionStage } : {}),
                  lastHeartbeatAt: Date.now(),
                },
              })
            }
            sendResponse({ ok: true, leaseExpiresAt: result.leaseExpiresAt || null })
          })
          .catch((error) => sendResponse({ ok: false, error: error.message || String(error) }))
      },
    )
    return true
  }
  if (message.type === 'AUTOFLOW_PUBLISH_ABORTED') {
    chrome.storage.local.get(
      ['pendingJob', 'pendingPublishes', 'pendingPublish', 'token', 'instanceId'],
      (data) => {
        const job = data.pendingJob
        if (
          !job ||
          job.jobId !== message.jobId ||
          !senderMatchesExecution(_sender, job) ||
          message.document !== job.document ||
          message.documentId !== job.documentId ||
          !data.token
        ) {
          sendResponse({ ok: false, error: 'A execução não pode ser conciliada nesta aba.' })
          return
        }
        const commandUid = job.commandUid || job.centralReservation?.commandUid
        const resolvedInstanceId = commandUid ? job.instanceId || data.instanceId : undefined
        const policyRevision = Number.isSafeInteger(job.policyRevision)
          ? job.policyRevision
          : job.centralReservation?.revision
        authorizedFetch(`${API}/extension/jobs/${job.jobId}/publish-not-clicked`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + data.token },
          body: JSON.stringify({
            leaseToken: job.leaseToken,
            tabId: job.tabId,
            document: job.document,
            documentId: job.documentId,
            ...(commandUid ? { commandUid } : {}),
            ...(resolvedInstanceId ? { instanceId: resolvedInstanceId } : {}),
            ...(Number.isSafeInteger(policyRevision) ? { policyRevision } : {}),
          }),
        })
          .then(async (response) => {
            const result = await response.json()
            if (!response.ok)
              throw new Error(
                result.error || 'Não foi possível registrar que o botão não foi clicado.',
              )
            removePendingPublish(job.jobId, () => sendResponse({ ok: true }))
          })
          .catch((error) => sendResponse({ ok: false, error: error.message || String(error) }))
      },
    )
    return true
  }
  if (message.type === 'AUTOFLOW_PUBLISH_CHECK') {
    chrome.storage.local.get(
      ['pendingJob', 'token', 'instanceId', 'pendingPublishes', 'pendingPublish'],
      ({ pendingJob, token, instanceId, pendingPublishes: storedPublishes, pendingPublish }) => {
        if (
          !senderMatchesExecution(_sender, pendingJob) ||
          (message.document && message.document !== pendingJob?.document) ||
          (message.documentId && message.documentId !== pendingJob?.documentId)
        ) {
          sendResponse({ ok: false, error: 'A mensagem veio de outra aba ou documento.' })
          return
        }
        if (!token || pendingJob?.jobId !== message.jobId || !pendingJob?.leaseToken) {
          sendResponse({ ok: false, error: 'A execução não está mais ativa.' })
          return
        }
        const existingPublish = pendingPublishes({
          pendingPublishes: storedPublishes,
          pendingPublish,
        })[message.jobId]
        if (existingPublish && existingPublish.phase === 'click_dispatched') {
          sendResponse({
            ok: false,
            error: 'Uma tentativa de publicação já foi disparada para este trabalho.',
            duplicatePrevented: true,
          })
          return
        }
        if (
          pendingJob.commandPurpose === 'draft_validation' ||
          pendingJob.centralReservation?.commandPurpose === 'draft_validation' ||
          pendingJob.automation?.validationOnly === true
        ) {
          sendResponse({
            ok: false,
            error: 'Publicação bloqueada na origem durante validação em rascunho.',
            draftValidationBlocked: true,
          })
          return
        }
        const commandUid = pendingJob.commandUid || pendingJob.centralReservation?.commandUid
        const resolvedInstanceId = pendingJob.instanceId || instanceId
        const policyRevision = Number.isSafeInteger(pendingJob.policyRevision)
          ? pendingJob.policyRevision
          : pendingJob.centralReservation?.revision
        authorizedFetch(`${API}/extension/jobs/${pendingJob.jobId}/publish-check`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
          body: JSON.stringify({
            leaseToken: pendingJob.leaseToken,
            tabId: pendingJob.tabId,
            document: pendingJob.document,
            documentId: pendingJob.documentId,
            ...(commandUid ? { commandUid } : {}),
            ...(resolvedInstanceId ? { instanceId: resolvedInstanceId } : {}),
            ...(Number.isSafeInteger(policyRevision) ? { policyRevision } : {}),
          }),
        })
          .then(async (response) => {
            const data = await response.json()
            if (!response.ok) throw new Error(data.error || 'A publicação não foi autorizada.')
            sendResponse({ ok: true })
          })
          .catch((error) => sendResponse({ ok: false, error: error.message }))
      },
    )
    return true
  }
  if (message.type === 'AUTOFLOW_PUBLISH_CLICK_DISPATCHED') {
    chrome.storage.local.get(
      ['pendingJob', 'pendingPublishes', 'pendingPublish'],
      ({ pendingJob, pendingPublishes: storedPublishes, pendingPublish }) => {
        if (!senderMatchesExecution(_sender, pendingJob) || pendingJob?.jobId !== message.jobId) {
          sendResponse({ ok: false })
          return
        }
        const entries = pendingPublishes({ pendingPublishes: storedPublishes, pendingPublish })
        const current = entries[message.jobId]
        if (current) {
          const mergedPreexisting = collectBackgroundPreexistingItemIds(current.initialUrl, [
            ...(Array.isArray(current.knownPreexistingItemIds)
              ? current.knownPreexistingItemIds
              : []),
            ...(Array.isArray(message.knownPreexistingItemIds)
              ? message.knownPreexistingItemIds
              : []),
          ])
          const expectedListing =
            sanitizeExpectedListingForBackground(message.expectedListing, pendingJob?.vehicle) ||
            current.expectedListing ||
            null
          const expectedListingTokens =
            Array.isArray(message.expectedListingTokens) && message.expectedListingTokens.length
              ? message.expectedListingTokens.map(String).slice(0, 12)
              : current.expectedListingTokens || []
          entries[message.jobId] = {
            ...current,
            phase: 'click_dispatched',
            clickDispatchedAt: Date.now(),
            knownPreexistingItemIds: mergedPreexisting,
            ...(expectedListing ? { expectedListing } : {}),
            ...(expectedListingTokens.length ? { expectedListingTokens } : {}),
          }
          chrome.storage.local.set({ pendingPublishes: entries }, () => sendResponse({ ok: true }))
        } else {
          sendResponse({ ok: false })
        }
      },
    )
    return true
  }
  if (message.type === 'AUTOFLOW_PUBLISH_STARTED') {
    const tabId = _sender.tab?.id
    if (!tabId) {
      sendResponse({ ok: false, error: 'A guia do Facebook não foi identificada.' })
      return
    }
    chrome.storage.local.get(
      ['pendingJob', 'token', 'instanceId'],
      ({ pendingJob, token, instanceId }) => {
        if (
          !senderMatchesExecution(_sender, pendingJob) ||
          message.document !== pendingJob?.document ||
          message.documentId !== pendingJob?.documentId
        ) {
          sendResponse({ ok: false, error: 'A publicação foi iniciada em outra aba ou documento.' })
          return
        }
        if (
          pendingJob.commandPurpose === 'draft_validation' ||
          pendingJob.centralReservation?.commandPurpose === 'draft_validation' ||
          pendingJob.automation?.validationOnly === true
        ) {
          sendResponse({
            ok: false,
            error: 'Publicação bloqueada na origem durante validação em rascunho.',
            draftValidationBlocked: true,
          })
          return
        }
        const leaseToken = pendingJob?.jobId === message.jobId ? pendingJob.leaseToken : ''
        if (!token || !leaseToken) {
          sendResponse({ ok: false, error: 'A execução não está mais ativa.' })
          return
        }
        const commandUid = pendingJob.commandUid || pendingJob.centralReservation?.commandUid
        const resolvedInstanceId = pendingJob.instanceId || instanceId
        const policyRevision = Number.isSafeInteger(pendingJob.policyRevision)
          ? pendingJob.policyRevision
          : pendingJob.centralReservation?.revision
        chrome.storage.local.get(['pendingPublishes', 'pendingPublish'], (stored) => {
          const entries = pendingPublishes(stored)
          if (entries[message.jobId]) {
            sendResponse({
              ok: false,
              error: 'Uma tentativa de publicação já está registrada para este trabalho.',
              duplicatePrevented: true,
            })
            return
          }
          const initialUrl = String(_sender.tab?.url || _sender.url || '')
          const expectedListing = sanitizeExpectedListingForBackground(
            message.expectedListing,
            pendingJob?.vehicle,
          )
          const expectedListingTokens = Array.isArray(message.expectedListingTokens)
            ? message.expectedListingTokens.map(String).slice(0, 12)
            : expectedListing
              ? [expectedListing.model, expectedListing.make, expectedListing.year].filter(Boolean)
              : []
          const knownPreexistingItemIds = collectBackgroundPreexistingItemIds(
            initialUrl,
            message.knownPreexistingItemIds,
          )
          entries[message.jobId] = {
            tabId,
            jobId: message.jobId,
            accountId: Number(pendingJob.accountId) || null,
            leaseToken,
            document: pendingJob.document,
            documentId: pendingJob.documentId,
            initialUrl,
            knownPreexistingItemIds,
            ...(expectedListing ? { expectedListing } : {}),
            ...(expectedListingTokens.length ? { expectedListingTokens } : {}),
            ...(commandUid ? { commandUid } : {}),
            ...(resolvedInstanceId ? { instanceId: resolvedInstanceId } : {}),
            ...(Number.isSafeInteger(policyRevision) ? { policyRevision } : {}),
            commandPurpose: pendingJob.commandPurpose || 'publish',
            phase: 'intent_persisted',
            intentPersistedAt: Date.now(),
            report: message.report,
          }
          chrome.storage.local.set({ pendingPublishes: entries }, () =>
            chrome.storage.local.remove('pendingPublish', () => {
              authorizedFetch(`${API}/extension/jobs/${message.jobId}/publish-started`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
                body: JSON.stringify({
                  leaseToken,
                  tabId,
                  document: pendingJob.document,
                  documentId: pendingJob.documentId,
                  report: message.report,
                  ...(commandUid ? { commandUid } : {}),
                  ...(resolvedInstanceId ? { instanceId: resolvedInstanceId } : {}),
                  ...(Number.isSafeInteger(policyRevision) ? { policyRevision } : {}),
                }),
              })
                .then(async (response) => {
                  const result = await response.json().catch(() => ({}))
                  if (!response.ok) {
                    removePendingPublish(
                      message.jobId,
                      () =>
                        sendResponse({
                          ok: false,
                          error: result.error || 'A publicação não foi autorizada.',
                        }),
                      leaseToken,
                    )
                    return
                  }
                  sendResponse({ ok: true })
                })
                .catch((error) => {
                  // Network error: server may or may not have persisted publish_attempt_at.
                  // Mark entry as intent_uncertain so duplicate publish is prevented until reconciled.
                  chrome.storage.local.get(['pendingPublishes', 'pendingPublish'], (latest) => {
                    const latestEntries = pendingPublishes(latest)
                    if (latestEntries[message.jobId]) {
                      latestEntries[message.jobId] = {
                        ...latestEntries[message.jobId],
                        phase: 'intent_uncertain',
                      }
                      chrome.storage.local.set({ pendingPublishes: latestEntries }, () =>
                        sendResponse({
                          ok: false,
                          error:
                            error?.message ||
                            'Falha de comunicação ao registrar intenção de publicação.',
                        }),
                      )
                    } else {
                      sendResponse({
                        ok: false,
                        error:
                          error?.message ||
                          'Falha de comunicação ao registrar intenção de publicação.',
                      })
                    }
                  })
                })
            }),
          )
        })
      },
    )
    return true
  }
  if (message.type === 'AUTOFLOW_GROUPS_METADATA') {
    chrome.storage.local.get(
      ['pendingJob', 'token', 'activeAccountId'],
      ({ pendingJob, token, activeAccountId }) => {
        const accountId = Number(pendingJob?.accountId || activeAccountId) || 0
        if (
          !token ||
          !accountId ||
          !pendingJob ||
          pendingJob.jobId !== message.jobId ||
          !senderMatchesExecution(_sender, pendingJob) ||
          message.document !== pendingJob.document ||
          !Array.isArray(message.groups) ||
          !message.groups.length
        ) {
          sendResponse({ ok: true, forwarded: false })
          return
        }
        authorizedFetch(
          `${API}/extension/groups/telemetry`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
            body: JSON.stringify({
              accountId,
              jobId: pendingJob.jobId,
              collectedAt:
                typeof message.collectedAt === 'string'
                  ? message.collectedAt
                  : new Date().toISOString(),
              groups: message.groups.slice(0, 250),
            }),
          },
          { attempts: 1, timeoutMs: 6000 },
        )
          .then((response) => sendResponse({ ok: true, forwarded: response.ok }))
          .catch(() => sendResponse({ ok: true, forwarded: false }))
      },
    )
    return true
  }
  if (message.type === 'AUTOFLOW_FETCH_IMAGE') {
    let imageUrl
    try {
      imageUrl = new URL(String(message.url || ''))
      if (
        imageUrl.origin !== API_ORIGIN ||
        !(
          /^\/uploads\/[a-f0-9]{24}\.(?:jpg|jpeg|png|webp)$/.test(imageUrl.pathname) ||
          /^\/uploads\/variants\/[1-9]\d*\/[1-9]\d*\/[a-f0-9]{64}\.jpg$/.test(imageUrl.pathname)
        )
      )
        throw new Error('Endereço de imagem inválido.')
    } catch (error) {
      sendResponse({ ok: false, error: error.message || String(error) })
      return
    }
    fetchWithRetry(imageUrl.href, {}, { attempts: 3, timeoutMs: 15000 })
      .then(async (response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        const buffer = await new Promise((resolve, reject) => {
          const bodyTimer = setTimeout(
            () => reject(new Error('Tempo limite ao ler corpo da imagem.')),
            15_000,
          )
          response
            .arrayBuffer()
            .then((buf) => {
              clearTimeout(bodyTimer)
              resolve(buf)
            })
            .catch((err) => {
              clearTimeout(bodyTimer)
              reject(err)
            })
        })
        const bytes = new Uint8Array(buffer)
        const chunks = []
        for (let offset = 0; offset < bytes.length; offset += 32768)
          chunks.push(String.fromCharCode.apply(null, bytes.subarray(offset, offset + 32768)))
        const binary = chunks.join('')
        sendResponse({
          ok: true,
          dataBase64: btoa(binary),
          mimeType: response.headers.get('content-type') || 'image/jpeg',
        })
      })
      .catch((error) => sendResponse({ ok: false, error: error.message || String(error) }))
    return true
  }
  if (message.type !== 'AUTOFLOW_FILL_RESULT' && message.type !== 'AUTOFLOW_FILL_ERROR') return
  chrome.storage.local.get(
    ['token', 'refreshToken', 'pendingJob', 'pendingPublishes', 'pendingPublish', 'instanceId'],
    async ({
      token,
      refreshToken,
      pendingJob,
      pendingPublishes: storedPublishes,
      pendingPublish,
      instanceId,
    }) => {
      let executionContext =
        pendingJob && pendingJob.jobId === message.jobId && pendingJob.leaseToken
          ? pendingJob
          : null
      // Permite reconciliação tardia de confirmação definitiva mesmo após clearPendingExecution
      // (por exemplo, após resultado intermediário incerto ou reinicialização do Service Worker),
      // desde que exista pendingPublish durável com clique disparado na mesma aba e documento.
      if (
        !executionContext &&
        message.type === 'AUTOFLOW_FILL_RESULT' &&
        message.report?.published === true
      ) {
        const pendingPub = pendingPublishes({
          pendingPublishes: storedPublishes,
          pendingPublish,
        })[message.jobId]
        if (
          pendingPub &&
          pendingPub.leaseToken &&
          pendingPub.phase === 'click_dispatched' &&
          pendingPub.tabId === _sender.tab?.id &&
          pendingPub.document === message.document
        ) {
          executionContext = pendingPub
        }
      }
      if (
        !executionContext ||
        executionContext.jobId !== message.jobId ||
        !executionContext.leaseToken
      ) {
        sendResponse({
          ok: false,
          error: 'O bloqueio exclusivo deste trabalho não foi encontrado.',
        })
        return
      }
      const allowPostPublishPath =
        message.type === 'AUTOFLOW_FILL_RESULT' &&
        Boolean(
          message.report?.published ||
          message.report?.publishAttempted ||
          message.report?.unexpectedPublishSignal ||
          message.report?.resultUrl,
        )
      if (
        !senderMatchesExecution(_sender, executionContext, true, allowPostPublishPath) ||
        message.document !== executionContext.document
      ) {
        sendResponse({ ok: false, error: 'O resultado veio de outra aba ou documento.' })
        return
      }
      let activeToken = token
      if (!activeToken && refreshToken) {
        activeToken = await refreshSession()
      }
      const report =
        message.type === 'AUTOFLOW_FILL_ERROR'
          ? {
              error: String(message.error || 'Falha no preenchimento'),
              failureCode: String(message.failureCode || ''),
              diagnostics: message.diagnostics,
            }
          : message.report
      const commandUid =
        executionContext.commandUid || executionContext.centralReservation?.commandUid
      const resolvedInstanceId = commandUid ? executionContext.instanceId || instanceId : undefined
      const policyRevision = Number.isSafeInteger(executionContext.policyRevision)
        ? executionContext.policyRevision
        : executionContext.centralReservation?.revision
      const runtime = loadedRuntimeVersions()
      const resolvedExecutionStage = String(
        message.executionStage || report?.executionStage || executionContext.executionStage || '',
      ).slice(0, 40)
      const resolvedTerminalStage = String(
        message.terminalStage || report?.terminalStage || resolvedExecutionStage || '',
      ).slice(0, 40)
      const payload = {
        ...report,
        leaseToken: executionContext.leaseToken,
        tabId: executionContext.tabId,
        document: executionContext.document,
        documentId: executionContext.documentId,
        ...(message.type === 'AUTOFLOW_FILL_RESULT' &&
        report?.published === true &&
        !report?.externalConfirmationOrigin
          ? { externalConfirmationOrigin: 'content_dom_correlated' }
          : {}),
        ...(resolvedExecutionStage ? { executionStage: resolvedExecutionStage } : {}),
        ...(resolvedTerminalStage ? { terminalStage: resolvedTerminalStage } : {}),
        ...(commandUid ? { commandUid } : {}),
        ...(resolvedInstanceId ? { instanceId: resolvedInstanceId } : {}),
        ...(Number.isSafeInteger(policyRevision) ? { policyRevision } : {}),
        ...(message.type === 'AUTOFLOW_FILL_ERROR' &&
        !report?.selectorConfigVersion &&
        runtime.selectorConfigVersion
          ? { selectorConfigVersion: runtime.selectorConfigVersion }
          : {}),
        ...(runtime.selectorConfigVersion
          ? { workerSelectorConfigVersion: runtime.selectorConfigVersion }
          : {}),
        ...(runtime.executionEngineVersion && !report?.executionEngineVersion
          ? { executionEngineVersion: runtime.executionEngineVersion }
          : {}),
        ...(runtime.evidenceContractVersion && !report?.evidenceContractVersion
          ? { evidenceContractVersion: runtime.evidenceContractVersion }
          : {}),
        ...(runtime.buildFingerprint ? { workerBuildFingerprint: runtime.buildFingerprint } : {}),
        ...(runtime.buildFingerprint && !report?.buildFingerprint
          ? { buildFingerprint: runtime.buildFingerprint }
          : {}),
        ...(runtime.buildCommit && !report?.buildCommit
          ? { buildCommit: runtime.buildCommit }
          : {}),
        ...(runtime.componentHashes && !report?.componentHashes
          ? { componentHashes: runtime.componentHashes }
          : {}),
        extensionVersion: chrome.runtime.getManifest().version,
      }
      queueFillResult(message.jobId, activeToken, payload)
        .then((data) => {
          if (!activeToken && data?.queuedOffline) {
            sendResponse({
              ok: false,
              queuedOffline: true,
              error:
                'Sessão da extensão expirada; resultado preservado na fila local para reenvio.',
            })
            return
          }
          sendResponse({ ok: true, data })
        })
        .catch((error) => sendResponse({ ok: false, error: error.message }))
    },
  )
  return true
})
