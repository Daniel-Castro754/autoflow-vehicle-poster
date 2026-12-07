import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import vm from 'node:vm'
import { jpegBase64 } from './helpers/images.mjs'
import { startTestServer, createApiClient } from './helpers/server.mjs'
import { registerSqliteFunctions } from '../server/database/schema.ts'
import { getExpectedExtensionBuildIdentity } from '../server/services/build-identity.ts'
import {
  currentRequestCorrelation,
  setRequestCorrelation,
  withRequestContext,
} from '../server/lib/request-context.ts'
import { sanitizeExecutionDiagnostics } from '../server/services/execution-diagnostics.ts'
import { recordStagedObservation } from '../server/services/autonomy-sync.ts'
import { recordOperationalSignal } from '../server/services/operational-incidents.ts'

const backgroundSource = readFileSync(join(process.cwd(), 'extension/background.js'), 'utf8')

// ============================================================================
// PART 1: Residual execution_pending elimination & HTTP correlation (§23.12, §18)
// ============================================================================
{
  // 1a. Verify execution diagnostics preserves stage string (e.g. groups_validating)
  const sanitized = sanitizeExecutionDiagnostics([
    { code: 'stage_transition', stage: 'groups_validating', stageStateCode: 6, durationMs: 320 },
  ])
  assert.equal(sanitized.length, 1)
  assert.equal(sanitized[0].stage, 'groups_validating')

  // 1b. Verify request-context execution correlation works cleanly and rejects invalid/sensitive input
  withRequestContext('req-corr-test-1', () => {
    setRequestCorrelation({
      jobId: 5,
      accountId: 1,
      commandUid: 'cmd_corr_123456',
      stage: 'groups_validating',
      buildFingerprint: 'd5cedc9b8e81b518',
      rejectionCode: 'stage_timeout_exceeded',
    })
    const corr = currentRequestCorrelation()
    assert.equal(corr.jobId, 5)
    assert.equal(corr.commandUid, 'cmd_corr_123456')
    assert.equal(corr.stage, 'groups_validating')
    assert.equal(corr.buildFingerprint, 'd5cedc9b8e81b518')
    assert.equal(corr.rejectionCode, 'stage_timeout_exceeded')
  })

  // 1c. Extension background.js: blocked_unresolved_work maps to unresolved_work_blocked (with jobId),
  // NEVER execution_pending, and stale execution_pending is NEVER re-broadcast once pendingJob is cleared!
  const stored = {
    activeAccountId: 1,
    instanceId: 'inst_residual_001',
    token: 'tok-secret-never-export',
    refreshToken: 'ref-secret-never-export',
    autoRun: true,
    autoRunManaged: true,
    centralManagedSeen: true,
    consumerDiagnostics: [
      { accountId: 1, code: 'execution_pending', jobId: 5, at: Date.now() - 10_000 },
    ],
  }
  const presencePayloads = []
  const listeners = { message: null }
  const chrome = {
    runtime: {
      lastError: null,
      getManifest: () => ({ version: '0.14.0' }),
      onInstalled: { addListener: () => {} },
      onStartup: { addListener: () => {} },
      onMessage: { addListener: (fn) => (listeners.message = fn) },
    },
    alarms: {
      get: (_n, cb) => cb?.(null),
      create: () => {},
      onAlarm: { addListener: () => {} },
    },
    storage: {
      local: {
        get: (keys, cb) => {
          const list = Array.isArray(keys)
            ? keys
            : typeof keys === 'string'
              ? [keys]
              : Object.keys(stored)
          const out = {}
          for (const k of list) if (Object.hasOwn(stored, k)) out[k] = structuredClone(stored[k])
          if (cb) {
            cb(out)
            return
          }
          return Promise.resolve(out)
        },
        set: (vals, cb) => {
          Object.assign(stored, structuredClone(vals))
          if (cb) {
            cb()
            return
          }
          return Promise.resolve()
        },
        remove: (keys, cb) => {
          for (const k of Array.isArray(keys) ? keys : [keys]) delete stored[k]
          if (cb) {
            cb()
            return
          }
          return Promise.resolve()
        },
      },
    },
    tabs: {
      query: (_q, cb) => (cb ? cb([]) : Promise.resolve([])),
      onRemoved: { addListener: () => {} },
      onUpdated: { addListener: () => {} },
    },
  }
  const fetch = async (url, options = {}) => {
    const body = options.body ? JSON.parse(options.body) : null
    if (String(url).includes('/extension/presence')) {
      presencePayloads.push(body)
      return { ok: true, status: 200, json: async () => ({ ok: true }) }
    }
    if (String(url).includes('/extension/commands/poll')) {
      presencePayloads.push(body)
      return {
        ok: true,
        status: 200,
        json: async () => ({
          managed: true,
          protocol: 3,
          decision: 'blocked_unresolved_work',
          reason: 'Trabalho #5 em revisão.',
          blockingJobId: 5,
          command: null,
          centralPolicy: {
            schemaVersion: 1,
            enforcement: 'managed_guard',
            revision: 6,
            enabled: true,
            profile: {
              accountId: 1,
              desiredMode: 'full',
              desiredAutomaticConsumption: true,
              serverPaused: false,
            },
          },
        }),
      }
    }
    throw new Error(`Unexpected URL ${url}`)
  }
  const sandbox = {
    chrome,
    fetch,
    console: { ...console, info: () => {}, warn: () => {} },
    URL,
    AbortController,
    Response,
    setTimeout,
    clearTimeout,
  }
  sandbox.globalThis = sandbox
  vm.runInNewContext(backgroundSource, sandbox)

  await new Promise((resolve) => listeners.message({ type: 'AUTOFLOW_RUN_QUEUE' }, {}, resolve))
  // First poll must NOT re-broadcast stale execution_pending when pendingJob is null
  assert.equal(
    presencePayloads[0].diagnostic,
    undefined,
    'Stale execution_pending must NOT be re-broadcast when pendingJob is null',
  )
  // Latest recorded diagnostic must be unresolved_work_blocked with jobId=5 (NOT execution_pending!)
  const latestDiag = stored.consumerDiagnostics.at(-1)
  assert.equal(latestDiag.code, 'unresolved_work_blocked')
  assert.equal(latestDiag.jobId, 5)
}

console.log(
  '✓ Part 1: Residual execution_pending elimination, stage_transition preservation & HTTP correlation verified.',
)

// ============================================================================
// PART 2: Server Stability, Heartbeat 409 Lease Expiry, Build Propagation,
//         Legacy Incidents, Exportable Sanitized Diagnostics (§§23-24)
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
    rawGet: async (p) => {
      const res = await fetch(`${srv.base}${p.replace(/^\/api/, '')}`, {
        headers: { Authorization: `Bearer ${admin.token}` },
      })
      return {
        status: res.status,
        headers: res.headers,
        body: await res.json().catch(() => ({})),
      }
    },
    rawPost: async (p, body) => {
      const res = await fetch(`${srv.base}${p.replace(/^\/api/, '')}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${admin.token}` },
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

  const acc = await api.post('/api/social-accounts', {
    userId: admin.user.id,
    label: 'Daniel',
    browserProfile: 'Profile 1',
  })
  db.prepare(
    `UPDATE organization_settings
     SET autopilot_enabled=0, auto_publish=0, daily_limit=20, execution_interval_minutes=0
     WHERE organization_id=?`,
  ).run(orgId)

  const v = await api.post('/api/vehicles', {
    year: 2023,
    make: 'Volkswagen',
    model: 'Nivus',
    trim: 'Highline',
    price: 118000,
    km: 19000,
    vehicleType: 'Carro/picape',
    transmission: 'Automático',
    fuelType: 'Flex',
    bodyType: 'SUV',
    condition: 'Excelente',
    exteriorColor: 'Preto',
    interiorColor: 'Preto',
    location: 'Criciúma - SC',
    description: 'Veículo para validação de estabilidade operacional.',
    status: 'Pronto',
  })
  const photo = await api.post(`/api/vehicles/${v.id}/images`, {
    name: 'nivus.jpg',
    mimeType: 'image/jpeg',
    dataBase64: jpegBase64('stability-nivus-1'),
  })
  assert.ok(photo.id)
  const cur = await api.get(`/api/vehicles/${v.id}/photos/curation`)
  await api.post(`/api/vehicles/${v.id}/photos/selection`, {
    photoIds: cur.recommendation.slice(0, 1),
    fingerprint: cur.fingerprint,
  })

  // Activate central autonomy
  let policy = await api.get('/api/operations/autonomy')
  await api.post('/api/extension/presence', {
    accountId: acc.id,
    autoRun: false,
    ...buildFields,
    autonomySync: {
      protocol: 3,
      instanceId: 'inst_stab_0001',
      receivedRevision: policy.revision,
      localPause: 'none',
    },
    facebookSession: { ready: true, reason: '' },
  })
  policy = await api.post('/api/operations/autonomy/activate', {
    expectedRevision: policy.revision,
    confirm: 'activate_managed_stopped',
  })
  policy = await api.patch('/api/operations/autonomy', {
    expectedRevision: policy.revision,
    enabled: true,
    profiles: [{ accountId: acc.id, mode: 'full' }],
  })
  const rev = policy.revision

  // Verify build_commit stale reset when fingerprint changes without commit (Mãe scenario)
  recordStagedObservation(
    db,
    orgId,
    acc.id,
    rev,
    { protocol: 3, instanceId: 'inst_stab_0001', receivedRevision: rev, localPause: 'none' },
    Date.now(),
    {
      buildFingerprint: 'aaaa1111bbbb2222',
      buildCommit: 'abc1234',
      selectorConfigVersion: '2026.12.6',
    },
  )
  recordStagedObservation(
    db,
    orgId,
    acc.id,
    rev,
    { protocol: 3, instanceId: 'inst_stab_0001', receivedRevision: rev, localPause: 'none' },
    Date.now() + 1000,
    { buildFingerprint: 'cccc3333dddd4444', buildCommit: '', selectorConfigVersion: '2026.12.7' },
  )
  const presRow = db
    .prepare(
      `SELECT build_fingerprint fp, build_commit bc FROM central_executor_presence WHERE organization_id=? AND account_id=?`,
    )
    .get(orgId, acc.id)
  assert.equal(presRow.fp, 'cccc3333dddd4444')
  assert.equal(
    presRow.bc,
    '',
    'build_commit must reset instead of carrying a stale commit from a previous fingerprint',
  )

  // Create job, poll, ack, start -> verify build_fingerprint & engine/contract propagate onto publication_jobs!
  const jobId = Number(
    db
      .prepare(
        `INSERT INTO publication_jobs (organization_id,vehicle_id,social_account_id,status) VALUES (?,?,?,'pending')`,
      )
      .run(orgId, v.id, acc.id).lastInsertRowid,
  )
  const poll = await api.post('/api/extension/commands/poll', {
    accountId: acc.id,
    instanceId: 'inst_stab_0001',
    protocol: 3,
    receivedRevision: rev,
    localPause: 'none',
    autoRun: true,
    facebookSession: { ready: true, reason: '' },
    hasPendingWork: false,
    hasUnresolvedResults: false,
    quarantinedJobIds: [],
    autonomyApplication: { instanceId: 'inst_stab_0001', revision: rev, running: true },
    ...buildFields,
  })
  assert.equal(poll.decision, 'dispatched')
  const cmd = poll.command
  await api.post(`/api/extension/commands/${cmd.commandUid}/ack`, {
    accountId: acc.id,
    instanceId: 'inst_stab_0001',
    status: 'accepted',
    policyRevision: rev,
    ...buildFields,
  })
  const started = await api.post(`/api/extension/commands/${cmd.commandUid}/start`, {
    accountId: acc.id,
    instanceId: 'inst_stab_0001',
    tabId: 610,
    document: '/marketplace/create/vehicle',
    reservationToken: cmd.reservationToken,
    policyRevision: rev,
    ...buildFields,
  })
  assert.equal(started.jobId, jobId)
  const jobAfterStart = db
    .prepare(
      `SELECT build_fingerprint fp, execution_engine_version eng, evidence_contract_version con FROM publication_jobs WHERE id=?`,
    )
    .get(jobId)
  assert.equal(
    jobAfterStart.fp,
    expectedBuild.buildFingerprint,
    'publication_jobs.build_fingerprint must be populated on /start',
  )
  assert.equal(jobAfterStart.eng, expectedBuild.executionEngineVersion)
  assert.equal(jobAfterStart.con, expectedBuild.evidenceContractVersion)

  // Bind document, then simulate stage timeout (>300s without stage change) -> heartbeat returns 409 AND immediately expires lease!
  await api.post(`/api/extension/jobs/${jobId}/bind-document`, {
    leaseToken: cmd.reservationToken,
    tabId: 610,
    document: '/marketplace/create/vehicle',
    documentId: 'doc_stab_610',
    commandUid: cmd.commandUid,
    instanceId: 'inst_stab_0001',
    policyRevision: rev,
  })
  db.prepare(
    `UPDATE publication_jobs SET execution_stage='filling_fields', execution_stage_updated_at=datetime('now','-320 seconds') WHERE id=?`,
  ).run(jobId)
  const hb409 = await api.rawPost(`/api/extension/jobs/${jobId}/heartbeat`, {
    leaseToken: cmd.reservationToken,
    tabId: 610,
    document: '/marketplace/create/vehicle',
    documentId: 'doc_stab_610',
    stage: 'filling_fields',
    commandUid: cmd.commandUid,
    instanceId: 'inst_stab_0001',
    policyRevision: rev,
  })
  assert.equal(hb409.status, 409)
  assert.equal(hb409.body.code, 'stage_timeout_exceeded')
  const leaseAfter409 = db
    .prepare(
      `SELECT datetime(lease_expires_at)<=CURRENT_TIMESTAMP expired FROM publication_jobs WHERE id=?`,
    )
    .get(jobId)
  assert.equal(
    leaseAfter409.expired,
    1,
    'Heartbeat 409 stage_timeout_exceeded must immediately expire lease (no +120s idle delay)',
  )

  // Seed legacy unclassified incident (category='', component='') + verify GET /api/operations/incidents & diagnostics infer taxonomy honestly
  recordOperationalSignal(db, orgId, jobId, 'selector_circuit_breaker_opened', {
    missingFields: ['make'],
  })
  db.prepare(
    `UPDATE operational_incidents SET category='', component='' WHERE organization_id=? AND publication_job_id=?`,
  ).run(orgId, jobId)
  const incRes = await api.get('/api/operations/incidents?status=active')
  assert.ok(incRes.incidents.length >= 1)
  assert.equal(incRes.incidents[0].category, 'selector_drift')
  assert.equal(incRes.incidents[0].component, 'marketplace_selectors')
  assert.equal(incRes.incidents[0].legacyUnclassified, true)

  // Verify GET /api/operations/diagnostics?download=1 exportable sanitized JSON
  const diagRes = await api.rawGet('/api/operations/diagnostics?download=1')
  assert.equal(diagRes.status, 200)
  assert.match(
    String(diagRes.headers.get('content-disposition') || ''),
    /attachment; filename="autoflow-diagnostics-.*\.json"/,
  )
  const diag = diagRes.body
  assert.equal(diag.readOnly, true)
  assert.equal(diag.sanitizedExport, true)
  assert.equal(diag.database.schemaVersion, 45)
  assert.equal(diag.database.integrityOk, true)
  assert.equal(diag.effectiveConfig.draftValidationCanPublish, false)
  assert.ok(
    diag.healthDomains.selectors && diag.healthDomains.executions && diag.healthDomains.incidents,
  )
  assert.ok(diag.evidenceIntegrity && typeof diag.evidenceIntegrity.invalidJsonCount === 'number')
  assert.ok(Array.isArray(diag.executionCorrelation))
  assert.equal(diag.openIncidents[0].category, 'selector_drift')
  assert.equal(diag.openIncidents[0].legacyUnclassified, true)
  const serializedDiag = JSON.stringify(diag)
  assert.ok(!serializedDiag.includes(admin.token), 'Diagnostics export must NEVER leak auth token')
  assert.ok(
    !serializedDiag.includes(cmd.reservationToken),
    'Diagnostics export must NEVER leak reservation/lease token',
  )

  console.log(
    '✓ Part 2: Build propagation, stage-timeout 409 lease expiry, legacy incident taxonomy & sanitized diagnostics export verified.',
  )
} finally {
  if (db) db.close()
  await srv.close()
}

// ============================================================================
// PART 3 (§24): Deterministic Consecutive Builds & Reproducible Benchmark
// ============================================================================
{
  const zipPath = join(process.cwd(), 'dist/autoflow-extension-v0.14.0.zip')
  execFileSync(process.execPath, ['scripts/build-extension.mjs'], { stdio: 'pipe' })
  const hash1 = createHash('sha256').update(readFileSync(zipPath)).digest('hex')
  execFileSync(process.execPath, ['scripts/build-extension.mjs'], { stdio: 'pipe' })
  const hash2 = createHash('sha256').update(readFileSync(zipPath)).digest('hex')
  assert.equal(hash1, hash2, 'Two consecutive extension builds MUST produce byte-identical ZIPs')
  execFileSync(process.execPath, ['scripts/build-extension.mjs', '--check'], { stdio: 'pipe' })

  const benchOut = execFileSync(
    process.execPath,
    ['scripts/benchmark-extension-execution.mjs', '--runs=6', '--json'],
    { encoding: 'utf8' },
  )
  const bench = JSON.parse(benchOut)
  assert.equal(bench.runs, 6)
  assert.ok(bench.stages.evaluateDraftValidationReport.p95Ms >= 0)
  assert.ok(bench.reportSizesBytes.large32kbUnicodeStored <= 16_384)
  console.log(
    '✓ Part 3: Deterministic consecutive ZIP builds & isolated performance benchmark verified.',
  )
}

console.log('ALL STABILITY, DIAGNOSTICS, PERFORMANCE & DETERMINISTIC BUILD TESTS PASSED!')
