import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import vm from 'node:vm'
import { jpegBase64 } from './helpers/images.mjs'
import { startTestServer, createApiClient } from './helpers/server.mjs'
import { initializeBaseSchema, registerSqliteFunctions } from '../server/database/schema.ts'
import { applyMigrations } from '../server/database/migrations.ts'
import {
  functionalBuildBudgetKey,
  getExpectedExtensionBuildIdentity,
} from '../server/services/build-identity.ts'
import {
  evaluateDraftValidationReport,
  validationBudgetForVersion,
} from '../server/services/selector-recovery.ts'
import { sanitizeSelectorHealth } from '../server/services/selector-health.ts'
import { recordResultConflict } from '../server/services/result-conflicts.ts'

const backgroundSource = readFileSync(join(process.cwd(), 'extension/background.js'), 'utf8')

const CANONICAL_AUTOMOBILE_FIELDS = [
  { key: 'vehicleType', name: 'Tipo de veículo', ok: true },
  { key: 'year', name: 'Ano', ok: true },
  { key: 'make', name: 'Fabricante', ok: true },
  { key: 'model', name: 'Modelo', ok: true },
  { key: 'mileage', name: 'Quilometragem', ok: true },
  { key: 'price', name: 'Preço', ok: true },
  { key: 'transmission', name: 'Câmbio', ok: true },
  { key: 'fuelType', name: 'Combustível', ok: true },
  { key: 'bodyType', name: 'Carroceria', ok: true },
  { key: 'condition', name: 'Condição', ok: true },
  { key: 'exteriorColor', name: 'Cor externa', ok: true },
  { key: 'interiorColor', name: 'Cor interna', ok: true },
  { key: 'description', name: 'Descrição', ok: true },
  { key: 'location', name: 'Localização', ok: true },
  { key: 'photos', name: 'Fotos', ok: true },
]

function managedPollPayload({
  commandUid = 'cmd_nav_loop_0001',
  jobId = 10,
  accountId = 4,
  instanceId = 'instance_nav_0001',
  revision = 7,
  mode = 'full',
  commandPurpose = 'publish',
  withCommand = true,
} = {}) {
  return {
    managed: true,
    protocol: 3,
    decision: withCommand ? 'command_dispatched' : 'queue_empty',
    reason: withCommand ? 'Comando autorizado.' : 'Fila vazia.',
    centralPolicy: {
      schemaVersion: 1,
      enforcement: 'managed_guard',
      revision,
      enabled: true,
      profile: {
        accountId,
        desiredMode: mode,
        desiredAutomaticConsumption: true,
        serverPaused: false,
      },
    },
    ...(withCommand
      ? {
          command: {
            protocol: 3,
            commandUid,
            jobId,
            accountId,
            instanceId,
            policyRevision: revision,
            mode,
            commandPurpose,
            autoPublish: commandPurpose === 'draft_validation' ? false : mode === 'full',
            reservationToken: 'a'.repeat(32),
            expiresAt: new Date(Date.now() + 120_000).toISOString(),
          },
        }
      : { command: null }),
  }
}

function createExtensionHarness({
  initialStorage = {},
  clock = Date,
  initialTabs = [],
  buildFingerprint = 'fp-worker-20261206',
  readyAttempts = 8,
  readyPollMs = 5,
  onPoll,
  onAck,
  onStart,
  onTabCreate,
  onTabGet,
  onSendMessage,
  fireOnRemovedOnRemove = true,
} = {}) {
  const stored = {
    activeAccountId: 4,
    instanceId: 'instance_nav_0001',
    token: 'tok-nav-test-secret',
    refreshToken: 'ref-nav-test-secret',
    autoRun: true,
    autoRunManaged: true,
    centralManagedSeen: true,
    ...structuredClone(initialStorage),
  }
  const tabs = new Map()
  let nextTabId = 700
  for (const tab of initialTabs) {
    tabs.set(tab.id, { ...tab })
    if (tab.id >= nextTabId) nextTabId = tab.id + 1
  }
  const createdTabs = []
  const removedTabs = []
  const requests = []
  const listeners = { message: null, alarm: null, tabRemoved: null, tabUpdated: null }

  const chrome = {
    runtime: {
      lastError: null,
      getManifest: () => ({ version: '0.14.0' }),
      onInstalled: { addListener: () => {} },
      onStartup: { addListener: () => {} },
      onMessage: { addListener: (fn) => (listeners.message = fn) },
    },
    alarms: {
      get: (_name, cb) => cb?.(null),
      create: () => {},
      onAlarm: { addListener: (fn) => (listeners.alarm = fn) },
    },
    storage: {
      local: {
        get: (keys, cb) => {
          const list = Array.isArray(keys)
            ? keys
            : typeof keys === 'string'
              ? [keys]
              : Object.keys(stored)
          const result = {}
          for (const key of list) {
            if (Object.hasOwn(stored, key)) result[key] = structuredClone(stored[key])
          }
          if (cb) {
            cb(result)
            return
          }
          return Promise.resolve(result)
        },
        set: (values, cb) => {
          Object.assign(stored, structuredClone(values))
          if (cb) {
            cb()
            return
          }
          return Promise.resolve()
        },
        remove: (keys, cb) => {
          for (const key of Array.isArray(keys) ? keys : [keys]) delete stored[key]
          if (cb) {
            cb()
            return
          }
          return Promise.resolve()
        },
      },
    },
    tabs: {
      query: (_q, cb) => {
        const list = [...tabs.values()]
        if (cb) {
          cb(list)
          return
        }
        return Promise.resolve(list)
      },
      create: async ({ url, active }) => {
        onTabCreate?.()
        const tab = {
          id: ++nextTabId,
          url,
          active,
          status: 'complete',
          discarded: false,
        }
        tabs.set(tab.id, tab)
        createdTabs.push(tab.id)
        return tab
      },
      get: (tabId, cb) => {
        const tab = onTabGet ? onTabGet(tabId, tabs.get(tabId) || null, tabs) : tabs.get(tabId)
        chrome.runtime.lastError = tab ? null : { message: 'No tab with id' }
        if (cb) {
          cb(tab || undefined)
          chrome.runtime.lastError = null
          return
        }
        chrome.runtime.lastError = null
        return tab ? Promise.resolve(tab) : Promise.reject(new Error('No tab with id'))
      },
      remove: async (tabId) => {
        removedTabs.push(tabId)
        tabs.delete(tabId)
        if (fireOnRemovedOnRemove && listeners.tabRemoved) {
          listeners.tabRemoved(tabId)
        }
      },
      sendMessage: (tabId, message, arg3, arg4) => {
        const cb = typeof arg3 === 'function' ? arg3 : arg4
        if (onSendMessage) {
          const outcome = onSendMessage(tabId, message, { tabs, stored })
          if (outcome?.__noResponse) return
          if (outcome && outcome.__lastError) {
            chrome.runtime.lastError = { message: outcome.__lastError }
            cb?.(undefined)
            chrome.runtime.lastError = null
            return
          }
          chrome.runtime.lastError = null
          cb?.(outcome)
          return
        }
        chrome.runtime.lastError = null
        if (message.type === 'AUTOFLOW_MARKETPLACE_SESSION_STATUS') {
          cb?.({ ready: true, buildFingerprint })
          return
        }
        if (message.type === 'FILL_VEHICLE') {
          cb?.({ ok: true, accepted: true })
          return
        }
        cb?.({ ok: true })
      },
      onRemoved: { addListener: (fn) => (listeners.tabRemoved = fn) },
      onUpdated: { addListener: (fn) => (listeners.tabUpdated = fn) },
    },
  }

  const fetch = async (url, options = {}) => {
    const body = options.body ? JSON.parse(options.body) : null
    requests.push({ url: String(url), method: options.method || 'GET', body })
    if (String(url).includes('/extension/presence')) {
      return { ok: true, status: 200, json: async () => ({ ok: true }) }
    }
    if (String(url).includes('/extension/commands/poll')) {
      const payload = onPoll ? await onPoll(body, { stored, requests, tabs }) : managedPollPayload()
      return { ok: true, status: 200, json: async () => payload }
    }
    if (String(url).match(/\/extension\/commands\/[^/]+\/ack$/)) {
      const result = onAck
        ? await onAck(body, { stored, requests, tabs })
        : {
            ok: true,
            status: 200,
            body: {
              ok: true,
              deliveryState: body.status === 'accepted' ? 'acknowledged' : 'rejected',
            },
          }
      return {
        ok: result.ok !== false,
        status: result.status || 200,
        json: async () => result.body || { ok: true },
      }
    }
    if (String(url).match(/\/extension\/commands\/[^/]+\/start$/)) {
      if (onStart) {
        const result = await onStart(body, { stored, requests, tabs })
        if (result instanceof Error) throw result
        return {
          ok: result.ok !== false,
          status: result.status || 200,
          json: async () => result.body || {},
        }
      }
      const commandUid = String(url).split('/commands/')[1].split('/start')[0]
      return {
        ok: true,
        status: 200,
        json: async () => ({
          jobId: 10,
          accountId: body.accountId,
          commandUid,
          leaseToken: body.reservationToken,
          tabId: body.tabId,
          document: body.document,
          documentId: 'doc_nav_10',
          automation: { autoPublish: true },
          centralReservation: {
            protocol: 3,
            commandUid,
            revision: body.policyRevision,
            mode: 'full',
            autoPublish: true,
            triggerSource: 'orchestrator',
          },
        }),
      }
    }
    throw new Error(`Unexpected request: ${url}`)
  }

  const sandbox = {
    Date: clock,
    chrome,
    fetch,
    console: { ...console, info: () => {}, warn: () => {} },
    URL,
    AbortController,
    Response,
    setTimeout,
    clearTimeout,
    AUTOFLOW_EXTENSION_BUILD: {
      extensionVersion: '0.14.0',
      selectorConfigVersion: '2026.12.6',
      executionEngineVersion: '2026.12.2',
      evidenceContractVersion: '2026.12.2',
      buildFingerprint,
    },
    AUTOFLOW_SELECTOR_CONFIG: { version: '2026.12.6' },
    __AUTOFLOW_READY_ATTEMPTS: readyAttempts,
    __AUTOFLOW_READY_POLL_MS: readyPollMs,
  }
  sandbox.globalThis = sandbox
  vm.runInNewContext(backgroundSource, sandbox)

  const runQueue = () =>
    new Promise((resolve) => listeners.message({ type: 'AUTOFLOW_RUN_QUEUE' }, {}, resolve))
  const syncAutonomy = () =>
    new Promise((resolve) => listeners.message({ type: 'AUTOFLOW_SYNC_AUTONOMY' }, {}, resolve))
  const triggerAlarm = () => listeners.alarm({ name: 'autoflow-heartbeat' })
  const settle = (ms = 40) => new Promise((resolve) => setTimeout(resolve, ms))

  return {
    stored,
    tabs,
    createdTabs,
    removedTabs,
    requests,
    listeners,
    runQueue,
    syncAutonomy,
    triggerAlarm,
    settle,
  }
}

// ============================================================================
// PART 1: Extension navigation lifecycle & loop prevention (Scenarios 2-10, 12-ext, 14, 17-ext)
// ============================================================================

// Scenario 2: Page that loads slowly (tab.status === 'loading' -> 'complete') waits without closing/reloading;
// permanent loading hits page_load_timeout cleanly with no loop.
{
  let getCount = 0
  // Deterministic simulated poll time. Windows timers may be coarser than a 4 ms tick.
  const origin = Date.now()
  const slowLoad = createExtensionHarness({
    clock: class extends Date {
      static now() {
        return origin + getCount * 4
      }
    },
    readyAttempts: 10,
    readyPollMs: 4,
    onTabGet: (_tabId, tab) => {
      if (!tab) return null
      getCount += 1
      return { ...tab, status: getCount <= 4 ? 'loading' : 'complete' }
    },
  })
  await slowLoad.runQueue()
  assert.equal(slowLoad.createdTabs.length, 1, 'Slow page load must create exactly 1 tab')
  assert.equal(slowLoad.removedTabs.length, 0, 'Slow page load must not close the loading tab')
  assert.equal(
    slowLoad.requests.filter((r) => r.url.includes('/start')).length,
    1,
    'Slow page load should proceed to /start once status becomes complete',
  )
  assert.ok(getCount >= 5)
  assert.equal(slowLoad.stored.pendingJob?.jobId, 10)

  const stuckLoading = createExtensionHarness({
    readyAttempts: 4,
    readyPollMs: 4,
    onTabGet: (_tabId, tab) => (tab ? { ...tab, status: 'loading' } : null),
  })
  await stuckLoading.runQueue()
  assert.equal(stuckLoading.createdTabs.length, 1, 'Stuck loading tab must not loop-create tabs')
  assert.equal(stuckLoading.removedTabs.length, 0, 'Stuck loading tab must be preserved safely')
  assert.equal(stuckLoading.requests.filter((r) => r.url.includes('/start')).length, 0)
  const acks = stuckLoading.requests.filter((r) => r.url.includes('/ack'))
  assert.equal(acks.at(-1).body.status, 'rejected')
  assert.equal(acks.at(-1).body.reason, 'page_load_timeout')
  assert.equal(stuckLoading.stored.consumerDiagnostics.at(-1).code, 'page_load_timeout')
  assert.equal(stuckLoading.stored.activeCommandInit, undefined)
}

// Post-ACK browser failure: explicitly reject before /start, with no selector attempt.
{
  const h = createExtensionHarness({
    onPoll: () => managedPollPayload({ commandPurpose: 'draft_validation' }),
    onTabCreate: () => {
      throw new Error('Browser unavailable')
    },
  })
  await h.runQueue()
  assert.deepEqual(
    h.requests.filter((r) => r.url.endsWith('/ack')).map((r) => [r.body.status, r.body.reason]),
    [
      ['accepted', undefined],
      ['rejected', 'tab_create_failed'],
    ],
  )
  assert.ok(!h.requests.some((r) => r.url.endsWith('/start')))
  assert.equal(h.stored.localPauseReason.code, 'dispatch_failed')
  assert.equal(h.stored.pendingCommandStart, undefined)
}

// Scenario 3: Repeated tabs.onUpdated events cause zero reloads, zero duplicate tabs, zero extra starts.
{
  const h = createExtensionHarness()
  await h.runQueue()
  const tabId = h.createdTabs[0]
  for (let i = 0; i < 6; i++) {
    h.listeners.tabUpdated(tabId, {
      status: i % 2 === 0 ? 'loading' : 'complete',
      url: 'https://www.facebook.com/marketplace/create/vehicle',
    })
  }
  await h.settle()
  assert.equal(h.createdTabs.length, 1)
  assert.equal(h.requests.filter((r) => r.url.includes('/start')).length, 1)
}

// Scenario 4: Simultaneous alarms (autoflow-heartbeat) enforce mutual exclusion — 1 tab, 1 start.
{
  let pollCalls = 0
  const h = createExtensionHarness({
    onPoll: async () => {
      pollCalls += 1
      await new Promise((resolve) => setTimeout(resolve, 15))
      return managedPollPayload()
    },
  })
  h.triggerAlarm()
  h.triggerAlarm()
  h.triggerAlarm()
  await h.settle(120)
  assert.equal(pollCalls, 1, 'Concurrent alarms must coalesce into a single recovery pass')
  assert.equal(h.createdTabs.length, 1)
  assert.equal(h.requests.filter((r) => r.url.includes('/start')).length, 1)
}

// Scenario 5: Concurrent initialization (AUTOFLOW_SYNC_AUTONOMY + AUTOFLOW_RUN_QUEUE + alarm) -> 1 tab, 1 start.
{
  const h = createExtensionHarness({
    onPoll: async () => {
      await new Promise((resolve) => setTimeout(resolve, 15))
      return managedPollPayload()
    },
  })
  await Promise.all([h.syncAutonomy(), h.runQueue(), (h.triggerAlarm(), h.settle(100))])
  assert.equal(h.createdTabs.length, 1, 'Concurrent triggers must not duplicate tab creation')
  assert.equal(h.requests.filter((r) => r.url.includes('/start')).length, 1)
}

// Scenario 6: Content script unavailable -> stops cleanly with content_script_unavailable, no reload loop.
{
  const h = createExtensionHarness({
    readyAttempts: 3,
    readyPollMs: 4,
    onSendMessage: (_tabId, msg) => {
      if (msg.type === 'AUTOFLOW_MARKETPLACE_SESSION_STATUS') {
        return { __lastError: 'Receiving end does not exist.' }
      }
      return { ok: true }
    },
  })
  await h.runQueue()
  assert.equal(h.createdTabs.length, 1)
  assert.equal(h.removedTabs.length, 0, 'Preserves open tab instead of closing & looping')
  assert.equal(h.requests.filter((r) => r.url.includes('/start')).length, 0)
  const lastAck = h.requests.filter((r) => r.url.includes('/ack')).at(-1)
  assert.equal(lastAck.body.status, 'rejected')
  assert.equal(lastAck.body.reason, 'content_script_unavailable')
  const diag = h.stored.consumerDiagnostics.at(-1)
  assert.equal(diag.code, 'content_script_unavailable')
  assert.equal(diag.commandUid, 'cmd_nav_loop_0001')
  assert.equal(diag.abortReason, 'content_script_unavailable')
  assert.equal(h.stored.localPauseReason.code, 'dispatch_failed')
  assert.ok(Number.isFinite(h.stored.localPauseReason.at))
}

// Scenario 7: Outdated content script (buildFingerprint mismatch) -> rejects cleanly, no start, no loop.
{
  const h = createExtensionHarness({
    buildFingerprint: 'fp-worker-new-9999',
    onSendMessage: (_tabId, msg) => {
      if (msg.type === 'AUTOFLOW_MARKETPLACE_SESSION_STATUS') {
        return { ready: true, buildFingerprint: 'fp-stale-old-0001' }
      }
      return { ok: true }
    },
  })
  await h.runQueue()
  assert.equal(h.createdTabs.length, 1)
  assert.equal(h.removedTabs.length, 0)
  assert.equal(h.requests.filter((r) => r.url.includes('/start')).length, 0)
  const lastAck = h.requests.filter((r) => r.url.includes('/ack')).at(-1)
  assert.equal(lastAck.body.status, 'rejected')
  assert.equal(lastAck.body.reason, 'content_script_build_mismatch')
  const diag = h.stored.consumerDiagnostics.at(-1)
  assert.equal(diag.code, 'content_script_build_mismatch')
  assert.equal(diag.buildFingerprint, 'fp-worker-new-9999')
  assert.equal(diag.abortReason, 'content_script_build_mismatch')
}

// Scenario 8: Lost API response on /start -> preserves pendingCommandStart + tab, next tick recovers idempotently on same tab.
{
  let startCalls = 0
  const h = createExtensionHarness({
    onStart: (body) => {
      startCalls += 1
      if (startCalls === 1) return new Error('ECONNRESET')
      return {
        ok: true,
        status: 200,
        body: {
          jobId: 10,
          accountId: body.accountId,
          commandUid: 'cmd_nav_loop_0001',
          leaseToken: body.reservationToken,
          tabId: body.tabId,
          document: body.document,
          documentId: 'doc_nav_recovered',
          automation: { autoPublish: true },
          centralReservation: {
            protocol: 3,
            commandUid: 'cmd_nav_loop_0001',
            revision: body.policyRevision,
            mode: 'full',
            autoPublish: true,
            triggerSource: 'orchestrator',
          },
        },
      }
    },
  })
  await h.runQueue()
  assert.equal(h.createdTabs.length, 1)
  assert.equal(h.stored.pendingCommandStart?.tabId, h.createdTabs[0])
  await h.runQueue()
  assert.equal(
    h.createdTabs.length,
    1,
    'Recovery after lost /start must reuse exact tab without creating a second tab',
  )
  assert.equal(startCalls, 2)
  assert.equal(h.stored.pendingJob?.jobId, 10)
  assert.equal(h.stored.pendingCommandStart, undefined)
}

// An acknowledged command whose content script never invokes the callback must fail before start.
{
  const h = createExtensionHarness({
    readyAttempts: 50,
    readyPollMs: 10,
    onPoll: () => {
      const response = managedPollPayload()
      response.command.expiresAt = new Date(Date.now() + 180).toISOString()
      return response
    },
    onSendMessage: (_id, message) =>
      message.type === 'AUTOFLOW_MARKETPLACE_SESSION_STATUS' ? { __noResponse: true } : {},
  })
  const completed = await Promise.race([
    h.runQueue().then(() => true),
    h.settle(600).then(() => false),
  ])
  assert.equal(completed, true)
  assert.equal(
    h.requests.some((r) => r.url.endsWith('/start')),
    false,
  )
  assert.equal(h.stored.activeCommandInit, undefined)
  assert.equal(
    h.requests.filter((r) => r.url.endsWith('/ack')).at(-1).body.reason,
    'pre_start_command_expired',
  )
}

// The browser can reject tab creation after the server has acknowledged delivery.
{
  let attempts = 0
  const h = createExtensionHarness({
    onTabCreate: () => {
      if (++attempts === 1) throw new Error('browser refused tab creation')
    },
    onPoll: () =>
      managedPollPayload({
        commandUid: attempts ? 'cmd_nav_loop_0002' : 'cmd_nav_loop_0001',
      }),
  })
  await h.runQueue()
  assert.equal(
    h.requests.filter((r) => r.url.endsWith('/ack')).at(-1).body.reason,
    'tab_create_failed',
  )
  assert.equal(h.stored.activeCommandInit, undefined)
  assert.equal(
    h.requests.some((r) => r.url.endsWith('/start')),
    false,
  )
  await h.runQueue()
  assert.equal(h.createdTabs.length, 1)
  assert.equal(h.stored.pendingJob?.commandUid, 'cmd_nav_loop_0002')
}

// Scenario 9: Service worker suspension with persisted activeCommandInit + open tab -> reuses tab without reload/recreate.
{
  const existingTabId = 888
  const h = createExtensionHarness({
    initialTabs: [
      {
        id: existingTabId,
        url: 'https://www.facebook.com/marketplace/create/vehicle',
        status: 'complete',
        discarded: false,
      },
    ],
    initialStorage: {
      activeCommandInit: {
        commandUid: 'cmd_nav_loop_0001',
        jobId: 10,
        accountId: 4,
        instanceId: 'instance_nav_0001',
        tabId: existingTabId,
        attempts: 1,
        startedAt: Date.now() - 5_000,
        updatedAt: Date.now() - 5_000,
        previousStage: 'command_acked',
        executionStage: 'tab_created',
        buildFingerprint: 'fp-worker-20261206',
      },
    },
  })
  await h.runQueue()
  assert.equal(
    h.createdTabs.length,
    0,
    'Cold worker wake with open tab for activeCommandInit must reuse tab instead of creating a new one',
  )
  const startReq = h.requests.find((r) => r.url.includes('/start'))
  assert.equal(startReq.body.tabId, existingTabId)
  assert.equal(h.stored.navigationTelemetry.at(-1).navReason, 'tab_reused')
  assert.equal(h.stored.pendingJob?.tabId, existingTabId)
  assert.equal(h.stored.activeCommandInit, undefined)
}

// Scenario 10: Unexpected tab closure mid-init AND programmatic tab removal on /start 409 -> ZERO loop!
{
  let pollCount = 0
  const unexpectedClose = createExtensionHarness({
    readyAttempts: 5,
    readyPollMs: 4,
    onPoll: () => {
      pollCount += 1
      return managedPollPayload()
    },
    onTabGet: () => null, // tab closed unexpectedly immediately after creation
  })
  await unexpectedClose.runQueue()
  await unexpectedClose.settle()
  assert.equal(pollCount, 1)
  assert.equal(unexpectedClose.createdTabs.length, 1)
  const ack = unexpectedClose.requests.filter((r) => r.url.includes('/ack')).at(-1)
  assert.equal(ack.body.status, 'rejected')
  assert.equal(ack.body.reason, 'tab_closed')
  assert.equal(unexpectedClose.stored.consumerDiagnostics.at(-1).code, 'command_init_aborted')

  // Programmatic close after /start 409 must NEVER trigger tabs.onRemoved -> consumeQueue() loop!
  let start409Polls = 0
  const start409 = createExtensionHarness({
    fireOnRemovedOnRemove: true,
    onPoll: () => {
      start409Polls += 1
      return managedPollPayload()
    },
    onStart: () => ({
      ok: false,
      status: 409,
      body: { error: 'Bloqueado', centralBlock: 'unresolved_work', commandRevoked: true },
    }),
  })
  await start409.runQueue()
  await start409.settle(80)
  assert.equal(
    start409Polls,
    1,
    'Programmatic tab closure after /start 409 must NEVER trigger tabs.onRemoved -> consumeQueue() loop',
  )
  assert.equal(start409.createdTabs.length, 1)
  assert.equal(start409.removedTabs.length, 1)
}

// Scenario 12 (extension side): Command redelivered beyond MAX_COMMAND_INIT_ATTEMPTS (3) -> aborts safely, preserves tab, rejects ack.
{
  const h = createExtensionHarness({
    initialTabs: [
      {
        id: 901,
        url: 'https://www.facebook.com/marketplace/create/vehicle',
        status: 'complete',
        discarded: false,
      },
    ],
    initialStorage: {
      activeCommandInit: {
        commandUid: 'cmd_nav_loop_0001',
        jobId: 10,
        accountId: 4,
        instanceId: 'instance_nav_0001',
        tabId: 901,
        attempts: 3,
        startedAt: Date.now() - 12_000,
        updatedAt: Date.now() - 2_000,
        previousStage: 'tab_reused',
        executionStage: 'tab_reused',
        buildFingerprint: 'fp-worker-20261206',
      },
    },
  })
  await h.runQueue()
  assert.equal(h.createdTabs.length, 0)
  assert.equal(h.removedTabs.length, 0, 'Open draft tab must be preserved on init abort')
  assert.equal(h.requests.filter((r) => r.url.includes('/start')).length, 0)
  const ack = h.requests.filter((r) => r.url.includes('/ack')).at(-1)
  assert.equal(ack.body.status, 'rejected')
  assert.equal(ack.body.reason, 'init_attempts_exhausted')
  assert.equal(h.stored.consumerDiagnostics.at(-1).code, 'init_attempts_exhausted')
}

// Scenario 14: Persistent navigation loop (3 navigations within 60s window) -> circuit breaker trips BEFORE creating tab,
// logs full non-sensitive telemetry and ZERO secrets/tokens.
{
  const now = Date.now()
  const h = createExtensionHarness({
    initialStorage: {
      navigationWindow: [
        { at: now - 25_000, accountId: 4, commandUid: 'cmd_nav_loop_0001', jobId: 10 },
        { at: now - 15_000, accountId: 4, commandUid: 'cmd_nav_loop_0001', jobId: 10 },
        { at: now - 5_000, accountId: 4, commandUid: 'cmd_nav_loop_0001', jobId: 10 },
      ],
    },
  })
  await h.runQueue()
  assert.equal(h.createdTabs.length, 0, 'Loop breaker must abort BEFORE opening another tab')
  assert.equal(h.requests.filter((r) => r.url.includes('/start')).length, 0)
  const lastAck = h.requests.filter((r) => r.url.includes('/ack')).at(-1)
  assert.equal(lastAck.body.status, 'rejected')
  assert.equal(lastAck.body.reason, 'navigation_loop_detected')
  const telemetry = h.stored.navigationTelemetry.at(-1)
  assert.equal(telemetry.commandUid, 'cmd_nav_loop_0001')
  assert.equal(telemetry.navReason, 'command_init_tab')
  assert.equal(telemetry.component, 'background.consumeManagedCommand')
  assert.equal(telemetry.attempts, 4)
  assert.equal(telemetry.executionStage, 'init_aborted')
  assert.equal(telemetry.buildFingerprint, 'fp-worker-20261206')
  assert.equal(telemetry.abortReason, 'navigation_loop_detected')
  assert.ok(Number.isSafeInteger(telemetry.elapsedMs) && telemetry.elapsedMs >= 0)
  const serializedTelemetry = JSON.stringify({
    telemetry: h.stored.navigationTelemetry,
    diagnostics: h.stored.consumerDiagnostics,
  })
  assert.ok(
    !serializedTelemetry.includes('tok-nav-test-secret') &&
      !serializedTelemetry.includes('ref-nav-test-secret'),
    'Navigation telemetry and diagnostics must NEVER contain tokens or credentials',
  )
}

// Scenario 17 (extension side): Legacy dispatch_failed without timestamp backfills once & recovers after backoff ONLY with no open work;
// manual/emergency/conflict/legacy_unknown pauses are NEVER cleared.
{
  // 17a. Legacy dispatch_failed without `at` and NO open work -> first tick backfills `at` and stays paused
  const maeLegacy = createExtensionHarness({
    initialStorage: {
      autoRun: false,
      autoRunManuallyPaused: true,
      localPauseReason: { accountId: 4, code: 'dispatch_failed' },
    },
    onPoll: () => managedPollPayload({ withCommand: false }),
  })
  await maeLegacy.runQueue()
  assert.equal(maeLegacy.stored.autoRunManuallyPaused, true, 'Must wait backoff after backfill')
  assert.equal(maeLegacy.stored.localPauseReason.legacyBackfilled, true)
  assert.ok(Number.isFinite(maeLegacy.stored.localPauseReason.at))

  // 17b. After backoff elapses (no open work) -> auto-recovers cleanly
  maeLegacy.stored.localPauseReason.at = Date.now() - 3 * 60 * 1000
  await maeLegacy.runQueue()
  assert.equal(maeLegacy.stored.autoRunManuallyPaused, false)
  assert.equal(maeLegacy.stored.localPauseReason, null)
  assert.equal(maeLegacy.stored.dispatchFailedRecoveryCount, 1)
  assert.ok(
    maeLegacy.stored.consumerDiagnostics.some((d) => d.code === 'dispatch_failed_auto_recovered'),
  )

  // 17c. Legacy dispatch_failed WITH open work (pendingJob) -> NEVER backfilled or cleared
  const maeOpenWork = createExtensionHarness({
    initialStorage: {
      autoRun: false,
      autoRunManuallyPaused: true,
      localPauseReason: { accountId: 4, code: 'dispatch_failed' },
      pendingJob: { jobId: 99, leaseToken: 'lease_open_work' },
    },
  })
  await maeOpenWork.runQueue()
  assert.equal(maeOpenWork.stored.autoRunManuallyPaused, true)
  assert.equal(maeOpenWork.stored.localPauseReason.at, undefined)

  // 17d. Manual operator_pause, emergency_pause, result_conflict, and unknown legacy pause -> NEVER cleared
  for (const pauseObj of [
    {
      accountId: 4,
      code: 'operator_pause',
      pauseId: 'pause_manual_0001',
      at: Date.now() - 600_000,
    },
    {
      accountId: 4,
      code: 'emergency_pause',
      pauseId: 'pause_emerg_0001',
      at: Date.now() - 600_000,
    },
    { accountId: 4, code: 'result_conflict', at: Date.now() - 600_000 },
    { accountId: 4, code: 'facebook_not_ready', at: Date.now() - 600_000 },
    null,
  ]) {
    const protectedPause = createExtensionHarness({
      initialStorage: {
        autoRun: false,
        autoRunManuallyPaused: true,
        localPauseReason: pauseObj,
      },
    })
    await protectedPause.runQueue()
    assert.equal(
      protectedPause.stored.autoRunManuallyPaused,
      true,
      `Protected pause ${pauseObj?.code || 'legacy_unknown'} must NEVER be cleared automatically`,
    )
    assert.equal(protectedPause.requests.filter((r) => r.url.includes('/poll')).length, 0)
  }
}

console.log(
  '✓ Part 1 (Scenarios 2-10, 12-ext, 14, 17-ext): Extension navigation idempotency, tab reuse, loop breaker & pause safety verified.',
)

// ============================================================================
// PART 2: Validation #19 contradiction & Pai legacy validation attribution (Scenarios 15 & 16 unit)
// ============================================================================

// Scenario 15: Validation #19 — 15/15 fields + groupsStageRecognized=true, but incomplete/missing group selection
{
  const expectedGroups = [
    'Grupo Carros BH | https://www.facebook.com/groups/carros-bh-1',
    'Grupo Seminovos MG | https://www.facebook.com/groups/seminovos-mg-2',
  ]
  const baseHealth = sanitizeSelectorHealth(
    {
      configVersion: '2026.12.6',
      pageLocale: 'pt-BR',
      criticalTotal: CANONICAL_AUTOMOBILE_FIELDS.length,
      missingCount: 0,
      successRate: 1,
      missingFields: [],
      severe: false,
    },
    [],
  )
  const baseReport = (advanced = true, selectedGroups = [expectedGroups[0]]) => ({
    selectorConfigVersion: '2026.12.6',
    executionEngineVersion: '2026.12.2',
    evidenceContractVersion: '2026.12.2',
    filledCount: CANONICAL_AUTOMOBILE_FIELDS.length,
    totalCount: CANONICAL_AUTOMOBILE_FIELDS.length,
    imageCount: 6,
    fields: CANONICAL_AUTOMOBILE_FIELDS.map((item) => ({ ...item })),
    selectedGroups,
    missing: [],
    notFoundFields: [],
    flowIssues: [],
    advanced,
    published: false,
    publishAttempted: false,
    layoutDriftSuspected: false,
    diagnostics: [
      {
        code: 'location_checked',
        controlFound: true,
        matched: true,
        locationInvalid: false,
        locationNativeValid: 1,
        locationProofState: 2,
        locationGeoKind: 1,
        locationMatchMode: 1,
      },
    ],
  })
  const baseEvidence = {
    fieldsConfirmed: 15,
    fieldsTotal: 15,
    locationOk: true,
    optionsOk: true,
    dependenciesOk: true,
    photosOk: true,
    nativeFormValid: true,
    formInvalidCount: 0,
    locationEvidence: {
      controlFound: true,
      matched: true,
      invalid: false,
      listOpen: false,
      listBusy: false,
      nativeValid: true,
      proofState: 2,
      geoKind: 1,
      matchMode: 1,
    },
    photoEvidence: {
      expectedCount: 6,
      selectedCount: 6,
      acceptedCount: 6,
      cumulativeSelectedCount: 6,
      cumulativeAcceptedCount: 6,
      currentInputFileCount: 1,
      completedImageCount: 6,
      pendingImageCount: 0,
      inputFound: true,
      verified: true,
      uploadCompleted: true,
    },
  }

  const partialGroupsVerdict = evaluateDraftValidationReport(
    baseReport(true, [expectedGroups[0]]),
    baseHealth,
    {
      ...baseEvidence,
      groupsStageRecognized: true,
      groupsSelectionComplete: false,
      groupsExpected: 2,
      groupsConfirmed: 1,
      groupsUnavailable: [expectedGroups[1]],
      audienceStage: {
        state: 'audience_ready',
        stable: true,
        controlsConfirmed: true,
        urlMatched: 1,
        stabilityObservations: 3,
        hasGroupControls: 1,
      },
      groupOutcomes: [
        {
          expected: expectedGroups[0],
          expectedGroupId: 'carros-bh-1',
          observedGroupId: 'carros-bh-1',
          observedName: 'Grupo Carros BH',
          status: 'confirmed',
          identityMatched: true,
          availability: 'selected',
          permission: 'allowed',
        },
        {
          expected: expectedGroups[1],
          expectedGroupId: 'seminovos-mg-2',
          observedGroupId: '',
          observedName: '',
          status: 'unavailable',
          identityMatched: false,
          availability: 'not_found',
        },
      ],
    },
    {
      expectedPhotoCount: 6,
      authorizedGroupTargets: expectedGroups,
      commandPurpose: 'draft_validation',
      vehicleType: 'Car/truck',
    },
  )
  assert.equal(partialGroupsVerdict.passed, false)
  assert.equal(
    partialGroupsVerdict.groupsStageRecognized,
    true,
    'groupsStageRecognized must remain true when the audience/groups stage WAS recognized',
  )
  assert.equal(
    partialGroupsVerdict.groupsSelectionConfirmed,
    false,
    'groupsSelectionConfirmed must be false when group selection is incomplete',
  )
  assert.match(
    partialGroupsVerdict.failureReason,
    /Etapa de grupos reconhecida, mas seleção de grupos incompleta/i,
  )
  assert.doesNotMatch(
    partialGroupsVerdict.failureReason,
    /não foi positivamente reconhecida/i,
    'Must NEVER contradict groupsStageRecognized=true by claiming the stage was not recognized',
  )

  // Missing authorized groups configured while stage WAS recognized
  const noGroupsConfiguredVerdict = evaluateDraftValidationReport(
    baseReport(true, []),
    baseHealth,
    {
      ...baseEvidence,
      groupsStageRecognized: true,
      groupsSelectionComplete: false,
      groupsExpected: 0,
      groupsConfirmed: 0,
      groupsUnavailable: [],
      audienceStage: {
        state: 'audience_ready',
        stable: true,
        controlsConfirmed: true,
        urlMatched: 1,
        stabilityObservations: 3,
        hasGroupControls: 1,
      },
      groupOutcomes: [],
    },
    {
      expectedPhotoCount: 6,
      authorizedGroupTargets: [],
      commandPurpose: 'draft_validation',
      vehicleType: 'Car/truck',
    },
  )
  assert.equal(noGroupsConfiguredVerdict.passed, false)
  assert.equal(noGroupsConfiguredVerdict.groupsStageRecognized, true)
  assert.equal(noGroupsConfiguredVerdict.groupsSelectionConfirmed, false)
  assert.match(
    noGroupsConfiguredVerdict.failureReason,
    /Etapa de grupos reconhecida, mas nenhum grupo autorizado foi configurado/i,
  )

  // Stage genuinely NOT recognized -> groupsStageRecognized=false & accurate stage message
  const stageNotRecognizedVerdict = evaluateDraftValidationReport(
    baseReport(false, []),
    baseHealth,
    {
      ...baseEvidence,
      groupsStageRecognized: false,
      groupsSelectionComplete: false,
      groupsExpected: 2,
      groupsConfirmed: 0,
      groupsUnavailable: [],
      audienceStage: {
        state: 'details_stuck',
        stable: false,
        controlsConfirmed: false,
        urlMatched: 0,
        stabilityObservations: 0,
      },
      groupOutcomes: [],
    },
    {
      expectedPhotoCount: 6,
      authorizedGroupTargets: expectedGroups,
      commandPurpose: 'draft_validation',
      vehicleType: 'Car/truck',
    },
  )
  assert.equal(stageNotRecognizedVerdict.passed, false)
  assert.equal(stageNotRecognizedVerdict.groupsStageRecognized, false)
  assert.equal(stageNotRecognizedVerdict.groupsSelectionConfirmed, false)
  assert.match(stageNotRecognizedVerdict.failureReason, /não foi positivamente reconhecida/i)
}

// Scenario 16 (unit): Pai pre-v45 legacy failed validations (budget_key='') must NOT block new fingerprinted build!
{
  const db = new DatabaseSync(':memory:')
  initializeBaseSchema(db)
  applyMigrations(db)
  const orgId = Number(
    db.prepare(`INSERT INTO organizations (name) VALUES ('NavOrg')`).run().lastInsertRowid,
  )
  const userId = Number(
    db
      .prepare(
        `INSERT INTO users (organization_id, name, email, password_hash, role)
         VALUES (?, 'Admin', 'admin@nav.local', 'hash', 'admin')`,
      )
      .run(orgId).lastInsertRowid,
  )
  const paiId = Number(
    db
      .prepare(
        `INSERT INTO social_accounts (organization_id, user_id, label, platform, status, automation_paused, automation_pause_source, automation_pause_selector_version)
         VALUES (?, ?, 'Pai', 'facebook', 'connected', 1, 'selector_circuit_breaker', '2026.12.1')`,
      )
      .run(orgId, userId).lastInsertRowid,
  )
  const vehicleId = Number(
    db
      .prepare(
        `INSERT INTO vehicles (organization_id, year, make, model, price, km, vehicle_type)
         VALUES (?, 2023, 'Fiat', 'Argo', 65000, 28000, 'Carro/picape')`,
      )
      .run(orgId).lastInsertRowid,
  )
  const jobId = Number(
    db
      .prepare(
        `INSERT INTO publication_jobs (organization_id, vehicle_id, social_account_id, status)
         VALUES (?, ?, ?, 'awaiting_confirmation')`,
      )
      .run(orgId, vehicleId, paiId).lastInsertRowid,
  )
  // Seed 2 pre-v45 legacy failures with budget_key='' and loaded_selector_version='2026.12.6'
  for (let i = 1; i <= 2; i++) {
    db.prepare(
      `INSERT INTO selector_recovery_validations (
        organization_id, social_account_id, publication_job_id, command_uid,
        previous_selector_version, loaded_selector_version, status, budget_key
      ) VALUES (?, ?, ?, ?, '2026.12.1', '2026.12.6', 'failed', '')`,
    ).run(orgId, paiId, jobId, `legacy_pai_cmd_${i}`)
  }
  const newBuildKey = functionalBuildBudgetKey({
    selectorConfigVersion: '2026.12.6',
    executionEngineVersion: '2026.12.2',
    evidenceContractVersion: '2026.12.2',
    buildFingerprint: 'a602519ac4408bcb',
  })
  const modernBudget = validationBudgetForVersion(
    db,
    orgId,
    paiId,
    '2026.12.6',
    Date.now(),
    newBuildKey,
  )
  assert.equal(
    modernBudget.attempts,
    0,
    'Legacy budget_key="" rows must NOT be attributed to a new fingerprinted functional build',
  )
  assert.equal(modernBudget.exhausted, false)

  // Legacy unfingerprinted executor MUST still see the 2 legacy failures
  const legacyBudget = validationBudgetForVersion(db, orgId, paiId, '2026.12.6', Date.now(), '')
  assert.equal(legacyBudget.attempts, 2)
  assert.equal(legacyBudget.exhausted, true)
  const record = db.prepare(`INSERT INTO selector_recovery_validations(
    organization_id,social_account_id,publication_job_id,command_uid,loaded_selector_version,
    status,budget_key,failure_domain,failure_reason,build_fingerprint
  ) VALUES(?,?,?,?,'2026.12.6',?,?,?,?,'a602519ac4408bcb')`)
  const prefix = '2026.12.6|e:2026.12.2|c:2026.12.2|h:abcd:beef:'
  record.run(orgId, paiId, jobId, 'failed_form', 'failed', prefix + '1111', 'selectors', 'partial')
  record.run(
    orgId,
    paiId,
    jobId,
    'failed_dispatch',
    'aborted',
    prefix + '1111',
    'selectors',
    'pre_start_command_expired',
  )
  record.run(
    orgId,
    paiId,
    jobId,
    'failed_audience_init',
    'aborted',
    'audience:fixed',
    'background_dispatch',
    'tab_create_failed',
  )
  const afterFix = validationBudgetForVersion(
    db,
    orgId,
    paiId,
    '2026.12.6',
    Date.now(),
    prefix + '2222',
    jobId,
  )
  assert.equal(afterFix.attempts, 1)
  assert.equal(afterFix.preStartAborts, 0)
  const audienceBudget = (fp) =>
    validationBudgetForVersion(
      db,
      orgId,
      paiId,
      '2026.12.6',
      Date.now(),
      'audience:fixed',
      jobId,
      fp,
    )
  assert.equal(audienceBudget('a602519ac4408bcb').preStartAborts, 1)
  assert.equal(audienceBudget('bb02519ac4408bcb').preStartAborts, 0)
  db.close()
}

console.log(
  '✓ Part 2 (Scenarios 15 & 16 unit): Validation #19 stage/selection decoupling & Pai legacy budget isolation verified.',
)

// ============================================================================
// PART 3: Full Server + Orchestrator + Guard + DB Integration (Scenarios 1, 11, 12-srv, 13, 16-e2e, 17-srv, 18)
// ============================================================================

const srv = await startTestServer()
let db
try {
  const loginRes = await fetch(`${srv.base}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: srv.email, password: srv.password }),
  })
  assert.equal(loginRes.status, 200)
  const admin = await loginRes.json()
  const call = createApiClient(srv.base, admin.token)
  const api = {
    get: (p) => call(p.replace(/^\/api/, '')),
    post: (p, body) =>
      call(p.replace(/^\/api/, ''), { method: 'POST', body: JSON.stringify(body) }),
    patch: (p, body) =>
      call(p.replace(/^\/api/, ''), { method: 'PATCH', body: JSON.stringify(body) }),
    rawPost: async (p, body) => {
      const res = await fetch(`${srv.base}${p.replace(/^\/api/, '')}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${admin.token}`,
        },
        body: JSON.stringify(body),
      })
      return { status: res.status, body: await res.json().catch(() => ({})) }
    },
  }

  const expectedBuild = getExpectedExtensionBuildIdentity()
  const buildFields = {
    extensionVersion: expectedBuild.extensionVersion,
    selectorConfigVersion: expectedBuild.selectorConfigVersion,
    executionEngineVersion: expectedBuild.executionEngineVersion,
    evidenceContractVersion: expectedBuild.evidenceContractVersion,
    buildFingerprint: expectedBuild.buildFingerprint,
    buildCommit: expectedBuild.buildCommit,
    componentHashes: expectedBuild.componentHashes,
  }

  db = new DatabaseSync(join(srv.dataDir, 'autoflow.db'))
  registerSqliteFunctions(db)
  const orgId = admin.user.organizationId

  const mkAccount = (label, browserProfile) =>
    api.post('/api/social-accounts', { userId: admin.user.id, label, browserProfile })
  const daniel = await mkAccount('Daniel', 'Profile 1')
  const pai = await mkAccount('Pai', 'Profile 2')
  const mae = await mkAccount('Mãe', 'Profile 3')

  const danielId = daniel.id
  const paiId = pai.id
  const maeId = mae.id

  // Seed active marketplace groups for validation
  for (let i = 1; i <= 2; i++) {
    db.prepare(
      `INSERT INTO marketplace_groups (organization_id, name, url, group_key, active, priority)
       VALUES (?, ?, ?, ?, 1, ?)`,
    ).run(
      orgId,
      `Grupo AutoFlow Nav ${i}`,
      `https://www.facebook.com/groups/autoflow-nav-${i}`,
      `autoflow-nav-${i}`,
      i,
    )
  }

  // Ensure zero execution interval & high daily limit for deterministic tests
  db.prepare(
    `UPDATE organization_settings
     SET autopilot_enabled=0, auto_publish=0, daily_limit=20, execution_interval_minutes=0
     WHERE organization_id=?`,
  ).run(orgId)

  let seedCounter = 1
  const createReadyVehicle = async (model) => {
    const seed = seedCounter++
    const v = await api.post('/api/vehicles', {
      year: 2023,
      make: 'Fiat',
      model,
      trim: 'Drive',
      price: 68000 + seed * 100,
      km: 22000 + seed,
      vehicleType: 'Carro/picape',
      transmission: 'Automático',
      fuelType: 'Flex',
      bodyType: 'SUV',
      condition: 'Excelente',
      exteriorColor: 'Preto',
      interiorColor: 'Preto',
      location: 'Criciúma - SC',
      description: `Veículo ${model} #${seed} revisado para teste operacional.`,
      status: 'Pronto',
    })
    const photo = await api.post(`/api/vehicles/${v.id}/images`, {
      name: `${model.toLowerCase()}_${seed}.jpg`,
      mimeType: 'image/jpeg',
      dataBase64: jpegBase64(`nav-photo-${seed}`),
    })
    assert.ok(photo.id)
    const curation = await api.get(`/api/vehicles/${v.id}/photos/curation`)
    await api.post(`/api/vehicles/${v.id}/photos/selection`, {
      photoIds: curation.recommendation.slice(0, 1),
      fingerprint: curation.fingerprint,
    })
    return v.id
  }

  const vehicle5Id = await createReadyVehicle('Argo')
  const vehicle10Id = await createReadyVehicle('Pulse')
  const vehiclePaiId = await createReadyVehicle('Cronos')
  const vehicleMaeId = await createReadyVehicle('Strada')

  // Activate Central Autonomy & set Daniel, Pai, Mãe to full (with Mãe server-paused later)
  let policy = await api.get('/api/operations/autonomy')
  const sendPresence = (accountId, instanceId, revision) =>
    api.post('/api/extension/presence', {
      accountId,
      autoRun: false,
      ...buildFields,
      autonomySync: {
        protocol: 3,
        instanceId,
        receivedRevision: revision,
        localPause: 'none',
      },
      facebookSession: { ready: true, reason: '' },
    })
  await sendPresence(danielId, 'inst_daniel_nav_01', policy.revision)
  await sendPresence(paiId, 'inst_pai_nav_0001', policy.revision)
  await sendPresence(maeId, 'inst_mae_nav_0001', policy.revision)
  policy = await api.post('/api/operations/autonomy/activate', {
    expectedRevision: policy.revision,
    confirm: 'activate_managed_stopped',
  })
  policy = await api.patch('/api/operations/autonomy', {
    expectedRevision: policy.revision,
    enabled: true,
    profiles: [
      { accountId: danielId, mode: 'full' },
      { accountId: paiId, mode: 'full' },
      { accountId: maeId, mode: 'full' },
    ],
  })
  const rev = policy.revision

  // Daniel: Job #5 isolated_exhausted (retry_count=3/3, no publish attempt, no conflict) + Job #10 pending
  const danielJob5Id = Number(
    db
      .prepare(
        `INSERT INTO publication_jobs (
          organization_id, vehicle_id, social_account_id, status, recovery_state, recovery_attempts,
          retry_count, max_retries, error_code, fill_report
        ) VALUES (?, ?, ?, 'awaiting_confirmation', 'isolated_exhausted', 3, 3, 3, 'location_unavailable', ?)`,
      )
      .run(
        orgId,
        vehicle5Id,
        danielId,
        JSON.stringify({
          published: false,
          publishAttempted: false,
          advanced: false,
          filledCount: 14,
          totalCount: 15,
        }),
      ).lastInsertRowid,
  )
  const danielJob10Id = Number(
    db
      .prepare(
        `INSERT INTO publication_jobs (
          organization_id, vehicle_id, social_account_id, status
        ) VALUES (?, ?, ?, 'pending')`,
      )
      .run(orgId, vehicle10Id, danielId).lastInsertRowid,
  )

  const pollAs = (accountId, instanceId, extra = {}) =>
    api.post('/api/extension/commands/poll', {
      accountId,
      instanceId,
      protocol: 3,
      receivedRevision: rev,
      localPause: 'none',
      autoRun: true,
      facebookSession: { ready: true, reason: '' },
      hasPendingWork: false,
      hasUnresolvedResults: false,
      quarantinedJobIds: [],
      autonomyApplication: { instanceId, revision: rev, running: true },
      ...buildFields,
      ...extra,
    })

  // Scenario 1: Daniel Job #5 isolated_exhausted + Job #10 pending -> poll dispatches Job #10,
  // ack accepts, and /start SUCCEEDS (200) instead of 409 unresolved_work!
  {
    const instanceId = 'inst_daniel_nav_01'
    const poll = await pollAs(danielId, instanceId)
    assert.equal(poll.decision, 'dispatched')
    assert.equal(poll.command.jobId, danielJob10Id)
    const ack = await api.post(`/api/extension/commands/${poll.command.commandUid}/ack`, {
      accountId: danielId,
      instanceId,
      status: 'accepted',
      policyRevision: rev,
      ...buildFields,
    })
    assert.equal(ack.deliveryState, 'acknowledged')
    const started = await api.post(`/api/extension/commands/${poll.command.commandUid}/start`, {
      accountId: danielId,
      instanceId,
      tabId: 510,
      document: '/marketplace/create/vehicle',
      reservationToken: poll.command.reservationToken,
      policyRevision: rev,
      ...buildFields,
    })
    assert.equal(
      started.jobId,
      danielJob10Id,
      'Daniel Job #10 /start MUST succeed when Job #5 is safely isolated_exhausted',
    )
    assert.equal(started.centralReservation.commandUid, poll.command.commandUid)

    // Cleanly reset Job #10 back to pending for subsequent scenario tests
    db.prepare(
      `UPDATE publication_jobs SET status='pending', lease_token=NULL, lease_expires_at=NULL WHERE id=?`,
    ).run(danielJob10Id)
    db.prepare(
      `UPDATE central_execution_commands SET delivery_state='completed', completed_at=CURRENT_TIMESTAMP WHERE command_uid=?`,
    ).run(poll.command.commandUid)
  }

  // Scenario 1b & 18: Uncertain publication OR open conflict OR same vehicle on isolated Job #5 ->
  // centralReservationGuard REJECTS /start with 409 unresolved_work AND revokes command (NO stranded acknowledged)!
  {
    const instanceId = 'inst_daniel_nav_02'
    const poll = await pollAs(danielId, instanceId)
    assert.equal(poll.command.jobId, danielJob10Id)
    await api.post(`/api/extension/commands/${poll.command.commandUid}/ack`, {
      accountId: danielId,
      instanceId,
      status: 'accepted',
      policyRevision: rev,
      ...buildFields,
    })
    db.prepare(`UPDATE publication_jobs SET publish_attempt_at=CURRENT_TIMESTAMP WHERE id=?`).run(
      danielJob5Id,
    )
    const rejected = await api.rawPost(`/api/extension/commands/${poll.command.commandUid}/start`, {
      accountId: danielId,
      instanceId,
      tabId: 511,
      document: '/marketplace/create/vehicle',
      reservationToken: poll.command.reservationToken,
      policyRevision: rev,
      ...buildFields,
    })
    assert.equal(rejected.status, 409, 'Uncertain publication on Job #5 must block /start with 409')
    assert.equal(rejected.body.centralBlock, 'unresolved_work')
    assert.equal(
      rejected.body.commandRevoked,
      true,
      'Terminal /start 409 must revoke command so it is never stranded in acknowledged',
    )
    const cmdRow = db
      .prepare(
        `SELECT delivery_state, decision_reason FROM central_execution_commands WHERE command_uid=?`,
      )
      .get(poll.command.commandUid)
    assert.equal(cmdRow.delivery_state, 'revoked')
    assert.equal(cmdRow.decision_reason, 'unresolved_work')

    // Restore publish_attempt_at=NULL and verify open conflict also blocks /start
    db.prepare(`UPDATE publication_jobs SET publish_attempt_at=NULL WHERE id=?`).run(danielJob5Id)
    const poll2 = await pollAs(danielId, instanceId)
    await api.post(`/api/extension/commands/${poll2.command.commandUid}/ack`, {
      accountId: danielId,
      instanceId,
      status: 'accepted',
      policyRevision: rev,
      ...buildFields,
    })
    const conflictId = recordResultConflict(
      db,
      orgId,
      danielJob5Id,
      danielId,
      'awaiting_confirmation',
      'lease_mismatch',
      'stale_lease_token',
      {
        tabId: 512,
        document: '/marketplace/create/vehicle',
        documentId: 'doc_conf_512',
        published: false,
        publishAttempted: false,
      },
    )
    const rejectedConflict = await api.rawPost(
      `/api/extension/commands/${poll2.command.commandUid}/start`,
      {
        accountId: danielId,
        instanceId,
        tabId: 512,
        document: '/marketplace/create/vehicle',
        reservationToken: poll2.command.reservationToken,
        policyRevision: rev,
        ...buildFields,
      },
    )
    assert.equal(rejectedConflict.status, 409, 'Open result conflict on Job #5 must block /start')
    assert.equal(rejectedConflict.body.commandRevoked, true)
    db.prepare(
      `INSERT INTO publication_job_events (organization_id, publication_job_id, event_type, details)
       VALUES (?, ?, 'fill_result_conflict_resolved', ?)`,
    ).run(orgId, danielJob5Id, JSON.stringify({ conflictId }))

    // Same-vehicle check: a pending job for vehicle5Id must NOT bypass isolated Job #5 for vehicle5Id
    const sameVehicleJobId = Number(
      db
        .prepare(
          `INSERT INTO publication_jobs (organization_id, vehicle_id, social_account_id, status)
           VALUES (?, ?, ?, 'pending')`,
        )
        .run(orgId, vehicle5Id, danielId).lastInsertRowid,
    )
    db.prepare(`UPDATE publication_jobs SET status='completed' WHERE id=?`).run(danielJob10Id)
    const pollSameVehicle = await pollAs(danielId, instanceId)
    assert.equal(
      pollSameVehicle.command,
      null,
      'A pending job for the exact same vehicle as isolated Job #5 must not be dispatched',
    )
    db.prepare(`DELETE FROM publication_jobs WHERE id=?`).run(sameVehicleJobId)
    db.prepare(`UPDATE publication_jobs SET status='pending' WHERE id=?`).run(danielJob10Id)
  }

  // Scenario 12 (server side): Command acknowledged without ever calling /start is capped at MAX_COMMAND_REDELIVERIES (3)
  // and revoked as acknowledged_never_started instead of looping forever.
  {
    const instanceId = 'inst_daniel_nav_03'
    const first = await pollAs(danielId, instanceId)
    assert.equal(first.decision, 'dispatched')
    const uid = first.command.commandUid
    await api.post(`/api/extension/commands/${uid}/ack`, {
      accountId: danielId,
      instanceId,
      status: 'accepted',
      policyRevision: rev,
      ...buildFields,
    })
    const redeliv1 = await pollAs(danielId, instanceId) // delivery_attempts becomes 2
    assert.equal(redeliv1.decision, 'command_redelivered')
    assert.equal(redeliv1.command.commandUid, uid)
    const redeliv2 = await pollAs(danielId, instanceId) // delivery_attempts becomes 3
    assert.equal(redeliv2.decision, 'command_redelivered')
    assert.equal(redeliv2.command.commandUid, uid)
    const revoked = await pollAs(danielId, instanceId) // >= 3 -> revoked!
    assert.equal(revoked.decision, 'recovered_unstarted_command')
    assert.equal(revoked.command, null)
    const row = db
      .prepare(
        `SELECT delivery_state, decision_reason FROM central_execution_commands WHERE command_uid=?`,
      )
      .get(uid)
    assert.equal(row.delivery_state, 'revoked')
    assert.equal(row.decision_reason, 'acknowledged_never_started')
  }

  // Scenario 16 (end-to-end) + Scenario 11 (expired draft_validation) + Scenario 13 (interrupted recovery):
  // Pai with open circuit breaker + 2 pre-v45 legacy failed validations (budget_key='') receives a controlled
  // draft_validation command on the new build; aborting/expiring it restores job cleanly without consuming budget!
  {
    const paiJobId = Number(
      db
        .prepare(
          `INSERT INTO publication_jobs (organization_id, vehicle_id, social_account_id, status)
           VALUES (?, ?, ?, 'pending')`,
        )
        .run(orgId, vehiclePaiId, paiId).lastInsertRowid,
    )
    db.prepare(
      `UPDATE social_accounts
       SET automation_paused=1, automation_pause_source='selector_circuit_breaker',
           automation_pause_reason='Circuito de seletores aberto em 2026.12.1',
           automation_pause_selector_version='2026.12.1'
       WHERE id=?`,
    ).run(paiId)
    for (let i = 1; i <= 2; i++) {
      db.prepare(
        `INSERT INTO selector_recovery_validations (
          organization_id, social_account_id, publication_job_id, command_uid,
          previous_selector_version, loaded_selector_version, status, budget_key
        ) VALUES (?, ?, ?, ?, '2026.12.1', ?, 'failed', '')`,
      ).run(orgId, paiId, paiJobId, `pai_legacy_pre45_${i}`, expectedBuild.selectorConfigVersion)
    }

    const paiInstance = 'inst_pai_nav_0001'
    const paiPoll = await pollAs(paiId, paiInstance)
    assert.equal(
      paiPoll.decision,
      'selector_recovery_dispatched',
      'Pai with 2 legacy budget_key="" failures must be eligible for controlled draft_validation on the new fingerprinted build',
    )
    assert.equal(paiPoll.command.commandPurpose, 'draft_validation')
    assert.equal(paiPoll.command.autoPublish, false)

    // Scenario 13: Pre-start interruption (ack rejected due to content_script_unavailable) restores job cleanly
    // and does NOT burn Pai's new build validation budget!
    await api.post(`/api/extension/commands/${paiPoll.command.commandUid}/ack`, {
      accountId: paiId,
      instanceId: paiInstance,
      status: 'rejected',
      reason: 'content_script_unavailable',
      policyRevision: rev,
      ...buildFields,
    })
    const paiJobAfterAbort = db
      .prepare(`SELECT status, recovery_state FROM publication_jobs WHERE id=?`)
      .get(paiJobId)
    assert.equal(paiJobAfterAbort.status, 'pending')
    assert.equal(paiJobAfterAbort.recovery_state, '')
    const paiCbStillOpen = db
      .prepare(`SELECT automation_paused, automation_pause_source FROM social_accounts WHERE id=?`)
      .get(paiId)
    assert.equal(
      paiCbStillOpen.automation_paused,
      1,
      'Pai circuit breaker must NEVER close without a passed draft_validation',
    )
    assert.equal(paiCbStillOpen.automation_pause_source, 'selector_circuit_breaker')

    // Scenario 11: Next poll dispatches again (budget still 0/2!); expire command before /start ->
    // /start rejects 409, expires command, aborts draft_validation as pre_start_command_expired, restores job!
    const paiPoll2 = await pollAs(paiId, paiInstance)
    assert.equal(paiPoll2.decision, 'selector_recovery_dispatched')
    await api.post(`/api/extension/commands/${paiPoll2.command.commandUid}/ack`, {
      accountId: paiId,
      instanceId: paiInstance,
      status: 'accepted',
      policyRevision: rev,
      ...buildFields,
    })
    db.prepare(
      `UPDATE central_execution_commands SET expires_at=datetime('now', '-5 minutes') WHERE command_uid=?`,
    ).run(paiPoll2.command.commandUid)
    const expiredStart = await api.rawPost(
      `/api/extension/commands/${paiPoll2.command.commandUid}/start`,
      {
        accountId: paiId,
        instanceId: paiInstance,
        tabId: 520,
        document: '/marketplace/create/vehicle',
        reservationToken: paiPoll2.command.reservationToken,
        policyRevision: rev,
        ...buildFields,
      },
    )
    assert.equal(expiredStart.status, 409)
    const expCmd = db
      .prepare(`SELECT delivery_state FROM central_execution_commands WHERE command_uid=?`)
      .get(paiPoll2.command.commandUid)
    assert.equal(expCmd.delivery_state, 'expired')
    const paiJobAfterExp = db
      .prepare(`SELECT status, recovery_state FROM publication_jobs WHERE id=?`)
      .get(paiJobId)
    assert.equal(paiJobAfterExp.status, 'pending')
    assert.equal(paiJobAfterExp.recovery_state, '')
    const paiValRow = db
      .prepare(
        `SELECT status, failure_reason FROM selector_recovery_validations WHERE command_uid=?`,
      )
      .get(paiPoll2.command.commandUid)
    assert.equal(paiValRow.status, 'aborted')
    assert.equal(paiValRow.failure_reason, 'pre_start_command_expired')
  }

  // Scenario 17 (server side): Mãe with unknown_legacy server pause MUST stay blocked even after local dispatch_failed recovers!
  {
    db.prepare(
      `INSERT INTO publication_jobs (organization_id, vehicle_id, social_account_id, status)
       VALUES (?, ?, ?, 'pending')`,
    ).run(orgId, vehicleMaeId, maeId)
    // Simulate pre-existing unknown_legacy pause on Mãe (automation_paused=1 with no operator pause audit reason)
    db.prepare(
      `UPDATE social_accounts SET automation_paused=1, automation_pause_source='', automation_pause_reason='' WHERE id=?`,
    ).run(maeId)
    const maePoll = await pollAs(maeId, 'inst_mae_nav_0001', {
      localPause: 'none',
      autoRun: false,
      autonomyApplication: { instanceId: 'inst_mae_nav_0001', revision: rev, running: false },
    })
    assert.equal(maePoll.centralPolicy.profile.serverPaused, true)
    assert.equal(maePoll.decision, 'blocked_pause')
    assert.equal(
      maePoll.command,
      null,
      'Server unknown_legacy pause on Mãe must NEVER be bypassed even after local dispatch_failed clears',
    )
  }

  console.log(
    '✓ Part 3 (Scenarios 1, 11, 12-srv, 13, 16-e2e, 17-srv, 18): Full server, guard, redelivery cap, Pai/Daniel/Mãe & uncertain-publish protection verified.',
  )
  console.log('ALL 18 NAVIGATION LOOP & RECOVERY REGRESSION SCENARIOS PASSED!')
} finally {
  if (db) db.close()
  await srv.close()
}
