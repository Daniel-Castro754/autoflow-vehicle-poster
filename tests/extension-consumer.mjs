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
        const tab = {
          id,
          status: 'complete',
          url: `https://www.facebook.com${stored.pendingJob?.document || ''}`,
        }
        callback?.(tab)
        return Promise.resolve(tab)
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
      remove: async () => {},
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
    if (String(url).includes('/publish-check')) {
      const status = network.publishStatus || 200
      return {
        ok: status === 200,
        status,
        json: async () => ({ error: 'Publicação não autorizada' }),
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
  return { requests, createdTabs, listeners, stored }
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

// Managed mode never derives execution consent from the legacy local toggle.
const managedQueue = (enabled = true, overrides = {}) => ({
  centralPolicy: {
    schemaVersion: 1,
    enforcement: 'managed_guard',
    revision: 12,
    enabled,
    profile: { accountId: 4, desiredMode: 'supervised', desiredAutomaticConsumption: enabled },
  },
  automation: { autoPublish: false, autonomousMode: false },
  jobs: [{ jobId: 22, jobStatus: 'pending', locked: false, publishUncertain: false }],
  ...overrides,
})
const managedSettings = { autoRun: false, instanceId: 'managed_worker_01', sync: true }
const prepareRequests = (result) => result.requests.filter((r) => r.url.includes('/prepare'))
{
  const result = await runConsumer(managedQueue(), {}, managedSettings)
  assert.equal(result.stored.centralManagedSeen, true)
  assert.equal(result.stored.autoRun, true)
  assert.equal(result.createdTabs.length, 1)
  assert.deepEqual(JSON.parse(prepareRequests(result)[0].options.body).centralAuthorization, {
    protocol: 2,
    revision: 12,
  })
  assert.equal(result.stored.pendingJob.automation.autoPublish, false)
}
{
  const queue = managedQueue(false)
  const result = await runConsumer(queue, {}, managedSettings)
  assert.equal(result.stored.autoRun, false)
  assert.equal(result.createdTabs.length, 0)
  Object.assign(queue, managedQueue())
  result.listeners.alarm({ name: 'autoflow-heartbeat' })
  for (let i = 0; i < 60; i++) await new Promise((resolve) => setImmediate(resolve))
  assert.equal(
    prepareRequests(result).length,
    1,
    'Central enable should resume without local click',
  )
}
for (const queue of [
  managedQueue(false),
  managedQueue(true, { automation: { autoPublish: true, autonomousMode: false } }),
  managedQueue(true, {
    centralPolicy: {
      ...managedQueue().centralPolicy,
      profile: { accountId: 99, desiredMode: 'supervised', desiredAutomaticConsumption: true },
    },
  }),
  managedQueue(true, {
    jobs: [{ jobId: 21, jobStatus: 'awaiting_confirmation' }, ...managedQueue().jobs],
  }),
  managedQueue(true, {
    jobs: [{ jobId: 21, jobStatus: 'pending', publishUncertain: true }, ...managedQueue().jobs],
  }),
  { automation: { autonomousMode: true }, jobs: managedQueue().jobs },
]) {
  const result = await runConsumer(
    queue,
    {},
    { ...managedSettings, centralManagedSeen: true, autoRun: true },
  )
  assert.equal(result.createdTabs.length, 0)
  assert.equal(prepareRequests(result).length, 0)
  assert.equal(result.stored.autoRun, false)
}
for (const code of [
  'operator_pause',
  'maintenance_pause',
  'result_conflict',
  'legacy_unknown',
  'authentication_required',
  'facebook_not_ready',
  'dispatch_failed',
]) {
  const result = await runConsumer(
    managedQueue(),
    { stagedPolicy: managedQueue().centralPolicy },
    {
      ...managedSettings,
      centralManagedSeen: true,
      autoRunManuallyPaused: true,
      localPauseReason: { accountId: 4, code },
    },
  )
  assert.equal(result.createdTabs.length, 0)
  assert.equal(result.stored.autoRunManuallyPaused, true)
}
{
  const result = await runConsumer(
    managedQueue(),
    {},
    {
      ...managedSettings,
      centralManagedSeen: true,
      pendingResults: { '21:old': { jobId: 21, rejectedAt: 1 } },
    },
  )
  assert.equal(prepareRequests(result).length, 0)
}
{
  const result = await runConsumer(managedQueue(), { prepareStatus: 409 }, managedSettings)
  assert.equal(prepareRequests(result).length, 1)
  assert.equal(result.stored.pendingJob, undefined)
}
{
  const result = await runConsumer(managedQueue(), { unsafeManagedResponse: true }, managedSettings)
  assert.equal(result.stored.pendingJob.jobId, 22)
  assert.equal(result.stored.autoRun, false)
  assert.equal(result.stored.autoRunManuallyPaused, true)
  const missing = await runConsumer(
    managedQueue(),
    { missingManagedReservation: true },
    managedSettings,
  )
  assert.equal(missing.stored.pendingJob.jobId, 22)
  assert.equal(missing.stored.autoRun, false)
  assert.equal(missing.stored.autoRunManuallyPaused, true)
}
{
  const result = await runConsumer(
    managedQueue(),
    {
      onPrepare: (stored) => {
        stored.autoRunManuallyPaused = true
      },
    },
    managedSettings,
  )
  assert.equal(result.stored.pendingJob.jobId, 22)
  assert.equal(result.stored.autoRun, false)
  assert.equal(result.stored.autoRunManuallyPaused, true)
}
{
  const network = { queueOffline: true }
  const result = await runConsumer(managedQueue(), network, {
    ...managedSettings,
    centralManagedSeen: true,
  })
  assert.equal(prepareRequests(result).length, 0)
  network.queueOffline = false
  result.listeners.alarm({ name: 'autoflow-heartbeat' })
  for (let i = 0; i < 60; i++) await new Promise((resolve) => setImmediate(resolve))
  assert.equal(prepareRequests(result).length, 1, 'Reconnect must fetch fresh authorization')
}
{
  const policy = { ...managedQueue(false).centralPolicy, enforcement: 'staged_only' }
  const result = await runConsumer(
    { jobs: [] },
    { stagedPolicy: policy },
    { ...managedSettings, autoRunManuallyPaused: true },
  )
  result.listeners.startup()
  for (let i = 0; i < 60; i++) await new Promise((resolve) => setImmediate(resolve))
  const receipts = result.requests
    .filter((r) => r.url.includes('/extension/presence'))
    .map((r) => JSON.parse(r.options.body).autonomySync)
  assert(receipts.some((r) => r?.protocol === 2 && r.receivedRevision === 12))
  assert.equal(result.stored.autoRunManuallyPaused, true)
  assert.equal(result.createdTabs.length, 0)
}
{
  const queue = managedQueue(true, { jobs: [] })
  const network = { stagedPolicy: queue.centralPolicy }
  const result = await runConsumer(queue, network, managedSettings)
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
  Object.assign(queue, managedQueue(false, { jobs: [] }))
  queue.centralPolicy.revision = 13
  network.stagedPolicy = queue.centralPolicy
  await tick()
  assert.equal(result.stored.autoRun, false)
  assert.equal(reports().at(-1).autonomyApplication.revision, 13)
  assert.equal(reports().at(-1).autonomyApplication.running, false)
  network.queueOffline = true
  await tick()
  assert.equal(reports().at(-1).autonomyApplication, undefined)
  assert.equal(result.stored.autoRunManuallyPaused, false)
  network.queueOffline = false
  await tick()
  assert.equal(reports().at(-1).autonomyApplication.revision, 13)
  assert.equal(result.createdTabs.length, 0)
  console.log(
    '✓ Application reports reflect current policy, stop, offline invalidation and reconnection.',
  )
}
// An administrative release is a generation-specific marker. It must not
// clear safety flags, override a later emergency, or act as a queue grant.
{
  const pauseId = 'voluntary_pause_001',
    instanceId = managedSettings.instanceId
  const settings = {
    ...managedSettings,
    centralManagedSeen: true,
    autoRunManuallyPaused: true,
    localPauseReason: { accountId: 4, code: 'operator_pause', pauseId },
  }
  const queue = managedQueue(true, { jobs: [] })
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
  const network = { stagedPolicy: queue.centralPolicy, autonomyRelease: command }
  const result = await runConsumer(queue, network, settings)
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
      queue,
      { stagedPolicy: queue.centralPolicy, autonomyRelease: invalid },
      settings,
    )
    await tick(blocked)
    await tick(blocked)
    assert.equal(blocked.stored.releasedVoluntaryPause, undefined)
    assert.equal(blocked.stored.autoRun, false)
  }
  const unresolved = await runConsumer(queue, network, {
    ...settings,
    pendingResults: { '21:old': { jobId: 21, rejectedAt: 1 } },
  })
  await tick(unresolved)
  await tick(unresolved)
  assert.equal(unresolved.stored.releasedVoluntaryPause, undefined)
  const emergency = await runConsumer(queue, network, {
    ...settings,
    localPauseReason: { accountId: 4, code: 'emergency_pause', pauseId },
  })
  await tick(emergency)
  assert.equal(emergency.stored.releasedVoluntaryPause, undefined)
  assert.equal(emergency.stored.autoRun, false)
  const changed = await runConsumer(
    queue,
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
    queue,
    { stagedPolicy: queue.centralPolicy },
    { ...settings, releasedVoluntaryPause: { accountId: 4, instanceId, pauseId } },
  )
  assert.equal(restored.stored.autoRun, true, 'Exact release persists after worker restart')
  const stopped = await runConsumer(managedQueue(false, { jobs: [] }), network, settings)
  await tick(stopped)
  await tick(stopped)
  assert.equal(stopped.stored.autoRun, false, 'Release is not a fresh queue grant')
  console.log(
    '✓ Voluntary release: exact generation, persisted marker, safety and evidence preservation, fresh policy required.',
  )
}
console.log(
  '✓ Managed consumer: central enable, disable, stale rejection, no fallback, pause preservation, supervised response and recovery.',
)
