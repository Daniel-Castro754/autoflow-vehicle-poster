import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'

const source = await readFile(new URL('../extension/background.js', import.meta.url), 'utf8')

async function runConsumer(queue, network = {}, settings = {}) {
  const listeners = { alarms: [] }
  const stored = {
    autoRun: settings.autoRun ?? true,
    autoRunManuallyPaused: settings.autoRunManuallyPaused ?? false,
    autoRunManaged: settings.autoRunManaged ?? false,
    activeAccountId: 4,
    token: 'extension-token',
    instanceId: settings.instanceId ?? 'worker-1',
    ...(settings.centralManagedSeen ? { centralManagedSeen: true } : {}),
    ...(settings.pendingJob ? { pendingJob: settings.pendingJob } : {}),
    ...(settings.pendingCommandStart ? { pendingCommandStart: settings.pendingCommandStart } : {}),
    ...(settings.pendingResults ? { pendingResults: settings.pendingResults } : {}),
    ...(settings.localPauseReason ? { localPauseReason: settings.localPauseReason } : {}),
    ...(settings.releasedVoluntaryPause
      ? { releasedVoluntaryPause: settings.releasedVoluntaryPause }
      : {}),
    ...(settings.releasedEmergencyPause
      ? { releasedEmergencyPause: settings.releasedEmergencyPause }
      : {}),
  }
  const requests = []
  const createdTabs = []
  const removedTabs = []
  const chrome = {
    runtime: {
      lastError: undefined,
      onInstalled: {
        addListener: (fn) => {
          listeners.installed = fn
        },
      },
      onStartup: {
        addListener: (fn) => {
          listeners.startup = fn
        },
      },
      onMessage: {
        addListener: (fn) => {
          listeners.message = fn
        },
      },
      getManifest: () => ({ version: 'test' }),
    },
    alarms: {
      get: (_name, callback) => callback(undefined),
      create: () => {},
      onAlarm: {
        addListener: (fn) => {
          listeners.alarms.push(fn)
          listeners.alarm = (alarm) => listeners.alarms.forEach((listener) => listener(alarm))
        },
      },
    },
    tabs: {
      onRemoved: {
        addListener: (fn) => {
          listeners.removed = fn
        },
      },
      create: async (options) => {
        const tab = { id: createdTabs.length + 1, ...options }
        createdTabs.push(tab)
        return tab
      },
      get: (id, callback) => {
        const listed = Array.isArray(network.openTabs)
          ? network.openTabs.find((t) => t.id === id) || null
          : {
              id,
              status: 'complete',
              url: `https://www.facebook.com${stored.pendingJob?.document || stored.pendingCommandStart?.document || '/marketplace/create/vehicle'}`,
            }
        callback?.(listed)
        return Promise.resolve(listed)
      },
      query: (_queryInfo, callback) => {
        const list = Array.isArray(network.openTabs)
          ? network.openTabs
          : createdTabs.map((t) => ({
              id: t.id,
              status: 'complete',
              url: t.url || 'https://www.facebook.com/marketplace/create/vehicle',
            }))
        callback?.(list)
        return Promise.resolve(list)
      },
      sendMessage: (_id, message, options, callback) => {
        const reply = typeof options === 'function' ? options : callback
        reply?.(
          message.type === 'AUTOFLOW_MARKETPLACE_SESSION_STATUS'
            ? {
                ready: network.marketplaceReady !== false,
                blocked: network.marketplaceBlocked === true,
              }
            : message.type === 'FILL_VEHICLE'
              ? network.fillAccepted === false
                ? { ok: false, error: 'Content script unavailable' }
                : { ok: true, accepted: true }
              : { active: network.contentActive !== false },
        )
      },
      onUpdated: { addListener: () => {}, removeListener: () => {} },
      remove: async (id) => {
        removedTabs.push(id)
      },
    },
    storage: {
      local: {
        get: (_keys, callback) => {
          if (_keys === 'pendingJob' && network.failRecoveryProbe) {
            network.failRecoveryProbe = false
            return Promise.reject(new Error('simulated recovery precheck failure'))
          }
          const result = { ...stored }
          callback?.(result)
          return Promise.resolve(result)
        },
        set: (value, callback) => {
          Object.assign(stored, value)
          callback?.()
          return Promise.resolve()
        },
        remove: (key, callback) => {
          for (const item of Array.isArray(key) ? key : [key]) delete stored[item]
          callback?.()
          return Promise.resolve()
        },
      },
    },
  }
  const fetch = async (url, options = {}) => {
    requests.push({ url: String(url), options })
    if (String(url).includes('/extension/queue')) {
      const outcome = network.queueOutcomes?.shift()
      if (outcome instanceof Error) throw outcome
      if (outcome) return { ok: true, status: 200, json: async () => outcome }
      network.onQueue?.(stored)
      if (network.queueOffline) throw new Error('offline')
      if (network.queueStatus && network.queueStatus !== 200) {
        return {
          ok: false,
          status: network.queueStatus,
          json: async () => ({ error: 'unavailable' }),
        }
      }
      return { ok: true, status: 200, json: async () => queue }
    }
    if (String(url).includes('/extension/presence')) {
      const body = JSON.parse(options.body)
      network.onPresence?.(stored, body)
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          autonomyPolicy: network.stagedPolicy,
          ...(body.autonomyPause && network.autonomyRelease
            ? { autonomyRelease: network.autonomyRelease }
            : {}),
        }),
      }
    }
    if (String(url).includes('/prepare')) {
      const body = JSON.parse(options.body)
      network.onPrepare?.(stored)
      if (network.prepareStatus === 409)
        return {
          ok: false,
          status: 409,
          json: async () => ({ error: 'Política alterada', centralBlock: 'revision_required' }),
        }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          jobId: 22,
          leaseToken: 'lease-22',
          tabId: 1,
          document: '/marketplace/create/vehicle',
          documentId: 'document-22',
          ...(body.centralAuthorization
            ? {
                automation: { autoPublish: network.unsafeManagedResponse === true },
                ...(network.missingManagedReservation
                  ? {}
                  : {
                      centralReservation: {
                        protocol: 2,
                        revision: body.centralAuthorization.revision,
                        mode: 'supervised',
                      },
                    }),
              }
            : {}),
        }),
      }
    }
    if (String(url).includes('/bind-document')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, documentId: JSON.parse(options.body).documentId }),
      }
    }
    if (String(url).includes('/publish-not-clicked')) {
      return { ok: true, status: 200, json: async () => ({ ok: true }) }
    }
    if (String(url).includes('/heartbeat')) {
      return { ok: true, status: 200, json: async () => ({ ok: true }) }
    }
    if (String(url).includes('/fill-result')) {
      const outcome = network.fillResults?.shift()
      if (outcome instanceof Error) throw outcome
      if (outcome === 409)
        return {
          ok: false,
          status: 409,
          json: async () => ({ error: 'Conflito', conflictCode: 'lease_expired', conflictId: 71 }),
        }
      if (outcome && typeof outcome === 'object')
        return { ok: true, status: 200, json: async () => outcome }
      return { ok: true, status: 200, json: async () => ({ ok: true, status: 'completed' }) }
    }
    if (String(url).includes('/extension/conflicts/status')) {
      const body = JSON.parse(options.body)
      return {
        ok: true,
        status: 200,
        json: async () => ({
          conflictId: body.conflictId,
          jobId: body.jobId,
          resolved: network.conflictResolved === true,
          outcome: network.conflictResolved ? 'published' : null,
        }),
      }
    }
    if (String(url).includes('/extension/commands/poll')) {
      const body = JSON.parse(options.body)
      network.onPoll?.(stored, body)
      if (network.pollOffline || network.queueOffline) throw new Error('offline')
      if (network.pollStatus && network.pollStatus !== 200) {
        return {
          ok: false,
          status: network.pollStatus,
          json: async () => ({ error: 'unavailable' }),
        }
      }
      const payload =
        typeof network.pollResponse === 'function'
          ? network.pollResponse(body)
          : network.pollResponse || queue
      return { ok: true, status: 200, json: async () => payload }
    }
    if (String(url).match(/\/extension\/commands\/[^/]+\/ack$/)) {
      const body = JSON.parse(options.body)
      network.onAck?.(stored, body)
      if (network.ackStatus && network.ackStatus !== 200) {
        return {
          ok: false,
          status: network.ackStatus,
          json: async () => ({ error: 'ack rejected' }),
        }
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          deliveryState: body.status === 'accepted' ? 'acknowledged' : 'rejected',
        }),
      }
    }
    if (String(url).match(/\/extension\/commands\/[^/]+\/start$/)) {
      const body = JSON.parse(options.body)
      network.onStart?.(stored, body)
      const outcome = network.startOutcomes?.shift()
      if (outcome instanceof Error) throw outcome
      if (network.startStatus === 409) {
        return {
          ok: false,
          status: 409,
          json: async () => ({ error: 'Política alterada', centralBlock: 'revision_required' }),
        }
      }
      const mode = network.startMode || 'supervised'
      const expectedAutoPublish = mode === 'full'
      return {
        ok: true,
        status: 200,
        json: async () => ({
          jobId: network.startJobId || 22,
          accountId: body.accountId,
          commandUid: url.split('/commands/')[1].split('/start')[0],
          leaseToken: body.reservationToken,
          tabId: body.tabId,
          document: body.document,
          documentId: 'document-22',
          automation: {
            autoPublish:
              network.unsafeManagedResponse === true ? !expectedAutoPublish : expectedAutoPublish,
          },
          ...(network.missingManagedReservation
            ? {}
            : {
                centralReservation: {
                  protocol: 3,
                  commandUid: url.split('/commands/')[1].split('/start')[0],
                  revision: body.policyRevision,
                  mode,
                  autoPublish:
                    network.unsafeManagedResponse === true
                      ? !expectedAutoPublish
                      : expectedAutoPublish,
                  triggerSource: mode === 'manual' ? 'manual_operator' : 'orchestrator',
                },
              }),
        }),
      }
    }
    if (String(url).includes('/publish-check') || String(url).includes('/publish-started')) {
      const status = network.publishStatus || 200
      return {
        ok: status === 200,
        status,
        json: async () => (status === 200 ? { ok: true } : { error: 'Publicação não autorizada' }),
      }
    }
    throw new Error(`Unexpected request ${url}`)
  }
  vm.runInNewContext(source, {
    chrome,
    fetch,
    console,
    URL,
    AbortController,
    setTimeout,
    clearTimeout,
  })
  await new Promise((resolve) =>
    listeners.message(
      { type: settings.sync ? 'AUTOFLOW_SYNC_AUTONOMY' : 'AUTOFLOW_RUN_QUEUE' },
      {},
      resolve,
    ),
  )
  return { requests, createdTabs, removedTabs, listeners, stored }
}

{
  const ready = await runConsumer(
    {
      automation: { autonomousMode: true },
      jobs: [{ jobId: 22, jobStatus: 'pending', locked: false, publishUncertain: false }],
    },
    {},
    { autoRun: false, sync: true },
  )
  assert.equal(ready.stored.autoRun, true, 'Full-cycle opt-in should start without popup clicks')
  assert.equal(ready.stored.autoRunManaged, true)
  assert.equal(ready.createdTabs.length, 1)
}
{
  const paused = await runConsumer(
    {
      automation: { autonomousMode: true },
      jobs: [{ jobId: 22, jobStatus: 'pending', locked: false, publishUncertain: false }],
    },
    {},
    { autoRun: false, autoRunManuallyPaused: true, sync: true },
  )
  assert.equal(paused.stored.autoRun, false, 'Manual pause must prevent autonomous reactivation')
  assert.equal(paused.createdTabs.length, 0)
}
{
  const inactive = await runConsumer(
    {
      automation: { autonomousMode: false },
      jobs: [{ jobId: 22, jobStatus: 'pending', locked: false, publishUncertain: false }],
    },
    {},
    { autoRun: false, sync: true },
  )
  assert.equal(inactive.stored.autoRun, false, 'No opt-in means no auto-consumption')
  assert.equal(inactive.createdTabs.length, 0)
}
{
  const stopped = await runConsumer(
    {
      automation: { autonomousMode: false },
      jobs: [{ jobId: 22, jobStatus: 'pending', locked: false, publishUncertain: false }],
    },
    {},
    { autoRun: true, autoRunManaged: true, sync: true },
  )
  assert.equal(stopped.stored.autoRun, false, 'Disabling the opt-in must stop managed consumption')
  assert.equal(stopped.createdTabs.length, 0)
}

{
  const failed = await runConsumer(
    { jobs: [{ jobId: 22, jobStatus: 'pending', locked: false, publishUncertain: false }] },
    { fillAccepted: false },
  )
  assert.equal(failed.stored.autoRun, false, 'The consumer must pause after a rejected dispatch')
  assert.equal(failed.stored.pendingJob?.jobId, 22, 'A reserved job must not be discarded')
  assert.equal(
    failed.stored.autoRunManuallyPaused,
    true,
    'Dispatch failure requires explicit resume',
  )
  assert.match(failed.stored.lastManualLaunchError?.message || '', /Content script unavailable/)
}

{
  const result = await runConsumer({
    jobs: [
      { jobId: 11, jobStatus: 'error', locked: false, publishUncertain: false },
      { jobId: 22, jobStatus: 'pending', locked: false, publishUncertain: false },
    ],
  })
  assert.equal(result.createdTabs.length, 1)
  const prepare = result.requests.find((request) => request.url.includes('/prepare'))
  assert(prepare)
  assert.equal(result.requests.at(-1).url.endsWith('/22/prepare'), true)
  const sender = {
    tab: { id: 1 },
    frameId: 0,
    url: 'https://www.facebook.com/marketplace/create/vehicle',
    documentId: 'document-22',
  }
  const activity = {
    type: 'AUTOFLOW_EXECUTION_ACTIVITY',
    jobId: 22,
    document: '/marketplace/create/vehicle',
    documentId: 'document-22',
  }
  await new Promise((resolve) =>
    result.listeners.message(activity, { ...sender, documentId: 'other-document' }, resolve),
  )
  assert.equal(
    result.requests.some((request) => request.url.includes('/heartbeat')),
    false,
    'A different document must not renew the lease',
  )
  await new Promise((resolve) => result.listeners.message(activity, sender, resolve))
  const heartbeat = result.requests.find((request) => request.url.includes('/heartbeat'))
  assert(heartbeat, 'An active content-script document should renew its lease')
  assert.deepEqual(JSON.parse(heartbeat.options.body), {
    leaseToken: 'lease-22',
    tabId: 1,
    document: '/marketplace/create/vehicle',
    documentId: 'document-22',
  })
  result.listeners.alarm({ name: 'autoflow-heartbeat' })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(
    result.requests.filter((request) => request.url.includes('/heartbeat')).length,
    1,
    'The periodic worker alarm must not renew a lease without content-script activity',
  )
}

{
  const result = await runConsumer({
    jobs: [{ jobId: 22, jobStatus: 'pending', locked: false, publishUncertain: true }],
  })
  assert.equal(
    result.createdTabs.length,
    0,
    'A publication with unknown outcome must not be retried automatically',
  )
  assert.equal(
    result.requests.some((request) => request.url.includes('/prepare')),
    false,
  )
}

{
  const blocked = await runConsumer(
    { jobs: [{ jobId: 22, jobStatus: 'pending', locked: false }] },
    { marketplaceReady: false, marketplaceBlocked: true },
  )
  assert.equal(
    blocked.requests.some((request) => request.url.includes('/prepare')),
    false,
    'A login challenge must not reserve a job',
  )
  assert.equal(blocked.stored.autoRun, false)
  assert.equal(blocked.stored.facebookSession.ready, false)
  assert.equal(blocked.stored.autoRunManuallyPaused, true)
}
{
  const queue = {
    automation: { autonomousMode: true },
    jobs: [{ jobId: 22, jobStatus: 'pending' }],
  }
  const blocked = await runConsumer(queue, { marketplaceReady: false, marketplaceBlocked: true })
  blocked.listeners.startup()
  blocked.listeners.alarm({ name: 'autoflow-heartbeat' })
  for (let i = 0; i < 30; i++) await new Promise((resolve) => setImmediate(resolve))
  assert.equal(
    blocked.stored.autoRun,
    false,
    'Startup and alarm cannot override login/challenge pause',
  )
  assert.equal(blocked.createdTabs.length, 1)
  assert.equal(blocked.requests.filter((r) => r.url.includes('/prepare')).length, 0)
}
{
  const network = { queueOffline: true }
  const result = await runConsumer({ jobs: [{ jobId: 22, jobStatus: 'pending' }] }, network)
  assert.equal(result.stored.autoRun, true, 'Network outage must not set a permanent pause')
  assert.equal(result.createdTabs.length, 0)
  network.queueOffline = false
  result.listeners.startup()
  result.listeners.alarm({ name: 'autoflow-heartbeat' })
  for (let i = 0; i < 40; i++) await new Promise((resolve) => setImmediate(resolve))
  assert.equal(result.createdTabs.length, 1, 'Overlapping startup/alarm recover only once')
  assert.equal(result.requests.filter((r) => r.url.includes('/prepare')).length, 1)
  assert.equal(result.requests.filter((r) => r.url.includes('/heartbeat')).length, 0)
}

{
  const waiting = await runConsumer({ jobs: [], capacity: { retryAfterSeconds: 60 } })
  assert.equal(waiting.stored.consumerDiagnostics.at(-1).code, 'operational_interval')
  assert.equal(waiting.createdTabs.length, 0)
  const empty = await runConsumer({ jobs: [] })
  assert.equal(empty.stored.consumerDiagnostics.at(-1).code, 'queue_empty')
  assert.equal(JSON.stringify(empty.stored.consumerDiagnostics).includes('extension-token'), false)
}
{
  const network = { queueOffline: true }
  const recovered = await runConsumer({ jobs: [] }, network)
  assert.equal(recovered.stored.consumerDiagnostics.at(-1).code, 'consumer_check_failed')
  network.queueOffline = false
  recovered.listeners.alarm({ name: 'autoflow-heartbeat' })
  for (let i = 0; i < 40; i++) await new Promise((resolve) => setImmediate(resolve))
  const reports = () =>
    recovered.requests
      .filter((request) => request.url.includes('/extension/presence'))
      .map((request) => JSON.parse(request.options.body))
  assert.equal(
    reports().at(-1).diagnostic.code,
    'queue_empty',
    'Recovery reports its current decision in the same alarm',
  )
  assert.equal(recovered.stored.autoRun, true)
  assert.equal(recovered.createdTabs.length, 0)
  const before = reports().length
  recovered.listeners.alarm({ name: 'autoflow-heartbeat' })
  for (let i = 0; i < 40; i++) await new Promise((resolve) => setImmediate(resolve))
  assert.equal(reports().length, before + 1, 'Unchanged decisions need only the regular heartbeat')
}
{
  const network = { queueStatus: 503 }
  const unavailable = await runConsumer({ jobs: [] }, network)
  const diagnostic = unavailable.stored.consumerDiagnostics.at(-1)
  assert.equal(diagnostic.code, 'queue_http_error')
  assert.equal(
    diagnostic.httpStatus,
    503,
    'Specific HTTP errors are not overwritten by a generic error',
  )
  assert.equal(unavailable.stored.autoRun, true)
  assert.equal(unavailable.createdTabs.length, 0)
}
{
  const queue = {
    automation: { autonomousMode: false },
    jobs: [{ jobId: 22, jobStatus: 'pending' }],
  }
  const network = { queueOffline: true }
  const recovered = await runConsumer(queue, network, { autoRunManaged: true })
  assert.equal(recovered.stored.autoRun, true)
  assert.equal(recovered.stored.autoRunManaged, true)
  network.queueOffline = false
  // The synchronization GET fails but the consumer GET succeeds in the same pass.
  network.queueOutcomes = [new Error('temporary outage'), queue]
  recovered.listeners.alarm({ name: 'autoflow-heartbeat' })
  for (let i = 0; i < 40; i++) await new Promise((resolve) => setImmediate(resolve))
  assert.equal(recovered.stored.autoRun, false)
  assert.equal(recovered.stored.autoRunManaged, false)
  assert.equal(recovered.createdTabs.length, 0)
  assert.equal(recovered.requests.filter((r) => r.url.includes('/prepare')).length, 0)
}
{
  const queue = { jobs: [{ jobId: 22, jobStatus: 'pending' }] }
  const incomplete = await runConsumer(queue, {}, { autoRunManaged: true })
  assert.equal(
    incomplete.stored.autoRun,
    true,
    'Incomplete data cannot permanently pause the consumer',
  )
  assert.equal(incomplete.stored.autoRunManaged, true)
  assert.equal(incomplete.createdTabs.length, 0, 'Missing authorization cannot dispatch')
  queue.automation = { autonomousMode: true }
  incomplete.listeners.alarm({ name: 'autoflow-heartbeat' })
  for (let i = 0; i < 40; i++) await new Promise((resolve) => setImmediate(resolve))
  assert.equal(incomplete.createdTabs.length, 1, 'Explicit authorization permits normal recovery')
  assert.equal(incomplete.requests.filter((r) => r.url.includes('/prepare')).length, 1)
}
{
  const changed = await runConsumer(
    { jobs: [{ jobId: 22, jobStatus: 'pending' }] },
    {
      onQueue: (stored) => {
        stored.activeAccountId = 9
      },
    },
  )
  assert.equal(changed.createdTabs.length, 0, 'Profile changed during queue read')
  assert.equal(changed.requests.filter((r) => r.url.includes('/prepare')).length, 0)
  const paused = await runConsumer(
    { jobs: [{ jobId: 22, jobStatus: 'pending' }] },
    {
      onQueue: (stored) => {
        stored.autoRun = false
        stored.autoRunManuallyPaused = true
      },
    },
  )
  assert.equal(paused.createdTabs.length, 0, 'Manual pause during queue read')
  assert.equal(paused.requests.filter((r) => r.url.includes('/prepare')).length, 0)
}
console.log('✓ Reconnection revalidates authorization, profile and manual pause before dispatch.')

console.log('✓ Consumer recovery reports current decisions and preserves specific HTTP errors.')

console.log('✓ Queue consumer ignores non-retryable errors and uncertain publications.')

{
  const pending = await runConsumer(
    { jobs: [] },
    {},
    {
      autoRun: true,
      centralManagedSeen: true,
      pendingResults: { '77:lease-77': { payload: {} } },
      pendingJob: {
        jobId: 77,
        leaseToken: 'lease-77',
        commandUid: 'command-daniel-77',
        executionStage: 'audience_loading',
        leaseExpiresAt: new Date(Date.now() + 90_000).toISOString(),
      },
    },
  )
  const decision = pending.stored.consumerDiagnostics.at(-1)
  assert.equal(decision.code, 'execution_pending')
  assert.equal(decision.commandUid, 'command-daniel-77')
  assert.equal(decision.executionStage, 'audience_loading')
  assert.equal(decision.pendingResultCount, 1)
  assert.equal(decision.transitionPending, 1)
  assert.equal(decision.leaseState, 'active')
  console.log('✓ execution_pending correlaciona comando, lease, etapa e resultado pendente.')
}

{
  const result = await runConsumer(
    { jobs: [] },
    {
      fillResults: [
        { ok: true, status: 'awaiting_confirmation', draftValidation: { passed: false } },
        { ok: true, status: 'pending', draftValidation: { passed: true } },
      ],
    },
  )
  result.stored.pendingJob = {
    jobId: 78,
    leaseToken: 'lease-78',
    commandUid: 'command-validation-78',
    commandPurpose: 'draft_validation',
    tabId: 78,
    document: '/marketplace/create/vehicle',
    documentId: 'document-validation-78',
  }
  const sender = {
    tab: { id: 78 },
    frameId: 0,
    url: 'https://www.facebook.com/marketplace/create/vehicle',
    documentId: 'document-validation-78',
  }
  const send = (message) =>
    new Promise((resolve) => result.listeners.message(message, sender, resolve))
  const incomplete = await send({
    type: 'AUTOFLOW_FILL_RESULT',
    jobId: 78,
    document: '/marketplace/create/vehicle',
    documentId: 'document-validation-78',
    report: {
      published: false,
      publishAttempted: false,
      draftValidation: {
        validationCompleted: true,
        tabCloseReason: '',
        audienceStage: { state: 'audience_loading', transitionPending: true },
      },
    },
  })
  assert.equal(incomplete.ok, true)
  assert.deepEqual(result.removedTabs, [])
  assert(result.stored.lastValidationTabClosure === undefined)
  const complete = await send({
    type: 'AUTOFLOW_FILL_RESULT',
    jobId: 78,
    document: '/marketplace/create/vehicle',
    documentId: 'document-validation-78',
    report: {
      published: false,
      publishAttempted: false,
      draftValidation: {
        validationCompleted: true,
        tabCloseReason: 'audience_ready_groups_validated',
        validationTerminal: true,
        audienceStage: { state: 'audience_ready', transitionPending: false },
      },
    },
  })
  assert.equal(complete.ok, true)
  assert.deepEqual(result.removedTabs, [78])
  assert.equal(result.stored.lastValidationTabClosure.reason, 'audience_ready_groups_validated')
  assert.equal(result.stored.lastValidationTabClosure.resultReceived, true)
  assert.equal(result.stored.lastValidationTabClosure.transitionPending, false)
  console.log(
    '✓ Fechamento de validação registra motivo e nunca ocorre durante transição pendente.',
  )
}

{
  const result = await runConsumer(
    { jobs: [{ jobId: 22, jobStatus: 'pending' }] },
    {
      fillResults: [new Error('offline'), new Error('offline')],
      publishStatus: 409,
    },
  )
  result.stored.autoRun = false
  const execution = (id) => ({
    jobId: id,
    leaseToken: `lease-${id}`,
    tabId: id,
    document: '/marketplace/create/vehicle',
    documentId: `document-${id}`,
  })
  const sender = (id) => ({
    tab: { id },
    frameId: 0,
    url: 'https://www.facebook.com/marketplace/create/vehicle',
    documentId: `document-${id}`,
  })
  const send = (message, id) =>
    new Promise((resolve) => result.listeners.message(message, sender(id), resolve))
  for (const id of [22, 33]) {
    result.stored.pendingJob = execution(id)
    const response = await send(
      {
        type: 'AUTOFLOW_FILL_RESULT',
        jobId: id,
        document: '/marketplace/create/vehicle',
        report: { published: true, publishAttempted: true },
      },
      id,
    )
    assert.equal(response.ok, false)
    assert.equal(
      result.stored.pendingResults[`${id}:lease-${id}`].payload.documentId,
      `document-${id}`,
    )
  }
  assert.equal(
    Object.keys(result.stored.pendingResults).length,
    2,
    'Different executions must not overwrite unsent results',
  )
  result.stored.pendingJob = execution(44)
  result.stored.pendingPublishes = { 44: { ...execution(44), report: {} } }
  for (const entry of Object.values(result.stored.pendingResults))
    entry.lastAttemptAt = entry.queuedAt = 0
  result.listeners.alarm({ name: 'autoflow-heartbeat' })
  for (let attempt = 0; attempt < 40 && Object.keys(result.stored.pendingResults).length; attempt++)
    await new Promise((resolve) => setImmediate(resolve))
  assert.equal(
    Object.keys(result.stored.pendingResults).length,
    0,
    'The alarm must deliver the outbox without the original tabs',
  )
  assert.equal(
    result.stored.pendingJob.jobId,
    44,
    'Acknowledging old results must preserve the current execution',
  )
  assert.ok(result.stored.pendingPublishes[44])
  const deliveries = result.requests.filter((request) => request.url.includes('/fill-result'))
  assert.equal(deliveries.length, 4)
  assert.deepEqual(
    deliveries.map((request) => JSON.parse(request.options.body).leaseToken),
    ['lease-22', 'lease-33', 'lease-22', 'lease-33'],
  )
  const denied = await send({ type: 'AUTOFLOW_PUBLISH_CHECK', jobId: 44 }, 44)
  assert.equal(denied.ok, false)
  assert.equal(
    result.requests.filter((request) => request.url.includes('/publish-check')).length,
    1,
    'HTTP rejection must not be retried as a transport error',
  )
}
console.log(
  '✓ Durable results retain execution identity; stale acknowledgements preserve the next job.',
)

{
  const result = await runConsumer({ jobs: [{ jobId: 22, jobStatus: 'pending' }] })
  result.stored.autoRun = false
  result.stored.pendingPublishes = {
    22: { jobId: 22, leaseToken: 'lease-22', tabId: 1, report: { publishAttempted: true } },
  }
  result.stored.pendingResults = { '22:lease-22': { payload: { published: true } } }
  result.listeners.removed(999)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(
    result.stored.pendingJob.jobId,
    22,
    'Closing another tab must not release the active job',
  )
  result.listeners.removed(1)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(result.stored.pendingJob, undefined)
  assert(result.stored.pendingPublishes[22], 'Closing a tab must retain publication evidence')
  assert(result.stored.pendingResults['22:lease-22'], 'Closing a tab must retain unsent results')
  assert.equal(result.listeners.alarms.length, 1)
}
console.log('✓ Fechamento de aba preserva evidências e resultados; alarme único.')

{
  const result = await runConsumer(
    { jobs: [{ jobId: 22, jobStatus: 'pending' }] },
    { contentActive: false },
  )
  result.stored.autoRun = false
  result.stored.pendingPublishes = { 22: { jobId: 22, report: { publishAttempted: true } } }
  result.listeners.alarm({ name: 'autoflow-heartbeat' })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(
    result.stored.pendingJob,
    undefined,
    'An invalidated content context must not block the autonomous queue forever',
  )
  assert(result.stored.pendingPublishes[22])
  assert(
    !result.requests.some((request) => request.url.includes('/heartbeat')),
    'A liveness probe is not a lease heartbeat',
  )
}

{
  const queue = {
    automation: { autonomousMode: true },
    jobs: [{ jobId: 22, jobStatus: 'pending' }],
  }
  const network = { fillResults: [409], conflictResolved: false }
  const result = await runConsumer(queue, network)
  const job = result.stored.pendingJob
  result.stored.pendingPublishes = { 22: { ...job, report: { publishAttempted: true } } }
  const response = await new Promise((resolve) =>
    result.listeners.message(
      {
        type: 'AUTOFLOW_FILL_RESULT',
        jobId: 22,
        document: job.document,
        report: { published: true, publishAttempted: true },
      },
      {
        tab: { id: job.tabId },
        frameId: 0,
        url: 'https://www.facebook.com' + job.document,
        documentId: job.documentId,
      },
      resolve,
    ),
  )
  assert.equal(response.ok, false)
  const conflict = result.stored.pendingResults['22:lease-22']
  assert(conflict.rejectedAt)
  assert.equal(conflict.conflictCode, 'lease_expired')
  assert.equal(conflict.payload.published, true)
  assert(result.stored.pendingPublishes[22])
  assert.equal(result.stored.autoRun, false)
  assert.equal(result.stored.autoRunManuallyPaused, true)
  conflict.lastAttemptAt = 0
  result.listeners.startup()
  result.listeners.alarm({ name: 'autoflow-heartbeat' })
  for (let i = 0; i < 40; i++) await new Promise((resolve) => setImmediate(resolve))
  assert.equal(result.requests.filter((r) => r.url.includes('/fill-result')).length, 1)
  assert.equal(result.createdTabs.length, 1)
  result.stored.autoRun = true
  result.stored.autoRunManuallyPaused = false
  await new Promise((resolve) =>
    result.listeners.message({ type: 'AUTOFLOW_RUN_QUEUE' }, {}, resolve),
  )
  assert.equal(
    result.createdTabs.length,
    1,
    'Explicit consumer resume cannot replay quarantined job',
  )
  assert(result.stored.pendingResults['22:lease-22'])
  result.stored.autoRun = false
  result.stored.autoRunManuallyPaused = true
  network.conflictResolved = true
  result.listeners.alarm({ name: 'autoflow-heartbeat' })
  for (let i = 0; i < 50; i++) await new Promise((resolve) => setImmediate(resolve))
  const archived = result.stored.pendingResults['22:lease-22']
  assert(archived.resolvedAt)
  assert.equal(archived.resolution, 'published')
  assert.equal(archived.payload.published, true)
  assert.equal(result.stored.autoRun, false)
  assert.equal(result.requests.filter((r) => r.url.includes('/fill-result')).length, 1)
  console.log('✓ HTTP 409 preserves local evidence and excludes the quarantined job.')
}

{
  const network = {}
  const result = await runConsumer({ jobs: [] }, network, {
    autoRun: false,
    autoRunManuallyPaused: true,
  })
  network.failRecoveryProbe = true
  result.listeners.alarm({ name: 'autoflow-heartbeat' })
  for (let i = 0; i < 40; i++) await new Promise((resolve) => setImmediate(resolve))
  const reports = result.requests
    .filter((r) => r.url.includes('/extension/presence'))
    .map((r) => JSON.parse(r.options.body))
  assert(reports.some((r) => r.accountId === 4 && r.diagnostic?.code === 'consumer_check_failed'))
  assert.equal(result.createdTabs.length, 0)
  assert.equal(result.stored.autoRun, false)
  assert.equal(result.stored.autoRunManuallyPaused, true)
  assert(!result.requests.some((r) => r.url.includes('/prepare') || r.url.includes('/heartbeat')))
  result.listeners.alarm({ name: 'autoflow-heartbeat' })
  for (let i = 0; i < 40; i++) await new Promise((resolve) => setImmediate(resolve))
  assert(
    result.requests.filter((r) => r.url.includes('/extension/presence')).length > reports.length,
  )
  assert.equal(result.stored.autoRunManuallyPaused, true)
  console.log(
    '✓ Recovery precheck failure reports scoped liveness without dispatch, lease renewal or unpause.',
  )
}

// The staged protocol observes policy and pause reasons even while stopped.
// It must never use a desired policy as operational authorization.
{
  const network = {
    stagedPolicy: {
      schemaVersion: 1,
      enforcement: 'staged_only',
      revision: 8,
      enabled: true,
      profile: { accountId: 4, desiredMode: 'full', desiredAutomaticConsumption: true },
    },
  }
  const result = await runConsumer({ jobs: [{ jobId: 22, jobStatus: 'pending' }] }, network, {
    autoRun: false,
    autoRunManuallyPaused: true,
    localPauseReason: { accountId: 4, code: 'operator_pause' },
  })
  const reports = () =>
    result.requests
      .filter((r) => r.url.includes('/extension/presence'))
      .map((r) => JSON.parse(r.options.body).autonomySync)
  result.listeners.startup()
  for (let i = 0; i < 50; i++) await new Promise((resolve) => setImmediate(resolve))
  assert(reports().some((r) => r?.receivedRevision === 8 && r.localPause === 'operator_pause'))
  assert.equal(result.stored.autoRun, false)
  assert.equal(result.createdTabs.length, 0)
  assert(!result.requests.some((r) => r.url.includes('/prepare')))
  network.stagedPolicy = { ...network.stagedPolicy, revision: 9 }
  result.listeners.alarm({ name: 'autoflow-heartbeat' })
  for (let i = 0; i < 50; i++) await new Promise((resolve) => setImmediate(resolve))
  assert(reports().some((r) => r?.receivedRevision === 9))
  result.stored.localPauseReason = { accountId: 99, code: 'operator_pause' }
  result.listeners.alarm({ name: 'autoflow-heartbeat' })
  for (let i = 0; i < 50; i++) await new Promise((resolve) => setImmediate(resolve))
  assert.equal(reports().at(-1).localPause, 'legacy_unknown')
  assert.equal(result.stored.autoRunManuallyPaused, true)
  assert.equal(result.createdTabs.length, 0)
  network.stagedPolicy = {
    ...network.stagedPolicy,
    profile: { ...network.stagedPolicy.profile, accountId: 99 },
  }
  result.listeners.alarm({ name: 'autoflow-heartbeat' })
  for (let i = 0; i < 50; i++) await new Promise((resolve) => setImmediate(resolve))
  assert.equal(reports().at(-1).receivedRevision, null)
  console.log(
    '✓ Staged autonomy receipt: paused synchronization, revision changes, foreign response rejection and no dispatch.',
  )
}
{
  const result = await runConsumer(
    { jobs: [{ jobId: 22, jobStatus: 'pending', locked: false, publishUncertain: false }] },
    { marketplaceReady: false },
  )
  assert.equal(result.stored.localPauseReason.code, 'facebook_not_ready')
  assert.equal(result.stored.localPauseReason.accountId, 4)
  assert.equal(result.stored.autoRunManuallyPaused, true)
}

// Managed mode (Protocol 3): server orchestrator selects jobs; extension is a subordinate executor.
const managedPolicy = (enabled = true, mode = 'supervised', revision = 12, accountId = 4) => ({
  schemaVersion: 1,
  enforcement: 'managed_guard',
  revision,
  enabled,
  profile: {
    accountId,
    desiredMode: mode,
    desiredAutomaticConsumption: enabled && ['supervised', 'full'].includes(mode),
  },
})
const managedCommand = (overrides = {}) => ({
  protocol: 3,
  commandId: 101,
  commandUid: 'cmd_central_000001',
  organizationId: 1,
  accountId: 4,
  jobId: 22,
  instanceId: 'managed_worker_01',
  policyRevision: 12,
  mode: 'supervised',
  autoPublish: false,
  triggerSource: 'orchestrator',
  reservationToken: '0123456789abcdef0123456789abcdef0123456789abcdef',
  expiresAt: new Date(Date.now() + 120000).toISOString(),
  deliveryState: 'delivered',
  ackState: 'pending',
  deliveryAttempts: 1,
  tabId: null,
  document: '',
  documentId: '',
  ...overrides,
})
const managedPoll = (enabled = true, mode = 'supervised', command = undefined, overrides = {}) => ({
  managed: true,
  protocol: 3,
  centralPolicy: managedPolicy(enabled, mode, overrides.revision ?? 12),
  decision: command ? 'dispatched' : enabled ? 'queue_empty' : 'blocked_policy',
  reason: command ? 'Comando emitido' : 'Sem comando',
  command:
    command === undefined
      ? enabled
        ? managedCommand({ mode, autoPublish: mode === 'full' })
        : null
      : command,
  ...overrides,
})
const managedSettings = {
  autoRun: false,
  instanceId: 'managed_worker_01',
  centralManagedSeen: true,
  sync: true,
}
const pollRequests = (result) =>
  result.requests.filter((r) => r.url.includes('/extension/commands/poll'))
const ackRequests = (result) =>
  result.requests.filter((r) => /\/extension\/commands\/[^/]+\/ack$/.test(r.url))
const startRequests = (result) =>
  result.requests.filter((r) => /\/extension\/commands\/[^/]+\/start$/.test(r.url))
const legacyQueueRequests = (result) =>
  result.requests.filter((r) => r.url.includes('/extension/queue'))
const prepareRequests = (result) => result.requests.filter((r) => r.url.includes('/prepare'))

// 1. Supervised mode via Protocol 3: poll -> ack(accepted) -> start, ZERO /extension/queue or /prepare calls!
{
  const result = await runConsumer(
    {},
    { pollResponse: managedPoll(true, 'supervised'), startMode: 'supervised' },
    managedSettings,
  )
  assert.equal(result.stored.centralManagedSeen, true)
  assert.equal(result.stored.autoRun, true)
  assert.equal(
    legacyQueueRequests(result).length,
    0,
    'Managed mode must never poll /extension/queue',
  )
  assert.equal(prepareRequests(result).length, 0, 'Managed mode must never call legacy /prepare')
  assert.equal(pollRequests(result).length, 1)
  assert.equal(ackRequests(result).length, 1)
  assert.equal(JSON.parse(ackRequests(result)[0].options.body).status, 'accepted')
  assert.equal(startRequests(result).length, 1)
  assert.equal(result.createdTabs.length, 1)
  assert.equal(result.stored.pendingJob.centralReservation.protocol, 3)
  assert.equal(result.stored.pendingJob.centralReservation.mode, 'supervised')
  assert.equal(result.stored.pendingJob.automation.autoPublish, false)
  // Local popup self-launch is blocked in managed mode.
  const localLaunch = await new Promise((resolve) =>
    result.listeners.message(
      {
        type: 'AUTOFLOW_START_MANUAL_JOB',
        jobId: 22,
        accountId: 4,
        instanceId: 'managed_worker_01',
      },
      {},
      resolve,
    ),
  )
  assert.equal(localLaunch.ok, false)
  assert.match(localLaunch.error, /Central de Autonomia/)
}

// 2. Full mode via Protocol 3: autoPublish=true + forwards commandUid, instanceId & policyRevision on publish-check/publish-started!
{
  const fullCmd = managedCommand({
    commandUid: 'cmd_central_full_01',
    mode: 'full',
    autoPublish: true,
  })
  const result = await runConsumer(
    {},
    {
      pollResponse: managedPoll(true, 'full', fullCmd),
      startMode: 'full',
      publishStatus: 200,
    },
    managedSettings,
  )
  assert.equal(startRequests(result).length, 1)
  assert.equal(result.stored.pendingJob.centralReservation.mode, 'full')
  assert.equal(result.stored.pendingJob.centralReservation.autoPublish, true)
  assert.equal(result.stored.pendingJob.automation.autoPublish, true)
  const sender = {
    tab: { id: 1 },
    frameId: 0,
    url: 'https://www.facebook.com/marketplace/create/vehicle',
    documentId: 'document-22',
  }
  const check = await new Promise((resolve) =>
    result.listeners.message(
      { type: 'AUTOFLOW_PUBLISH_CHECK', jobId: 22, documentId: 'document-22' },
      sender,
      resolve,
    ),
  )
  assert.equal(check.ok, true)
  const checkReq = result.requests.find((r) => r.url.includes('/publish-check'))
  const checkBody = JSON.parse(checkReq.options.body)
  assert.equal(checkBody.commandUid, 'cmd_central_full_01')
  assert.equal(checkBody.instanceId, 'managed_worker_01')
  assert.equal(checkBody.policyRevision, 12)

  const started = await new Promise((resolve) =>
    result.listeners.message(
      {
        type: 'AUTOFLOW_PUBLISH_STARTED',
        jobId: 22,
        document: '/marketplace/create/vehicle',
        documentId: 'document-22',
        report: { filledCount: 15 },
      },
      sender,
      resolve,
    ),
  )
  assert.equal(started.ok, true)
  const startedReq = result.requests.find((r) => r.url.includes('/publish-started'))
  const startedBody = JSON.parse(startedReq.options.body)
  assert.equal(startedBody.commandUid, 'cmd_central_full_01')
  assert.equal(startedBody.instanceId, 'managed_worker_01')
  assert.equal(startedBody.policyRevision, 12)
}

// 2a. Immediate campaign permit works with Central disabled, without enabling general dispatch.
{
  const immediateCmd = managedCommand({
    commandUid: 'cmd_central_immediate_01',
    immediateCampaignOverride: true,
    triggerSource: 'immediate_publish',
  })
  const result = await runConsumer(
    {},
    { pollResponse: managedPoll(false, 'supervised', immediateCmd), startMode: 'supervised' },
    managedSettings,
  )
  assert.equal(ackRequests(result).length, 1)
  assert.equal(JSON.parse(ackRequests(result)[0].options.body).status, 'accepted')
  assert.equal(startRequests(result).length, 1)
  assert.equal(result.createdTabs.length, 1)

  const ordinaryCmd = managedCommand({ commandUid: 'cmd_central_ordinary_while_disabled' })
  const rejected = await runConsumer(
    {},
    { pollResponse: managedPoll(false, 'supervised', ordinaryCmd), startMode: 'supervised' },
    managedSettings,
  )
  assert.equal(startRequests(rejected).length, 0)
  assert.equal(rejected.createdTabs.length, 0)
}

// 3. Manual mode: waiting without command keeps autoRun=false; explicit operator command executes with autoPublish=false!
{
  const waiting = await runConsumer(
    {},
    { pollResponse: managedPoll(true, 'manual', null) },
    managedSettings,
  )
  assert.equal(waiting.stored.autoRun, false)
  assert.equal(waiting.createdTabs.length, 0)
  assert.equal(startRequests(waiting).length, 0)

  const manualCmd = managedCommand({
    commandUid: 'cmd_central_man_01',
    mode: 'manual',
    autoPublish: false,
    triggerSource: 'manual_operator',
  })
  const manualRun = await runConsumer(
    {},
    { pollResponse: managedPoll(true, 'manual', manualCmd), startMode: 'manual' },
    managedSettings,
  )
  assert.equal(manualRun.stored.autoRun, false)
  assert.equal(ackRequests(manualRun).length, 1)
  assert.equal(startRequests(manualRun).length, 1)
  assert.equal(manualRun.stored.pendingJob.centralReservation.mode, 'manual')
  assert.equal(manualRun.stored.pendingJob.automation.autoPublish, false)
}

// 4. Central enable resumes without local popup click when transitioning from disabled -> enabled.
{
  let pollState = managedPoll(false, 'supervised', null)
  const result = await runConsumer(
    {},
    { pollResponse: () => pollState, startMode: 'supervised' },
    managedSettings,
  )
  assert.equal(result.stored.autoRun, false)
  assert.equal(result.createdTabs.length, 0)
  pollState = managedPoll(true, 'supervised')
  result.listeners.alarm({ name: 'autoflow-heartbeat' })
  for (let i = 0; i < 60; i++) await new Promise((resolve) => setImmediate(resolve))
  assert.equal(startRequests(result).length, 1, 'Central enable should resume without local click')
}

// 5. Tampered / expired / foreign / downgraded poll payloads are rejected without opening tabs.
for (const invalidPoll of [
  managedPoll(false, 'supervised', managedCommand()),
  managedPoll(true, 'supervised', managedCommand({ autoPublish: true })),
  managedPoll(true, 'supervised', managedCommand({ accountId: 99 })),
  managedPoll(true, 'supervised', managedCommand({ instanceId: 'foreign_worker_99' })),
  managedPoll(true, 'supervised', managedCommand({ policyRevision: 999 })),
  managedPoll(
    true,
    'supervised',
    managedCommand({ expiresAt: new Date(Date.now() - 5000).toISOString() }),
  ),
  { managed: false, protocol: 3, command: managedCommand() },
]) {
  const result = await runConsumer(
    {},
    { pollResponse: invalidPoll },
    { ...managedSettings, autoRun: true },
  )
  assert.equal(result.createdTabs.length, 0)
  assert.equal(startRequests(result).length, 0)
  assert.equal(result.stored.autoRun, false)
}

// 6. Local pauses always take precedence over central dispatch.
for (const code of [
  'operator_pause',
  'maintenance_pause',
  'result_conflict',
  'legacy_unknown',
  'authentication_required',
  'facebook_not_ready',
  'dispatch_failed',
  'emergency_pause',
]) {
  const result = await runConsumer(
    {},
    { pollResponse: managedPoll(true, 'full'), stagedPolicy: managedPolicy(true, 'full') },
    {
      ...managedSettings,
      autoRunManuallyPaused: true,
      localPauseReason: { accountId: 4, code },
    },
  )
  assert.equal(result.createdTabs.length, 0)
  assert.equal(startRequests(result).length, 0)
  assert.equal(result.stored.autoRunManuallyPaused, true)
}

// 7. Unresolved local result blocks command execution and sends ack(rejected).
{
  const result = await runConsumer(
    {},
    { pollResponse: managedPoll(true, 'supervised') },
    {
      ...managedSettings,
      pendingResults: { '21:old': { jobId: 21, rejectedAt: 1 } },
    },
  )
  assert.equal(startRequests(result).length, 0)
  assert.equal(result.createdTabs.length, 0)
  assert.equal(JSON.parse(ackRequests(result)[0].options.body).status, 'rejected')
}

// 8. Facebook not ready sends ack(rejected, facebook_not_ready), keeps tab open, pauses locally.
{
  const result = await runConsumer(
    {},
    {
      pollResponse: managedPoll(true, 'supervised'),
      marketplaceReady: false,
      marketplaceBlocked: true,
    },
    managedSettings,
  )
  assert.equal(result.createdTabs.length, 1)
  assert.equal(startRequests(result).length, 0)
  assert.equal(result.stored.localPauseReason.code, 'facebook_not_ready')
  const lastAck = JSON.parse(ackRequests(result).at(-1).options.body)
  assert.equal(lastAck.status, 'rejected')
  assert.equal(lastAck.reason, 'facebook_not_ready')
}

// 9. Start 409 rejection leaves pendingJob unset; tampered start response or pause mid-start preserves pendingJob & pauses!
{
  const rejected = await runConsumer(
    {},
    { pollResponse: managedPoll(true, 'supervised'), startStatus: 409 },
    managedSettings,
  )
  assert.equal(startRequests(rejected).length, 1)
  assert.equal(rejected.stored.pendingJob, undefined)

  const tampered = await runConsumer(
    {},
    {
      pollResponse: managedPoll(true, 'supervised'),
      startMode: 'supervised',
      unsafeManagedResponse: true,
    },
    managedSettings,
  )
  assert.equal(tampered.stored.pendingJob.jobId, 22)
  assert.equal(tampered.stored.autoRun, false)
  assert.equal(tampered.stored.autoRunManuallyPaused, true)

  const missing = await runConsumer(
    {},
    {
      pollResponse: managedPoll(true, 'supervised'),
      startMode: 'supervised',
      missingManagedReservation: true,
    },
    managedSettings,
  )
  assert.equal(missing.stored.pendingJob.jobId, 22)
  assert.equal(missing.stored.autoRun, false)
  assert.equal(missing.stored.autoRunManuallyPaused, true)

  const pausedMidStart = await runConsumer(
    {},
    {
      pollResponse: managedPoll(true, 'supervised'),
      startMode: 'supervised',
      onStart: (stored) => {
        stored.autoRunManuallyPaused = true
      },
    },
    managedSettings,
  )
  assert.equal(pausedMidStart.stored.pendingJob.jobId, 22)
  assert.equal(pausedMidStart.stored.autoRun, false)
  assert.equal(pausedMidStart.stored.autoRunManuallyPaused, true)
}

// 10. Temporary outage stops consumption without permanent pause; reconnect fetches fresh command.
{
  const network = {
    pollOffline: true,
    pollResponse: managedPoll(true, 'supervised'),
    startMode: 'supervised',
  }
  const result = await runConsumer({}, network, managedSettings)
  assert.equal(startRequests(result).length, 0)
  assert.equal(result.stored.autoRunManuallyPaused, false)
  network.pollOffline = false
  result.listeners.alarm({ name: 'autoflow-heartbeat' })
  for (let i = 0; i < 60; i++) await new Promise((resolve) => setImmediate(resolve))
  assert.equal(startRequests(result).length, 1, 'Reconnect must fetch fresh central command')
}

// 11. Staged observation advertises protocol 3 before cutover without dispatching.
{
  const policy = { ...managedPolicy(false, 'supervised', 12), enforcement: 'staged_only' }
  const result = await runConsumer(
    { jobs: [] },
    { stagedPolicy: policy },
    { ...managedSettings, centralManagedSeen: false, autoRunManuallyPaused: true },
  )
  result.listeners.startup()
  for (let i = 0; i < 60; i++) await new Promise((resolve) => setImmediate(resolve))
  const receipts = result.requests
    .filter((r) => r.url.includes('/extension/presence'))
    .map((r) => JSON.parse(r.options.body).autonomySync)
  assert(receipts.some((r) => r?.protocol === 3 && r.receivedRevision === 12))
  assert.equal(result.stored.autoRunManuallyPaused, true)
  assert.equal(result.createdTabs.length, 0)
}

// 12. Application reports reflect live policy, stop, offline invalidation and reconnection.
{
  let pollState = managedPoll(true, 'supervised', null)
  const network = {
    pollResponse: () => pollState,
    stagedPolicy: pollState.centralPolicy,
  }
  const result = await runConsumer({}, network, managedSettings)
  const reports = () =>
    result.requests
      .filter((r) => r.url.includes('/extension/presence'))
      .map((r) => JSON.parse(r.options.body))
  const tick = async () => {
    result.listeners.alarm({ name: 'autoflow-heartbeat' })
    for (let i = 0; i < 60; i++) await new Promise((resolve) => setImmediate(resolve))
  }
  await tick()
  assert(
    reports().some(
      (r) => r.autonomyApplication?.revision === 12 && r.autonomyApplication.running === true,
    ),
  )
  pollState = managedPoll(false, 'supervised', null, { revision: 13 })
  network.stagedPolicy = pollState.centralPolicy
  await tick()
  assert.equal(result.stored.autoRun, false)
  assert.equal(reports().at(-1).autonomyApplication.revision, 13)
  assert.equal(reports().at(-1).autonomyApplication.running, false)
  network.pollOffline = true
  await tick()
  assert.equal(reports().at(-1).autonomyApplication, undefined)
  assert.equal(result.stored.autoRunManuallyPaused, false)
  network.pollOffline = false
  await tick()
  assert.equal(reports().at(-1).autonomyApplication.revision, 13)
  assert.equal(result.createdTabs.length, 0)
  console.log(
    '✓ Application reports reflect current policy, stop, offline invalidation and reconnection.',
  )
}

// 13. Administrative voluntary pause release preserves safety flags and emergency pause isolation.
{
  const pauseId = 'voluntary_pause_001',
    instanceId = managedSettings.instanceId
  const settings = {
    ...managedSettings,
    autoRunManuallyPaused: true,
    localPauseReason: { accountId: 4, code: 'operator_pause', pauseId },
  }
  const poll = managedPoll(true, 'supervised', null)
  const command = {
    accountId: 4,
    instanceId,
    pauseId,
    revision: 12,
    expiresAt: Date.now() + 120000,
  }
  const tick = async (result) => {
    result.listeners.alarm({ name: 'autoflow-heartbeat' })
    for (let i = 0; i < 60; i++) await new Promise((resolve) => setImmediate(resolve))
  }
  const network = {
    pollResponse: poll,
    stagedPolicy: poll.centralPolicy,
    autonomyRelease: command,
  }
  const result = await runConsumer({}, network, settings)
  await tick(result)
  await tick(result)
  assert.equal(result.stored.releasedVoluntaryPause.pauseId, pauseId)
  assert.equal(result.stored.autoRunManuallyPaused, true, 'Never overwrite the original pause flag')
  assert.equal(result.stored.autoRun, true)
  assert.equal(result.createdTabs.length, 0)
  result.stored.localPauseReason = {
    accountId: 4,
    code: 'emergency_pause',
    pauseId: 'new_emergency_pause_001',
  }
  result.stored.autoRun = false
  await tick(result)
  assert.equal(result.stored.autoRun, false)
  assert.equal(result.stored.localPauseReason.code, 'emergency_pause')
  for (const invalid of [
    { ...command, pauseId: 'different_pause_001' },
    { ...command, revision: 11 },
    { ...command, expiresAt: Date.now() - 1 },
    { ...command, accountId: 99 },
  ]) {
    const blocked = await runConsumer(
      {},
      { pollResponse: poll, stagedPolicy: poll.centralPolicy, autonomyRelease: invalid },
      settings,
    )
    await tick(blocked)
    await tick(blocked)
    assert.equal(blocked.stored.releasedVoluntaryPause, undefined)
    assert.equal(blocked.stored.autoRun, false)
  }
  const unresolved = await runConsumer({}, network, {
    ...settings,
    pendingResults: { '21:old': { jobId: 21, rejectedAt: 1 } },
  })
  await tick(unresolved)
  await tick(unresolved)
  assert.equal(unresolved.stored.releasedVoluntaryPause, undefined)
  const emergency = await runConsumer({}, network, {
    ...settings,
    localPauseReason: { accountId: 4, code: 'emergency_pause', pauseId },
  })
  await tick(emergency)
  assert.equal(emergency.stored.releasedVoluntaryPause, undefined)
  assert.equal(emergency.stored.autoRun, false)
  const changed = await runConsumer(
    {},
    {
      ...network,
      onPresence: (stored, body) => {
        if (body.autonomyPause)
          stored.localPauseReason = {
            accountId: 4,
            code: 'emergency_pause',
            pauseId: 'new_emergency_pause_001',
          }
      },
    },
    settings,
  )
  await tick(changed)
  await tick(changed)
  assert.equal(changed.stored.releasedVoluntaryPause, undefined)
  const restored = await runConsumer(
    {},
    { pollResponse: poll, stagedPolicy: poll.centralPolicy },
    { ...settings, releasedVoluntaryPause: { accountId: 4, instanceId, pauseId } },
  )
  assert.equal(restored.stored.autoRun, true, 'Exact release persists after worker restart')
  const stopped = await runConsumer(
    {},
    { ...network, pollResponse: managedPoll(false, 'supervised', null) },
    settings,
  )
  await tick(stopped)
  await tick(stopped)
  assert.equal(stopped.stored.autoRun, false, 'Release is not a fresh queue grant')
  console.log(
    '✓ Voluntary release: exact generation, persisted marker, safety and evidence preservation, fresh policy required.',
  )
}
// 14. Extension restart (fresh worker context) preserves active pendingJob/pendingResults without duplicate dispatch.
{
  const initialCmd = managedCommand({
    commandUid: 'cmd_restart_ext_01',
    jobId: 22,
    mode: 'full',
    autoPublish: true,
  })
  const firstRun = await runConsumer(
    {},
    { pollResponse: managedPoll(true, 'full', initialCmd), startMode: 'full' },
    managedSettings,
  )
  assert.equal(firstRun.stored.pendingJob.jobId, 22)
  assert.equal(startRequests(firstRun).length, 1)

  // Simulate MV3 service worker restart with persisted storage (active tab still running & unsent result in outbox).
  const restarted = await runConsumer(
    {},
    {
      pollResponse: managedPoll(true, 'full', initialCmd),
      startMode: 'full',
      contentActive: true,
    },
    {
      ...managedSettings,
      autoRun: true,
      pendingResults: {
        '21:prev-lease': {
          jobId: 21,
          accountId: 4,
          leaseToken: 'prev-lease',
          payload: {
            leaseToken: 'prev-lease',
            tabId: 9,
            document: '/marketplace/create/vehicle',
            documentId: 'doc-21',
            published: true,
            publishAttempted: true,
          },
          queuedAt: 0,
          lastAttemptAt: 0,
          attempts: 0,
          version: 'v1',
        },
      },
    },
  )
  restarted.stored.pendingJob = { ...firstRun.stored.pendingJob }
  restarted.listeners.startup()
  for (let i = 0; i < 60; i++) await new Promise((resolve) => setImmediate(resolve))
  assert.equal(
    startRequests(restarted).length,
    0,
    'Restarted extension with active pendingJob must not duplicate execution',
  )
  assert.equal(
    restarted.requests.filter((r) => r.url.includes('/fill-result')).length,
    1,
    'Restarted extension must deliver durable unsent results on startup',
  )
  assert.equal(Object.keys(restarted.stored.pendingResults).length, 0)
  console.log(
    '✓ Extension restart: preserves active execution without duplicate dispatch and delivers durable outbox.',
  )
}
// 15. Item 2.4 — Lost /start response AFTER server commits reservation + MV3 worker restart WITHOUT pendingJob!
{
  const lostCmd = managedCommand({
    commandUid: 'cmd_lost_start_001',
    jobId: 42,
    mode: 'full',
    autoPublish: true,
    reservationToken: 'b'.repeat(48),
  })
  // Attempt 1: server receives /start (commits reservation), wire drops before extension receives HTTP 200!
  let serverCommittedCount = 0
  const firstRun = await runConsumer(
    {},
    {
      pollResponse: managedPoll(true, 'full', lostCmd),
      startMode: 'full',
      startJobId: 42,
      startOutcomes: [new Error('ECONNRESET'), null],
      onStart: () => {
        serverCommittedCount++
      },
    },
    managedSettings,
  )
  assert.equal(serverCommittedCount, 1, 'Server received and committed /start before drop')
  assert.equal(
    firstRun.stored.pendingJob,
    undefined,
    'Extension could not store pendingJob after /start wire drop',
  )
  assert.equal(
    firstRun.stored.pendingCommandStart?.commandUid,
    'cmd_lost_start_001',
    'Extension persisted lightweight pendingCommandStart checkpoint before /start',
  )

  // Tier A restart: fresh MV3 worker with ONLY pendingCommandStart (NO pendingJob!), tab 1 still open!
  const recoveredTierA = await runConsumer(
    {},
    {
      pollResponse: managedPoll(true, 'full', null),
      startMode: 'full',
      startJobId: 42,
      openTabs: [
        { id: 1, status: 'complete', url: 'https://www.facebook.com/marketplace/create/vehicle' },
      ],
    },
    {
      ...managedSettings,
      pendingCommandStart: { ...firstRun.stored.pendingCommandStart },
    },
  )
  assert.equal(
    recoveredTierA.stored.pendingJob?.commandUid,
    'cmd_lost_start_001',
    'Restarted worker must recover pendingJob idempotently via /start',
  )
  assert.equal(recoveredTierA.stored.pendingJob?.leaseToken, 'b'.repeat(48))
  assert.equal(recoveredTierA.stored.pendingCommandStart, undefined)
  assert.equal(
    recoveredTierA.createdTabs.length,
    0,
    'Recovery must reuse the existing open tab, never open a duplicate tab',
  )
  assert.equal(
    pollRequests(recoveredTierA).length,
    0,
    'Pending start recovery must complete before polling for any new job',
  )

  // Tier B cold restart: EVEN pendingCommandStart was lost (ZERO local execution state!), tab 9 still open!
  const coldRecoveryCmd = {
    ...lostCmd,
    commandUid: 'cmd_lost_cold_002',
    tabId: 9,
    document: '/marketplace/create/vehicle',
  }
  const coldPollResponse = (body) => {
    assert(
      Array.isArray(body.openMarketplaceTabIds) && body.openMarketplaceTabIds.includes(9),
      'Cold restart poll must report openMarketplaceTabIds so server can detect lost /start',
    )
    return {
      managed: true,
      protocol: 3,
      centralPolicy: managedPolicy(true, 'full', 12),
      decision: 'execution_recovery_required',
      command: null,
      activeCommand: coldRecoveryCmd,
      recoveryCommand: coldRecoveryCmd,
    }
  }
  const recoveredTierB = await runConsumer(
    {},
    {
      pollResponse: coldPollResponse,
      startMode: 'full',
      startJobId: 42,
      openTabs: [
        { id: 9, status: 'complete', url: 'https://www.facebook.com/marketplace/create/vehicle' },
      ],
    },
    managedSettings,
  )
  assert.equal(recoveredTierB.stored.pendingJob?.commandUid, 'cmd_lost_cold_002')
  assert.equal(recoveredTierB.stored.pendingJob?.tabId, 9)
  assert.equal(recoveredTierB.createdTabs.length, 0)
  assert.equal(startRequests(recoveredTierB).length, 1)
  console.log(
    '✓ Lost /start response recovery (with pendingCommandStart AND cold restart without local state) verified.',
  )
}
// 16. Item 2.2 — Two-step policy revision confirmation when server responds awaiting_policy_confirmation.
{
  const confirmCmd = managedCommand({
    commandUid: 'cmd_policy_confirm_01',
    jobId: 55,
    mode: 'supervised',
    autoPublish: false,
  })
  const seenRevisions = []
  const result = await runConsumer(
    {},
    {
      pollResponse: (body) => {
        seenRevisions.push(body.receivedRevision)
        if (body.receivedRevision !== 12) {
          return {
            managed: true,
            protocol: 3,
            centralPolicy: managedPolicy(true, 'supervised', 12),
            decision: 'awaiting_policy_confirmation',
            command: null,
          }
        }
        return managedPoll(true, 'supervised', confirmCmd)
      },
      startMode: 'supervised',
      startJobId: 55,
    },
    managedSettings,
  )
  assert.equal(seenRevisions[0], null)
  assert.equal(seenRevisions[1], 12)
  assert.equal(result.stored.pendingJob?.jobId, 55)
  console.log(
    '✓ Two-step policy confirmation: extension confirms received revision before dispatch.',
  )
}
// 17. Item 2.7 — Extension forwards commandUid, instanceId and policyRevision on bind-document, heartbeat and publish-not-clicked.
{
  const result = await runConsumer(
    {},
    { pollResponse: managedPoll(true, 'full', null) },
    managedSettings,
  )
  result.stored.pendingJob = {
    jobId: 77,
    leaseToken: 'c'.repeat(48),
    tabId: 12,
    document: '/marketplace/create/vehicle',
    commandUid: 'cmd_forward_0001',
    instanceId: managedSettings.instanceId,
    policyRevision: 12,
  }
  const sender = {
    tab: { id: 12 },
    frameId: 0,
    url: 'https://www.facebook.com/marketplace/create/vehicle',
    documentId: 'doc_forward_0001',
  }
  const sendMsg = (msg) => new Promise((resolve) => result.listeners.message(msg, sender, resolve))
  const bindRes = await sendMsg({
    type: 'AUTOFLOW_EXECUTION_STARTED',
    jobId: 77,
    document: '/marketplace/create/vehicle',
  })
  assert.equal(bindRes.ok, true)
  const hbRes = await sendMsg({
    type: 'AUTOFLOW_EXECUTION_ACTIVITY',
    jobId: 77,
    document: '/marketplace/create/vehicle',
    documentId: 'doc_forward_0001',
  })
  assert.equal(hbRes.ok, true)
  const pncRes = await sendMsg({
    type: 'AUTOFLOW_PUBLISH_ABORTED',
    jobId: 77,
    document: '/marketplace/create/vehicle',
    documentId: 'doc_forward_0001',
  })
  assert.equal(pncRes.ok, true)
  for (const path of ['/bind-document', '/heartbeat', '/publish-not-clicked']) {
    const req = result.requests.find((r) => r.url.includes(path))
    assert(req, `Missing request for ${path}`)
    const body = JSON.parse(req.options.body)
    assert.equal(body.commandUid, 'cmd_forward_0001')
    assert.equal(body.instanceId, managedSettings.instanceId)
    assert.equal(body.policyRevision, 12)
  }
  console.log(
    '✓ Protocol 3 context forwarding verified on bind-document, heartbeat and publish-not-clicked.',
  )
}
console.log(
  '✓ Managed Protocol 3 executor: server-decided dispatch (manual/supervised/full), publish guard forwarding, rejection of tampering/bypass, pause preservation and recovery.',
)
