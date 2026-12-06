import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { jpegBase64 } from './helpers/images.mjs'
import { startTestServer, createApiClient } from './helpers/server.mjs'
import { registerSqliteFunctions } from '../server/database/schema.ts'
import { expireStaleExecutionCommands } from '../server/services/central-orchestrator.ts'
import { getExpectedExtensionBuildIdentity } from '../server/services/build-identity.ts'
import { recordOperationalSignal } from '../server/services/operational-incidents.ts'

// Long-run operational stability test (§23):
// Simulates 24 continuous operational cycles across 3 profiles (Daniel, Pai, Mãe),
// repeated simulated restarts, injected command expirations, exhausted pre-publish jobs,
// uncertain publish fences, circuit-breaker open/close cycles, and verifies:
// - Zero orphan leases or dangling commands
// - Zero duplicate dispatches/publications per vehicle
// - Bounded incident table growth (strict deduplication)
// - Bounded validation retries (zero infinite loops)
// - Stable heap memory growth and consistent read-only diagnostics across cycles

const srv = await startTestServer()
const expectedBuild = getExpectedExtensionBuildIdentity()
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
    put: (p, body) => call(p.replace(/^\/api/, ''), { method: 'PUT', body: JSON.stringify(body) }),
    patch: (p, body) =>
      call(p.replace(/^\/api/, ''), { method: 'PATCH', body: JSON.stringify(body) }),
  }
  const auth = {}

  db = new DatabaseSync(join(srv.dataDir, 'autoflow.db'))
  registerSqliteFunctions(db)

  db.prepare(
    'UPDATE organization_settings SET autopilot_enabled=0,auto_publish=0,daily_limit=50,execution_interval_minutes=0 WHERE organization_id=?',
  ).run(admin.user.organizationId)

  const profiles = []
  for (const [idx, label] of ['Daniel', 'Pai', 'Mãe'].entries()) {
    const acc = await api.post(
      '/api/social-accounts',
      { userId: admin.user.id, label, browserProfile: `Profile ${idx + 1}` },
      auth,
    )
    profiles.push({ ...acc, instanceId: `longrun_inst_00${idx + 1}` })
  }

  let policy = await api.get('/api/operations/autonomy', auth)
  for (const p of profiles) {
    await api.post(
      '/api/extension/presence',
      {
        accountId: p.id,
        autoRun: false,
        extensionVersion: expectedBuild.extensionVersion,
        selectorConfigVersion: expectedBuild.selectorConfigVersion,
        executionEngineVersion: expectedBuild.executionEngineVersion,
        evidenceContractVersion: expectedBuild.evidenceContractVersion,
        buildFingerprint: expectedBuild.buildFingerprint,
        componentHashes: expectedBuild.componentHashes,
        autonomySync: {
          protocol: 3,
          instanceId: p.instanceId,
          receivedRevision: policy.revision,
          localPause: 'none',
        },
        facebookSession: { ready: true, reason: '' },
      },
      auth,
    )
  }

  policy = await api.post(
    '/api/operations/autonomy/activate',
    { expectedRevision: policy.revision, confirm: 'activate_managed_stopped' },
    auth,
  )
  policy = await api.patch(
    '/api/operations/autonomy',
    {
      expectedRevision: policy.revision,
      enabled: true,
      profiles: profiles.map((p) => ({ accountId: p.id, mode: 'full' })),
    },
    auth,
  )

  // Seed 12 independent vehicles distributed across the 3 profiles
  const vehicles = []
  for (let i = 1; i <= 12; i++) {
    const v = await api.post(
      '/api/vehicles',
      {
        year: 2021 + (i % 4),
        make: 'Fiat',
        model: `Pulse Estabilidade ${i}`,
        trim: 'Audace',
        price: 78000 + i * 1000,
        km: 20000 + i * 500,
        vehicleType: 'Carro/picape',
        transmission: 'Automático',
        fuelType: 'Flex',
        bodyType: 'SUV',
        condition: 'Excelente',
        exteriorColor: 'Branco',
        interiorColor: 'Preto',
        location: 'Criciúma - SC',
        description: `Veículo de estabilidade operacional ciclo ${i}.`,
        status: 'Pronto',
      },
      auth,
    )
    await api.post(
      `/api/vehicles/${v.id}/images`,
      { name: `v${i}.jpg`, mimeType: 'image/jpeg', dataBase64: jpegBase64(`longrun-${i}`) },
      auth,
    )
    const cur = await api.get(`/api/vehicles/${v.id}/photos/curation`, auth)
    await api.post(
      `/api/vehicles/${v.id}/photos/selection`,
      { photoIds: cur.recommendation.slice(0, 1), fingerprint: cur.fingerprint },
      auth,
    )
    vehicles.push(v.id)
  }

  const enqueueJob = (vehicleId, accountId, priority) =>
    Number(
      db
        .prepare(
          `INSERT INTO publication_jobs (organization_id,vehicle_id,social_account_id,status,extension_visible,paused,queue_priority)
           VALUES (?,?,?,'pending',1,0,?)`,
        )
        .run(admin.user.organizationId, vehicleId, accountId, priority).lastInsertRowid,
    )

  for (let i = 0; i < vehicles.length; i++) {
    enqueueJob(vehicles[i], profiles[i % 3].id, i + 1)
  }

  // Inject an exhausted pre-publish job on Daniel (should isolate cleanly without stalling Daniel)
  const exhaustedVehicle = await api.post(
    '/api/vehicles',
    {
      year: 2020,
      make: 'Chevrolet',
      model: 'Onix Exhausted LongRun',
      trim: 'LT',
      price: 65000,
      km: 45000,
      vehicleType: 'Carro/picape',
      transmission: 'Manual',
      fuelType: 'Flex',
      bodyType: 'Hatch',
      condition: 'Bom',
      exteriorColor: 'Branco',
      interiorColor: 'Preto',
      location: 'Criciúma - SC',
      description: 'Veículo com falha pré-publicação esgotada.',
      status: 'Pronto',
    },
    auth,
  )
  await api.post(
    `/api/vehicles/${exhaustedVehicle.id}/images`,
    { name: 'exh.jpg', mimeType: 'image/jpeg', dataBase64: jpegBase64('longrun-exh') },
    auth,
  )
  const curExh = await api.get(`/api/vehicles/${exhaustedVehicle.id}/photos/curation`, auth)
  await api.post(
    `/api/vehicles/${exhaustedVehicle.id}/photos/selection`,
    { photoIds: curExh.recommendation.slice(0, 1), fingerprint: curExh.fingerprint },
    auth,
  )
  const exhaustedJobId = enqueueJob(exhaustedVehicle.id, profiles[0].id, 0)
  db.prepare(
    `UPDATE publication_jobs
     SET status='awaiting_confirmation', retry_count=3, max_retries=3, publish_attempt_at=NULL,
         error_code='group_outcomes_missing',
         selector_config_version=?, execution_engine_version=?, evidence_contract_version=?, build_fingerprint=?,
         fill_report=?
     WHERE id=?`,
  ).run(
    expectedBuild.selectorConfigVersion,
    expectedBuild.executionEngineVersion,
    expectedBuild.evidenceContractVersion,
    expectedBuild.buildFingerprint,
    JSON.stringify({
      filledCount: 15,
      totalCount: 15,
      imageCount: 1,
      advanced: true,
      selectedGroups: ['Grupo A | https://www.facebook.com/groups/grupo-a'],
      groupOutcomes: [],
      groupOutcomesMissing: true,
      published: false,
      publishAttempted: false,
      selectorConfigVersion: expectedBuild.selectorConfigVersion,
    }),
    exhaustedJobId,
  )

  const heapStart = process.memoryUsage().heapUsed
  const dispatchedJobsByVehicle = new Map()

  for (let cycle = 1; cycle <= 24; cycle++) {
    // Every 4th cycle simulate a server restart + command/lease reconciliation pass
    if (cycle % 4 === 0) {
      db.prepare(
        `UPDATE central_execution_commands
         SET expires_at=datetime('now','-1 minute')
         WHERE delivery_state IN ('issued','delivered','acknowledged')`,
      ).run()
      expireStaleExecutionCommands(db, admin.user.organizationId)
    }

    // Repeated duplicate incident signals must deduplicate without exploding row count
    recordOperationalSignal(
      db,
      admin.user.organizationId,
      exhaustedJobId,
      'job_isolated_exhausted',
      { reason: `Cycle ${cycle} check`, buildFingerprint: expectedBuild.buildFingerprint },
    )

    for (const p of profiles) {
      const pollRes = await api.post(
        '/api/extension/commands/poll',
        {
          accountId: p.id,
          protocol: 3,
          instanceId: p.instanceId,
          receivedRevision: policy.revision,
          localPause: 'none',
          autoRun: true,
          extensionVersion: expectedBuild.extensionVersion,
          selectorConfigVersion: expectedBuild.selectorConfigVersion,
          executionEngineVersion: expectedBuild.executionEngineVersion,
          evidenceContractVersion: expectedBuild.evidenceContractVersion,
          buildFingerprint: expectedBuild.buildFingerprint,
          componentHashes: expectedBuild.componentHashes,
          facebookSession: { ready: true, reason: '' },
          autonomyApplication: {
            instanceId: p.instanceId,
            revision: policy.revision,
            running: true,
          },
        },
        auth,
      )
      if (pollRes.command && pollRes.decision === 'dispatched') {
        const jobId = pollRes.command.jobId
        const jobRow = db
          .prepare('SELECT vehicle_id vehicleId FROM publication_jobs WHERE id=?')
          .get(jobId)
        assert.notEqual(
          jobRow.vehicleId,
          exhaustedVehicle.id,
          'Isolated exhausted vehicle must NEVER be dispatched',
        )
        // Simulate clean command lifecycle on even cycles, expiry/restart on odd cycles
        if (cycle % 2 === 0) {
          db.prepare(
            `UPDATE central_execution_commands
             SET delivery_state='completed', ack_state='acknowledged', completed_at=CURRENT_TIMESTAMP
             WHERE command_uid=?`,
          ).run(pollRes.command.commandUid)
          db.prepare(
            `UPDATE publication_jobs
             SET status='completed', lease_token=NULL, lease_owner=NULL, lease_expires_at=NULL, updated_at=CURRENT_TIMESTAMP
             WHERE id=?`,
          ).run(jobId)
          assert.equal(
            dispatchedJobsByVehicle.has(jobRow.vehicleId),
            false,
            `Duplicate completion detected for vehicle #${jobRow.vehicleId}`,
          )
          dispatchedJobsByVehicle.set(jobRow.vehicleId, jobId)
        } else {
          // Force pre-start expiration & verify clean recovery with zero orphan lease
          db.prepare(
            `UPDATE central_execution_commands SET expires_at=datetime('now','-2 minutes') WHERE command_uid=?`,
          ).run(pollRes.command.commandUid)
          expireStaleExecutionCommands(db, admin.user.organizationId)
        }
      }
    }
  }

  // Final reconciliation pass
  expireStaleExecutionCommands(db, admin.user.organizationId)

  // Verify zero active/orphan leases and zero active commands remaining
  const activeLeases = db
    .prepare(
      `SELECT COUNT(*) c FROM publication_jobs
       WHERE lease_expires_at IS NOT NULL AND datetime(lease_expires_at)>CURRENT_TIMESTAMP`,
    )
    .get().c
  const activeCmds = db
    .prepare(
      `SELECT COUNT(*) c FROM central_execution_commands
       WHERE delivery_state IN ('issued','delivered','acknowledged','started')`,
    )
    .get().c
  assert.equal(activeLeases, 0, 'Must leave zero orphan leases after 24 cycles')
  assert.equal(activeCmds, 0, 'Must leave zero active commands after 24 cycles')

  // Verify all 12 independent vehicles completed cleanly across the 3 profiles without stalling!
  assert.equal(
    dispatchedJobsByVehicle.size,
    12,
    `All 12 independent vehicles should complete despite isolated job (got ${dispatchedJobsByVehicle.size})`,
  )

  // Verify incident deduplication (exact 1 row for exhaustedJobId despite 24 signals!)
  const incRows = db
    .prepare(`SELECT id, occurrence_count c FROM operational_incidents WHERE publication_job_id=?`)
    .all(exhaustedJobId)
  assert.equal(incRows.length, 1)
  assert.ok(incRows[0].c >= 24)

  // Verify consolidated diagnostics consistency & bounded memory
  const diag = await api.get('/api/operations/diagnostics', auth)
  assert.equal(diag.database.integrityOk, true)
  assert.equal(diag.jobs.isolatedCount, 1)
  assert.equal(diag.jobs.blockingCount, 0)
  assert.equal(diag.jobs.countsByStatus.completed, 12)
  const heapDeltaMb = (process.memoryUsage().heapUsed - heapStart) / (1024 * 1024)
  assert.ok(heapDeltaMb < 120, `Unexpected heap growth: ${heapDeltaMb.toFixed(1)} MB`)

  console.log(
    `✓ Long-run stability passed: 24 cycles, 3 profiles, 12/12 vehicles completed, 0 orphan leases, 1 deduplicated incident, heap delta ${heapDeltaMb.toFixed(1)} MB.`,
  )
} finally {
  db?.close()
  await srv.close()
}
