const API_ORIGIN = 'http://127.0.0.1:3333'
const API = `${API_ORIGIN}/api`
const HEARTBEAT_ALARM = 'autoflow-heartbeat'
let queueConsumerRunning = false
let manualLaunchRunning = false
let refreshInFlight = null
let recoveryInFlight = null
let stagedPolicyReceipt = null
let managedApplication = null
let stagedPresenceSequence = 0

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

async function marketplaceReady(tabId, attempts = 50) {
  for (let i = 0; i < attempts; i++) {
    const tab = await new Promise((resolve) =>
      chrome.tabs.get(tabId, (item) => resolve(chrome.runtime.lastError ? null : item)),
    )
    if (!tab) return { ready: false, reason: 'A aba do Facebook foi fechada.' }
    if (tab.status === 'complete') {
      const state = await new Promise((resolve) =>
        chrome.tabs.sendMessage(tabId, { type: 'AUTOFLOW_MARKETPLACE_SESSION_STATUS' }, (value) =>
          resolve(chrome.runtime.lastError ? null : value),
        ),
      )
      if (state?.ready) return state
      if (state?.blocked) return state
    }
    await new Promise((resolve) => setTimeout(resolve, 300))
  }
  return { ready: false, reason: 'O formulário do Marketplace não ficou disponível.' }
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
    const { pendingJob, pendingResults } = await chrome.storage.local.get([
      'pendingJob',
      'pendingResults',
    ])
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
function senderMatchesExecution(sender, job, requireDocumentId = true) {
  if (sender.tab?.id !== job?.tabId || sender.frameId !== 0) return false
  try {
    const url = new URL(sender.url || '')
    const expectedPath = String(job.document || '').replace(/\/+$/, '')
    return (
      ['facebook.com', 'www.facebook.com'].includes(url.hostname) &&
      url.protocol === 'https:' &&
      url.pathname.replace(/\/+$/, '') === expectedPath &&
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
    for (const key of ['jobId', 'httpStatus', 'queueSize', 'retryAfterSeconds']) {
      if (Number.isSafeInteger(details[key]) && details[key] >= 0) data[key] = details[key]
    }
    if (
      last?.code === code &&
      last.jobId === data.jobId &&
      last.httpStatus === data.httpStatus &&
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
  const receipt =
    managedApplication?.accountId === state.activeAccountId &&
    managedApplication?.instanceId === state.instanceId
      ? managedApplication
      : stagedPolicyReceipt
  return {
    protocol: /^[a-zA-Z0-9_-]{12,100}$/.test(state.instanceId) ? 2 : 1,
    instanceId: state.instanceId,
    receivedRevision:
      receipt?.accountId === state.activeAccountId && receipt?.instanceId === state.instanceId
        ? receipt.revision
        : null,
    localPause: classifiedLocalPause(state),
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
    'autoRun',
    'instanceId',
    'autoRunManuallyPaused',
    'authNeeded',
    'localPauseReason',
    'centralManagedSeen',
    'releasedVoluntaryPause',
    'releasedEmergencyPause',
  ])
  if (!state.activeAccountId || (!state.token && !state.refreshToken)) return
  const diagnostic = Array.isArray(state.consumerDiagnostics)
    ? [...state.consumerDiagnostics]
        .reverse()
        .find((entry) => entry.accountId === state.activeAccountId)
    : undefined
  // Compare only operational metadata, never credentials.
  const autonomySync = stagedObservation(state)
  const application = managedApplication
  const autonomyApplication =
    application &&
    application.accountId === state.activeAccountId &&
    application.instanceId === state.instanceId &&
    application.revision === autonomySync?.receivedRevision &&
    application.running === Boolean(state.autoRun) &&
    (!application.running || classifiedLocalPause(state) === 'none') &&
    Date.now() >= application.checkedAt &&
    Date.now() - application.checkedAt <= 60000
      ? {
          instanceId: application.instanceId,
          revision: application.revision,
          running: application.running,
        }
      : undefined
  const autonomyPause =
    autonomySync?.protocol === 2 &&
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
  const reportKey = JSON.stringify([
    state.activeAccountId,
    Boolean(state.autoRun),
    diagnostic,
    autonomySync,
    autonomyApplication,
    autonomyPause,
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
        autonomySync,
        autonomyApplication,
        autonomyPause,
        diagnostic,
        // Re-send the bounded local buffer on heartbeat; the server deduplicates.
        diagnosticHistory: Array.isArray(state.consumerDiagnostics)
          ? state.consumerDiagnostics
              .filter((entry) => entry.accountId === state.activeAccountId)
              .slice(-200)
              .map((entry) => {
                const { code, at, jobId, httpStatus, queueSize, retryAfterSeconds } = entry
                return { code, at, jobId, httpStatus, queueSize, retryAfterSeconds }
              })
          : [],
      }),
    })
    if (response.ok) {
      const data = await response.json().catch(() => null)
      const current = await chrome.storage.local.get(['activeAccountId', 'instanceId'])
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
          await chrome.storage.local.set({ centralManagedSeen: true })
        }
        if (
          managedApplication &&
          (!isKnownPolicy(data?.autonomyPolicy, state.activeAccountId) ||
            data.autonomyPolicy.enforcement !== 'managed_guard' ||
            data.autonomyPolicy.revision !== managedApplication.revision)
        )
          managedApplication = null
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
  if (!original) return false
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
    )
      return false
    await chrome.storage.local.set({ autoRun: false, autoRunManaged: true })
    return true
  } catch {
    return Boolean(original.centralManagedSeen)
  }
}
// Central authorization is derived only from a fresh queue response, never a
// cached receipt or local autoRun flag. Only an exact voluntary release marker
// can change the effective local pause; all other pauses remain binding.
async function applyManagedQueue(queue, original) {
  const state = await chrome.storage.local.get([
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
    'pendingResults',
    'pendingPublishes',
    'pendingPublish',
  ])
  if (
    state.activeAccountId !== original.activeAccountId ||
    state.instanceId !== original.instanceId
  )
    return { managed: true, authorization: null }
  managedApplication = null
  const advertised = queue && Object.hasOwn(queue, 'centralPolicy')
  if (!advertised && !state.centralManagedSeen) return { managed: false }
  if (advertised && !state.centralManagedSeen)
    await chrome.storage.local.set({ centralManagedSeen: true })
  const policy = queue?.centralPolicy
  const unresolved =
    state.pendingJob ||
    state.pendingPublish ||
    Object.keys(state.pendingPublishes || {}).length > 0 ||
    Object.values(state.pendingResults || {}).some((entry) => !entry.resolvedAt) ||
    (Array.isArray(queue?.jobs) &&
      queue.jobs.some(
        (job) =>
          ['filling', 'awaiting_confirmation'].includes(job.jobStatus) || job.publishUncertain,
      ))
  const allowed =
    isKnownPolicy(policy, original.activeAccountId) &&
    policy.enforcement === 'managed_guard' &&
    policy.profile.desiredAutomaticConsumption === true &&
    queue.automation?.autoPublish === false &&
    queue.automation?.autonomousMode === false &&
    Array.isArray(queue.jobs) &&
    !localPaused(state) &&
    !state.authNeeded &&
    (state.token || state.refreshToken) &&
    !unresolved &&
    typeof state.instanceId === 'string' &&
    /^[a-zA-Z0-9_-]{12,100}$/.test(state.instanceId)
  // autoRun is an observed consumer setting, not a source of authorization.
  await chrome.storage.local.set({ autoRun: Boolean(allowed), autoRunManaged: true })
  if (
    isKnownPolicy(policy, original.activeAccountId) &&
    policy.enforcement === 'managed_guard' &&
    queue.automation?.autoPublish === false &&
    queue.automation?.autonomousMode === false &&
    Array.isArray(queue.jobs) &&
    typeof state.instanceId === 'string' &&
    /^[a-zA-Z0-9_-]{12,100}$/.test(state.instanceId)
  )
    managedApplication = {
      accountId: state.activeAccountId,
      instanceId: state.instanceId,
      revision: policy.revision,
      running: Boolean(allowed),
      checkedAt: Date.now(),
    }
  return {
    managed: true,
    authorization: allowed ? { protocol: 2, revision: policy.revision } : null,
  }
}
// After a one-time administrator opt-in (autopilot + auto-advance +
// auto-publish), the extension starts consuming its own queue again after
// a Brave restart. A user-initiated pause always takes precedence.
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
  let response
  try {
    response = await authorizedFetch(
      `${API}/extension/queue?accountId=${encodeURIComponent(state.activeAccountId)}`,
    )
  } catch {
    // Preserve the legacy choice, but stop a managed consumer until fresh policy.
    if (await markManagedUnavailable(state)) return false
    return Boolean(state.autoRun)
  }
  if (!response.ok) {
    if (await markManagedUnavailable(state)) return false
    return Boolean(state.autoRun)
  }
  const queue = await response.json().catch(() => null)
  const central = await applyManagedQueue(queue, state)
  if (central.managed) return Boolean(central.authorization)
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
      'pendingJob',
      'pendingPublishes',
      'pendingPublish',
      'pendingResults',
    ])
    consumerScope = state
    accountId = Number(state.activeAccountId) || 0
    if (!accountId) return
    if ((!state.autoRun && !state.centralManagedSeen) || localPaused(state) || state.authNeeded) {
      await recordConsumerDecision(accountId, 'consumer_paused')
      return
    }
    if (state.pendingJob) {
      await recordConsumerDecision(accountId, 'execution_pending', {
        jobId: state.pendingJob.jobId,
      })
      return
    }
    if (!state.token && !state.refreshToken) {
      await recordConsumerDecision(accountId, 'session_missing')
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
    const central = await applyManagedQueue(queue, state)
    if (central.managed && !central.authorization) {
      await recordConsumerDecision(accountId, 'consumer_paused')
      return
    }
    // The network request may have overlapped a profile change, manual pause,
    // or an administrator disabling full-cycle automation. Recheck before
    // opening a tab or reserving a job. Never treat missing mode as consent.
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
      (refreshed.centralManagedSeen && !central.managed) ||
      localPaused(refreshed) ||
      refreshed.authNeeded ||
      refreshed.pendingJob
    )
      return
    if (
      !central.managed &&
      refreshed.autoRunManaged &&
      queue?.automation?.autonomousMode !== true
    ) {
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
        (current.centralManagedSeen && !central.managed) ||
        hasQuarantinedResult(current.pendingResults, job.jobId)
      ) {
        await chrome.tabs.remove(tab.id).catch(() => {})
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
          ...(central.managed ? { centralAuthorization: central.authorization } : {}),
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
      if (central.managed) {
        if (
          prepared.automation?.autoPublish !== false ||
          prepared.centralReservation?.protocol !== 2 ||
          prepared.centralReservation.revision !== central.authorization.revision ||
          prepared.centralReservation.mode !== 'supervised'
        )
          throw new Error(
            'Resposta de reserva central sem garantia de preenchimento supervisionado.',
          )
        const after = await chrome.storage.local.get([
          'activeAccountId',
          'instanceId',
          'centralManagedSeen',
          'autoRun',
          'autoRunManuallyPaused',
          'localPauseReason',
          'releasedVoluntaryPause',
          'releasedEmergencyPause',
          'authNeeded',
          'token',
          'refreshToken',
        ])
        if (
          after.activeAccountId !== state.activeAccountId ||
          after.instanceId !== state.instanceId ||
          !after.autoRun ||
          localPaused(after) ||
          after.authNeeded ||
          (!after.token && !after.refreshToken)
        )
          throw new Error(
            'Autorização local mudou após a reserva; preserve o trabalho para revisão.',
          )
      }
      // The automatic consumer must also wait for an acknowledged dispatch.
      await sendManualFill(tab.id, prepared)
      await recordConsumerDecision(accountId, 'dispatch_confirmed', { jobId: currentJobId })
    } catch (error) {
      if (reserved)
        await recordConsumerDecision(accountId, 'dispatch_failed', { jobId: currentJobId })
      if (!reserved) await chrome.tabs.remove(tab.id).catch(() => {})
      else
        await chrome.storage.local.set({
          autoRun: false,
          autoRunManuallyPaused: true,
          localPauseReason: { accountId, code: 'dispatch_failed' },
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
  const tab = await new Promise((resolve) =>
    chrome.tabs.get(job.tabId, (tab) => resolve(chrome.runtime.lastError ? null : tab)),
  )
  if (
    !tab ||
    tab.discarded ||
    !/^https:\/\/(?:www\.)?facebook\.com\/marketplace\/(?:create\/vehicle|item\/)/.test(
      String(tab.url || ''),
    )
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
  void chrome.storage.local
    .get('pendingJob')
    .then(async ({ pendingJob }) => {
      if (pendingJob?.tabId === tabId) await clearPendingExecution(pendingJob)
      // Publication evidence and the result outbox survive tab closure.
      await consumeQueue()
    })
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
      managedApplication = null
      await validatePendingTab()
      await flushPendingResults()
      await synchronizeConflictResolutions()
      await synchronizeAutonomousConsumption()
      const previousReport = await reportExtensionPresence()
      await consumeQueue()
      // Keep the pre-check heartbeat for routing, then publish a changed decision
      // in the same recovery pass instead of waiting for the next alarm.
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

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (
    !changeInfo.url ||
    !/^https:\/\/(?:www\.)?facebook\.com\/marketplace\/item\//.test(changeInfo.url)
  )
    return
  chrome.storage.local.get(['pendingPublishes', 'pendingPublish', 'token'], (data) => {
    const matches = Object.values(pendingPublishes(data)).filter(
      (pending) => pending.tabId === tabId,
    )
    for (const pending of matches) reconcilePublishedTab(changeInfo.url, pending, data.token)
  })
})
function reconcilePublishedTab(resultUrl, pending, token) {
  if (!pending) return
  const payload = {
    ...pending.report,
    leaseToken: pending.leaseToken,
    tabId: pending.tabId,
    document: pending.document,
    documentId: pending.documentId,
    published: true,
    publishAttempted: true,
    resultUrl,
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
async function acknowledgeResult(entry) {
  const key = `${entry.jobId}:${entry.leaseToken}`
  const acknowledged = await changePendingResults((entries) => {
    if (entries[key]?.version !== entry.version || entries[key]?.rejectedAt) return false
    delete entries[key]
    return true
  })
  if (!acknowledged) return
  const { pendingJob } = await chrome.storage.local.get('pendingJob')
  if (pendingJob?.jobId === entry.jobId && pendingJob.leaseToken === entry.leaseToken)
    await clearPendingExecution(pendingJob)
  if (entry.payload.published) removePendingPublish(entry.jobId, undefined, entry.leaseToken)
  if (!recoveryInFlight) void consumeQueue()
}
async function deliverResult(entry, token) {
  const key = `${entry.jobId}:${entry.leaseToken}`
  const { pendingResults } = await chrome.storage.local.get('pendingResults')
  if (pendingResults?.[key]?.rejectedAt)
    throw new Error('Resultado em conflito, preservado para revisão.')
  try {
    const data = await sendFillResult(entry.jobId, token, entry.payload)
    await acknowledgeResult(entry)
    return data
  } catch (error) {
    if (error.status === 409) await quarantineResult(entry, error)
    throw error
  }
}
async function queueFillResult(jobId, token, payload) {
  const { pendingJob, activeAccountId } = await chrome.storage.local.get([
    'pendingJob',
    'activeAccountId',
  ])
  const accountId =
    pendingJob?.jobId === jobId && pendingJob.leaseToken === payload.leaseToken
      ? Number(pendingJob.accountId || activeAccountId) || null
      : null
  const entry = await changePendingResults((entries) => {
    const key = `${jobId}:${payload.leaseToken}`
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
    if (previous?.payload.published && !payload.published) return previous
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
        sendResponse({ ok: true, autoRun: enabled })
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
    chrome.storage.local.get(['pendingJob', 'token'], (data) => {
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
      authorizedFetch(`${API}/extension/jobs/${job.jobId}/bind-document`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + data.token },
        body: JSON.stringify({
          leaseToken: job.leaseToken,
          tabId: job.tabId,
          document: job.document,
          documentId,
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
    chrome.storage.local.get(['pendingJob', 'token'], ({ pendingJob, token }) => {
      if (
        !token ||
        !pendingJob?.leaseToken ||
        pendingJob.jobId !== message.jobId ||
        message.document !== pendingJob.document ||
        message.documentId !== pendingJob.documentId ||
        !senderMatchesExecution(_sender, pendingJob)
      ) {
        sendResponse({ ok: false, error: 'A atividade não corresponde ao documento em execução.' })
        return
      }
      authorizedFetch(`${API}/extension/jobs/${pendingJob.jobId}/heartbeat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
        body: JSON.stringify({
          leaseToken: pendingJob.leaseToken,
          tabId: pendingJob.tabId,
          document: pendingJob.document,
          documentId: pendingJob.documentId,
        }),
      })
        .then(async (response) => {
          const result = await response.json()
          if (!response.ok) {
            if (response.status === 409) chrome.storage.local.remove('pendingJob')
            sendResponse({ ok: false, error: result.error || 'O bloqueio desta execução expirou.' })
            return
          }
          sendResponse({ ok: true })
        })
        .catch((error) => sendResponse({ ok: false, error: error.message || String(error) }))
    })
    return true
  }
  if (message.type === 'AUTOFLOW_PUBLISH_ABORTED') {
    chrome.storage.local.get(
      ['pendingJob', 'pendingPublishes', 'pendingPublish', 'token'],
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
        authorizedFetch(`${API}/extension/jobs/${job.jobId}/publish-not-clicked`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + data.token },
          body: JSON.stringify({
            leaseToken: job.leaseToken,
            tabId: job.tabId,
            document: job.document,
            documentId: job.documentId,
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
    chrome.storage.local.get(['pendingJob', 'token'], ({ pendingJob, token }) => {
      if (!senderMatchesExecution(_sender, pendingJob)) {
        sendResponse({ ok: false, error: 'A mensagem veio de outra aba ou documento.' })
        return
      }
      if (!token || pendingJob?.jobId !== message.jobId || !pendingJob?.leaseToken) {
        sendResponse({ ok: false, error: 'A execução não está mais ativa.' })
        return
      }
      authorizedFetch(`${API}/extension/jobs/${pendingJob.jobId}/publish-check`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
        body: JSON.stringify({
          leaseToken: pendingJob.leaseToken,
          tabId: pendingJob.tabId,
          document: pendingJob.document,
          documentId: pendingJob.documentId,
        }),
      })
        .then(async (response) => {
          const data = await response.json()
          if (!response.ok) throw new Error(data.error || 'A publicação não foi autorizada.')
          sendResponse({ ok: true })
        })
        .catch((error) => sendResponse({ ok: false, error: error.message }))
    })
    return true
  }
  if (message.type === 'AUTOFLOW_PUBLISH_STARTED') {
    const tabId = _sender.tab?.id
    if (!tabId) {
      sendResponse({ ok: false, error: 'A guia do Facebook não foi identificada.' })
      return
    }
    chrome.storage.local.get(['pendingJob', 'token'], ({ pendingJob, token }) => {
      if (
        !senderMatchesExecution(_sender, pendingJob) ||
        message.document !== pendingJob?.document ||
        message.documentId !== pendingJob?.documentId
      ) {
        sendResponse({ ok: false, error: 'A publicação foi iniciada em outra aba ou documento.' })
        return
      }
      const leaseToken = pendingJob?.jobId === message.jobId ? pendingJob.leaseToken : ''
      chrome.storage.local.get(['pendingPublishes', 'pendingPublish'], (stored) => {
        const entries = pendingPublishes(stored)
        entries[message.jobId] = {
          tabId,
          jobId: message.jobId,
          leaseToken,
          document: pendingJob.document,
          documentId: pendingJob.documentId,
          report: message.report,
        }
        chrome.storage.local.set({ pendingPublishes: entries }, () =>
          chrome.storage.local.remove('pendingPublish', () => {
            if (!token || !leaseToken) {
              sendResponse({ ok: false, error: 'A execução não está mais ativa.' })
              return
            }
            authorizedFetch(`${API}/extension/jobs/${message.jobId}/publish-started`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
              body: JSON.stringify({
                leaseToken,
                tabId,
                document: pendingJob.document,
                documentId: pendingJob.documentId,
                report: message.report,
              }),
            })
              .then(async (response) => {
                const result = await response.json()
                if (!response.ok) {
                  removePendingPublish(message.jobId)
                  sendResponse({
                    ok: false,
                    error: result.error || 'A publicação não foi autorizada.',
                  })
                  return
                }
                sendResponse({ ok: true })
              })
              .catch(() => sendResponse({ ok: false }))
          }),
        )
      })
    })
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
        const bytes = new Uint8Array(await response.arrayBuffer())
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
  chrome.storage.local.get(['token', 'pendingJob'], ({ token, pendingJob }) => {
    if (!token) {
      sendResponse({ ok: false, error: 'Sessão da extensão expirada.' })
      return
    }
    if (!pendingJob || pendingJob.jobId !== message.jobId || !pendingJob.leaseToken) {
      sendResponse({ ok: false, error: 'O bloqueio exclusivo deste trabalho não foi encontrado.' })
      return
    }
    if (!senderMatchesExecution(_sender, pendingJob) || message.document !== pendingJob.document) {
      sendResponse({ ok: false, error: 'O resultado veio de outra aba ou documento.' })
      return
    }
    const report =
      message.type === 'AUTOFLOW_FILL_ERROR'
        ? {
            error: String(message.error || 'Falha no preenchimento'),
            failureCode: String(message.failureCode || ''),
            diagnostics: message.diagnostics,
          }
        : message.report
    const payload = {
      ...report,
      leaseToken: pendingJob.leaseToken,
      tabId: pendingJob.tabId,
      document: pendingJob.document,
      documentId: pendingJob.documentId,
      extensionVersion: chrome.runtime.getManifest().version,
    }
    queueFillResult(message.jobId, token, payload)
      .then((data) => sendResponse({ ok: true, data }))
      .catch((error) => sendResponse({ ok: false, error: error.message }))
  })
  return true
})
