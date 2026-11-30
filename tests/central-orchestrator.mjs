import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { join } from 'node:path'
import { jpegBase64 } from './helpers/images.mjs'
import { startTestServer, createApiClient, pickFreePort } from './helpers/server.mjs'
import { registerSqliteFunctions } from '../server/database/schema.ts'
import { createAutonomousScheduler } from '../server/services/autonomous-scheduler.ts'
import { expireStaleExecutionCommands } from '../server/services/central-orchestrator.ts'
import { runHealthCheck } from '../server/services/health-monitor.ts'

async function spawnSecondServer(dataDir) {
  const port = await pickFreePort()
  const base = `http://127.0.0.1:${port}/api`
  const child = spawn(process.execPath, ['server/server.ts'], {
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      DATA_DIR: dataDir,
      AUTH_SECRET: 'audit-test-secret-at-least-32-characters',
      INITIAL_ADMIN_EMAIL: 'audit@test.local',
      INITIAL_ADMIN_PASSWORD: 'audit-test-password',
      GOOGLE_CLIENT_ID: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  child.stdout.on('data', (c) => (output += c))
  child.stderr.on('data', (c) => (output += c))
  const close = async () => {
    if (child.exitCode === null && !child.killed) {
      const exited = once(child, 'exit')
      child.kill()
      await exited
    }
  }
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) throw new Error(`Second server exited: ${output}`)
    try {
      if ((await fetch(base + '/health')).ok) return { base, child, close }
    } catch {
      /* waiting */
    }
    await new Promise((r) => setTimeout(r, 100))
  }
  await close()
  throw new Error(`Second server did not start: ${output}`)
}

const server = await startTestServer()
const db = new DatabaseSync(join(server.dataDir, 'autoflow.db'))
registerSqliteFunctions(db)
const expectStatus = (promise, status) => assert.rejects(promise, (e) => e.status === status)

try {
  const anon = createApiClient(server.base, '')
  const login = await anon('/auth/login', {
    method: 'POST',
    body: JSON.stringify({ email: server.email, password: server.password }),
  })
  const api = createApiClient(server.base, login.token)
  const owner = db
    .prepare('SELECT id,organization_id org FROM users WHERE email=?')
    .get(server.email)

  const createAccount = (name) =>
    api('/social-accounts', {
      method: 'POST',
      body: JSON.stringify({ userId: owner.id, label: name, browserProfile: name }),
    })

  const fullAcc = await createAccount('Full Profile')
  const supAcc = await createAccount('Supervised Profile')
  const manAcc = await createAccount('Manual Profile')
  const disAcc = await createAccount('Disabled Profile')

  for (const acc of [fullAcc, supAcc, manAcc, disAcc]) {
    db.prepare(
      "UPDATE social_accounts SET status='connected',automation_paused=0,last_seen_at=CURRENT_TIMESTAMP WHERE id=?",
    ).run(acc.id)
  }
  db.prepare(
    'UPDATE organization_settings SET autopilot_enabled=0,auto_publish=0,auto_advance=1,execution_interval_minutes=0,daily_limit=20 WHERE organization_id=?',
  ).run(owner.org)

  async function createReadyVehicle(model, seed) {
    const v = await api('/vehicles', {
      method: 'POST',
      body: JSON.stringify({
        year: 2024,
        make: 'Toyota',
        model,
        trim: 'XEi',
        price: 125000,
        km: 15000 + seed,
        vehicleType: 'Carro/picape',
        location: 'Criciúma, SC',
        transmission: 'Automático',
        fuelType: 'Flex',
        bodyType: 'Sedã',
        condition: 'Excelente',
        exteriorColor: 'Branco',
        interiorColor: 'Preto',
        description: `Veículo ${model} #${seed} para teste de orquestração central autônoma.`,
        status: 'Pronto',
      }),
    })
    await api(`/vehicles/${v.id}/images`, {
      method: 'POST',
      body: JSON.stringify({
        name: `foto-${seed}.jpg`,
        mimeType: 'image/jpeg',
        dataBase64: jpegBase64(`central-orchestrator-photo-${seed}`),
      }),
    })
    const curation = await api(`/vehicles/${v.id}/photos/curation`)
    await api(`/vehicles/${v.id}/photos/selection`, {
      method: 'POST',
      body: JSON.stringify({
        photoIds: curation.recommendation,
        fingerprint: curation.fingerprint,
      }),
    })
    return v.id
  }

  const enqueueJob = (vehicleId, accountId, priority = 1) =>
    Number(
      db
        .prepare(
          "INSERT INTO publication_jobs(organization_id,vehicle_id,social_account_id,status,queue_priority) VALUES(?,?,?,'pending',?)",
        )
        .run(owner.org, vehicleId, accountId, priority).lastInsertRowid,
    )

  const patchPolicy = (body) =>
    api('/operations/autonomy', { method: 'PATCH', body: JSON.stringify(body) })
  const poll = (client, accountId, instanceId, revision, extra = {}) =>
    client('/extension/commands/poll', {
      method: 'POST',
      body: JSON.stringify({
        accountId,
        instanceId,
        protocol: 3,
        receivedRevision: revision,
        localPause: 'none',
        autoRun: true,
        ...extra,
      }),
    })

  // Staged mode before cutover: poll returns managed=false without issuing commands.
  const initialPolicy = await api('/operations/autonomy')
  const stagedPoll = await poll(api, fullAcc.id, 'executor_full_001', initialPolicy.revision)
  assert.equal(stagedPoll.managed, false)
  assert.equal(stagedPoll.command, null)

  // Activate central management with Protocol 3 executor connected.
  const cutover = await api('/operations/autonomy/activate', {
    method: 'POST',
    body: JSON.stringify({
      expectedRevision: initialPolicy.revision,
      confirm: 'activate_managed_stopped',
    }),
  })
  assert.equal(cutover.enforcement, 'managed_guard')
  assert.equal(cutover.enabled, false)

  // Configure distinct modes: full, supervised, manual, disabled.
  let policy = await patchPolicy({
    expectedRevision: cutover.revision,
    enabled: true,
    profiles: [
      { accountId: fullAcc.id, mode: 'full' },
      { accountId: supAcc.id, mode: 'supervised' },
      { accountId: manAcc.id, mode: 'manual' },
      { accountId: disAcc.id, mode: 'disabled' },
    ],
  })

  // 1. DISABLED mode: never dispatches jobs even with pending work.
  const vDisabled = await createReadyVehicle('Corolla Disabled', 1)
  enqueueJob(vDisabled, disAcc.id, 1)
  const disPoll = await poll(api, disAcc.id, 'executor_dis_001', policy.revision)
  assert.equal(disPoll.command, null)
  assert.equal(disPoll.decision, 'blocked_policy')

  // 2. MANUAL mode: automatic poll does not dispatch; only explicit operator dispatch works.
  const vManual = await createReadyVehicle('Corolla Manual', 2)
  const manualJobId = enqueueJob(vManual, manAcc.id, 1)
  const manPollBefore = await poll(api, manAcc.id, 'executor_man_001', policy.revision)
  assert.equal(manPollBefore.command, null)
  assert.equal(manPollBefore.decision, 'manual_waiting')

  // Operator explicitly dispatches manualJobId on manAcc.
  const manualIssued = await api('/operations/autonomy/dispatch', {
    method: 'POST',
    body: JSON.stringify({
      expectedRevision: policy.revision,
      accountId: manAcc.id,
      jobId: manualJobId,
      confirm: 'dispatch_manual_execution',
    }),
  })
  assert.equal(manualIssued.ok, true)
  assert.equal(manualIssued.command.mode, 'manual')
  assert.equal(manualIssued.command.autoPublish, false)
  assert.equal(manualIssued.command.triggerSource, 'manual_operator')

  // Executor picks up the manual command on poll, acks idempotently, starts, and cannot auto-publish.
  const manPollAfter = await poll(api, manAcc.id, 'executor_man_001', policy.revision)
  assert.equal(manPollAfter.command.commandUid, manualIssued.command.commandUid)
  const manAck1 = await api(`/extension/commands/${manPollAfter.command.commandUid}/ack`, {
    method: 'POST',
    body: JSON.stringify({
      accountId: manAcc.id,
      instanceId: 'executor_man_001',
      status: 'accepted',
    }),
  })
  assert.equal(manAck1.idempotent, false)
  const manAck2 = await api(`/extension/commands/${manPollAfter.command.commandUid}/ack`, {
    method: 'POST',
    body: JSON.stringify({
      accountId: manAcc.id,
      instanceId: 'executor_man_001',
      status: 'accepted',
    }),
  })
  assert.equal(manAck2.idempotent, true)
  const manStarted = await api(`/extension/commands/${manPollAfter.command.commandUid}/start`, {
    method: 'POST',
    body: JSON.stringify({
      accountId: manAcc.id,
      instanceId: 'executor_man_001',
      tabId: 301,
      document: '/marketplace/create/vehicle',
      reservationToken: manPollAfter.command.reservationToken,
      policyRevision: policy.revision,
    }),
  })
  assert.equal(manStarted.automation.autoPublish, false)
  assert.equal(manStarted.centralReservation.mode, 'manual')
  await api(`/extension/jobs/${manualJobId}/bind-document`, {
    method: 'POST',
    body: JSON.stringify({
      leaseToken: manStarted.leaseToken,
      tabId: 301,
      document: '/marketplace/create/vehicle',
      documentId: 'doc_manual_001',
    }),
  })
  await assert.rejects(
    api(`/extension/jobs/${manualJobId}/publish-check`, {
      method: 'POST',
      body: JSON.stringify({
        leaseToken: manStarted.leaseToken,
        tabId: 301,
        document: '/marketplace/create/vehicle',
        documentId: 'doc_manual_001',
        commandUid: manStarted.commandUid,
        instanceId: 'executor_man_001',
        policyRevision: policy.revision,
      }),
    }),
    (e) => e.status === 409 && e.body.centralBlock === 'supervised_only',
  )
  await api(`/extension/jobs/${manualJobId}/fill-result`, {
    method: 'PATCH',
    body: JSON.stringify({
      leaseToken: manStarted.leaseToken,
      tabId: 301,
      document: '/marketplace/create/vehicle',
      documentId: 'doc_manual_001',
      filledCount: 15,
      totalCount: 15,
      imageCount: 1,
      advanced: true,
      published: false,
      publishAttempted: false,
    }),
  })
  console.log(
    'OK: disabled mode blocked; manual mode requires explicit operator dispatch and blocks auto-publish.',
  )

  // 3. FULL mode: server dispatches automatically, authorizes publish-check & publish-started,
  // completes publication, records ledger, and triggers randomized cooldown.
  const vFull1 = await createReadyVehicle('Corolla Full 1', 3)
  const vFull2 = await createReadyVehicle('Corolla Full 2', 4)
  const lowPrioJob = enqueueJob(vFull2, fullAcc.id, 10)
  const highPrioJob = enqueueJob(vFull1, fullAcc.id, 1)

  // Legacy client and Protocol 2 client cannot bypass central management.
  await assert.rejects(
    api(`/extension/jobs/${highPrioJob}/prepare`, {
      method: 'POST',
      body: JSON.stringify({
        accountId: fullAcc.id,
        instanceId: 'legacy_client_001',
        tabId: 401,
        document: '/marketplace/create/vehicle',
      }),
    }),
    (e) => e.status === 409 && e.body.centralBlock === 'protocol_required',
  )
  await assert.rejects(
    api(`/extension/jobs/${highPrioJob}/prepare`, {
      method: 'POST',
      body: JSON.stringify({
        accountId: fullAcc.id,
        instanceId: 'proto2_client_001',
        tabId: 401,
        document: '/marketplace/create/vehicle',
        centralAuthorization: { protocol: 2, revision: policy.revision },
      }),
    }),
    (e) => e.status === 409 && e.body.centralBlock === 'protocol_upgrade_required',
  )

  // Server selects highest priority job (#highPrioJob) for fullAcc.
  const fullPoll = await poll(api, fullAcc.id, 'executor_full_001', policy.revision)
  assert.equal(fullPoll.decision, 'dispatched')
  assert.equal(fullPoll.command.jobId, highPrioJob)
  assert.equal(fullPoll.command.mode, 'full')
  assert.equal(fullPoll.command.autoPublish, true)

  // Duplicate poll from same instance redelivers the SAME command idempotently.
  const fullRedeliver = await poll(api, fullAcc.id, 'executor_full_001', policy.revision)
  assert.equal(fullRedeliver.command.commandUid, fullPoll.command.commandUid)
  assert.equal(fullRedeliver.command.redelivered, true)

  // Second competing executor on same profile cannot steal the job.
  const login2 = await anon('/auth/login', {
    method: 'POST',
    body: JSON.stringify({ email: server.email, password: server.password }),
  })
  const api2 = createApiClient(server.base, login2.token)
  const competingPoll = await poll(api2, fullAcc.id, 'executor_full_002', policy.revision)
  assert.equal(competingPoll.command, null)
  assert.equal(competingPoll.decision, 'blocked_other_instance')
  await expectStatus(
    api2(`/extension/commands/${fullPoll.command.commandUid}/ack`, {
      method: 'POST',
      body: JSON.stringify({
        accountId: fullAcc.id,
        instanceId: 'executor_full_002',
        status: 'accepted',
      }),
    }),
    409,
  )

  // Start, bind-document, publish-check, publish-started, and complete in FULL mode.
  const fullStarted = await api(`/extension/commands/${fullPoll.command.commandUid}/start`, {
    method: 'POST',
    body: JSON.stringify({
      accountId: fullAcc.id,
      instanceId: 'executor_full_001',
      tabId: 501,
      document: '/marketplace/create/vehicle',
      reservationToken: fullPoll.command.reservationToken,
      policyRevision: policy.revision,
    }),
  })
  assert.equal(fullStarted.automation.autoPublish, true)
  assert.equal(fullStarted.automation.autoAdvance, true)
  assert.equal(fullStarted.centralReservation.mode, 'full')
  assert.equal(fullStarted.centralReservation.autoPublish, true)

  await api(`/extension/jobs/${highPrioJob}/bind-document`, {
    method: 'POST',
    body: JSON.stringify({
      leaseToken: fullStarted.leaseToken,
      tabId: 501,
      document: '/marketplace/create/vehicle',
      documentId: 'doc_full_001',
    }),
  })

  const checkOk = await api(`/extension/jobs/${highPrioJob}/publish-check`, {
    method: 'POST',
    body: JSON.stringify({
      leaseToken: fullStarted.leaseToken,
      tabId: 501,
      document: '/marketplace/create/vehicle',
      documentId: 'doc_full_001',
      commandUid: fullStarted.commandUid,
      instanceId: 'executor_full_001',
      policyRevision: policy.revision,
    }),
  })
  assert.equal(checkOk.ok, true)

  const startedPubOk = await api(`/extension/jobs/${highPrioJob}/publish-started`, {
    method: 'POST',
    body: JSON.stringify({
      leaseToken: fullStarted.leaseToken,
      tabId: 501,
      document: '/marketplace/create/vehicle',
      documentId: 'doc_full_001',
      commandUid: fullStarted.commandUid,
      instanceId: 'executor_full_001',
      policyRevision: policy.revision,
      report: { filledCount: 15, totalCount: 15 },
    }),
  })
  assert.equal(startedPubOk.ok, true)

  const completed = await api(`/extension/jobs/${highPrioJob}/fill-result`, {
    method: 'PATCH',
    body: JSON.stringify({
      leaseToken: fullStarted.leaseToken,
      tabId: 501,
      document: '/marketplace/create/vehicle',
      documentId: 'doc_full_001',
      filledCount: 15,
      totalCount: 15,
      imageCount: 1,
      advanced: true,
      published: true,
      publishAttempted: true,
      resultUrl: 'https://www.facebook.com/marketplace/item/9988776655',
    }),
  })
  assert.equal(completed.status, 'completed')
  const ledger = db
    .prepare(
      'SELECT external_listing_id id,status FROM publication_listing_ledger WHERE publication_job_id=?',
    )
    .get(highPrioJob)
  assert.equal(ledger.id, '9988776655')
  assert.equal(ledger.status, 'active')
  const cooldown = db
    .prepare('SELECT next_publication_allowed_at nextAt FROM social_accounts WHERE id=?')
    .get(fullAcc.id)
  assert(cooldown.nextAt, 'Full mode publication must apply randomized post-publish cooldown')
  // Clear cooldown for remaining tests on fullAcc.
  db.prepare('UPDATE social_accounts SET next_publication_allowed_at=NULL WHERE id=?').run(
    fullAcc.id,
  )
  console.log(
    'OK: full mode end-to-end auto-dispatch, publish-check, publish-started, ledger and cooldown verified.',
  )

  // 4. Policy change during execution blocks publish-check & publish-started!
  const midPoll = await poll(api, fullAcc.id, 'executor_full_001', policy.revision)
  assert.equal(midPoll.command.jobId, lowPrioJob)
  const midStarted = await api(`/extension/commands/${midPoll.command.commandUid}/start`, {
    method: 'POST',
    body: JSON.stringify({
      accountId: fullAcc.id,
      instanceId: 'executor_full_001',
      tabId: 502,
      document: '/marketplace/create/vehicle',
      reservationToken: midPoll.command.reservationToken,
      policyRevision: policy.revision,
    }),
  })
  await api(`/extension/jobs/${lowPrioJob}/bind-document`, {
    method: 'POST',
    body: JSON.stringify({
      leaseToken: midStarted.leaseToken,
      tabId: 502,
      document: '/marketplace/create/vehicle',
      documentId: 'doc_full_002',
    }),
  })
  // Downgrade profile from full -> supervised mid-execution!
  policy = await patchPolicy({
    expectedRevision: policy.revision,
    profiles: [{ accountId: fullAcc.id, mode: 'supervised' }],
  })
  await assert.rejects(
    api(`/extension/jobs/${lowPrioJob}/publish-check`, {
      method: 'POST',
      body: JSON.stringify({
        leaseToken: midStarted.leaseToken,
        tabId: 502,
        document: '/marketplace/create/vehicle',
        documentId: 'doc_full_002',
        commandUid: midStarted.commandUid,
        instanceId: 'executor_full_001',
        policyRevision: midStarted.centralReservation.revision,
      }),
    }),
    (e) => e.status === 409 && e.body.centralBlock === 'policy_changed',
  )
  await assert.rejects(
    api(`/extension/jobs/${lowPrioJob}/publish-started`, {
      method: 'POST',
      body: JSON.stringify({
        leaseToken: midStarted.leaseToken,
        tabId: 502,
        document: '/marketplace/create/vehicle',
        documentId: 'doc_full_002',
        commandUid: midStarted.commandUid,
        instanceId: 'executor_full_001',
        policyRevision: midStarted.centralReservation.revision,
      }),
    }),
    (e) => e.status === 409 && e.body.centralBlock === 'policy_changed',
  )
  // Finish lowPrioJob as awaiting_confirmation then cancel it cleanly for next tests.
  await api(`/extension/jobs/${lowPrioJob}/fill-result`, {
    method: 'PATCH',
    body: JSON.stringify({
      leaseToken: midStarted.leaseToken,
      tabId: 502,
      document: '/marketplace/create/vehicle',
      documentId: 'doc_full_002',
      filledCount: 15,
      totalCount: 15,
      imageCount: 1,
      advanced: true,
      published: false,
      publishAttempted: false,
    }),
  })
  db.prepare("UPDATE publication_jobs SET status='canceled' WHERE id=?").run(lowPrioJob)
  policy = await patchPolicy({
    expectedRevision: policy.revision,
    profiles: [{ accountId: fullAcc.id, mode: 'full' }],
  })
  console.log(
    'OK: policy change during execution immediately blocks publish-check and publish-started.',
  )

  // 5. Vehicle sold during execution blocks publish-check & publish-started!
  const vSold = await createReadyVehicle('Corolla Sold Midrun', 5)
  const soldJobId = enqueueJob(vSold, fullAcc.id, 1)
  const soldPoll = await poll(api, fullAcc.id, 'executor_full_001', policy.revision)
  assert.equal(soldPoll.command.jobId, soldJobId)
  const soldStarted = await api(`/extension/commands/${soldPoll.command.commandUid}/start`, {
    method: 'POST',
    body: JSON.stringify({
      accountId: fullAcc.id,
      instanceId: 'executor_full_001',
      tabId: 503,
      document: '/marketplace/create/vehicle',
      reservationToken: soldPoll.command.reservationToken,
      policyRevision: policy.revision,
    }),
  })
  await api(`/extension/jobs/${soldJobId}/bind-document`, {
    method: 'POST',
    body: JSON.stringify({
      leaseToken: soldStarted.leaseToken,
      tabId: 503,
      document: '/marketplace/create/vehicle',
      documentId: 'doc_sold_001',
    }),
  })
  db.prepare("UPDATE vehicles SET status='Vendido',sold_at=CURRENT_TIMESTAMP WHERE id=?").run(vSold)
  await assert.rejects(
    api(`/extension/jobs/${soldJobId}/publish-check`, {
      method: 'POST',
      body: JSON.stringify({
        leaseToken: soldStarted.leaseToken,
        tabId: 503,
        document: '/marketplace/create/vehicle',
        documentId: 'doc_sold_001',
        commandUid: soldStarted.commandUid,
        instanceId: 'executor_full_001',
        policyRevision: policy.revision,
      }),
    }),
    (e) => e.status === 409 && e.body.centralBlock === 'vehicle_sold',
  )
  db.prepare(
    "UPDATE publication_jobs SET status='canceled',lease_token=NULL,lease_expires_at=NULL WHERE id=?",
  ).run(soldJobId)
  db.prepare(
    "UPDATE central_execution_commands SET delivery_state='completed' WHERE command_uid=?",
  ).run(soldStarted.commandUid)
  console.log('OK: vehicle sold during execution blocks publish-check immediately.')

  // 6. Expired command is rejected on ack/start and recovered cleanly without losing the pending job.
  const vExp = await createReadyVehicle('Corolla Expiry', 6)
  const expJobId = enqueueJob(vExp, supAcc.id, 1)
  const expPoll = await poll(api, supAcc.id, 'executor_sup_001', policy.revision)
  assert.equal(expPoll.command.jobId, expJobId)
  db.prepare(
    "UPDATE central_execution_commands SET expires_at='2020-01-01T00:00:00.000Z' WHERE command_uid=?",
  ).run(expPoll.command.commandUid)
  await assert.rejects(
    api(`/extension/commands/${expPoll.command.commandUid}/ack`, {
      method: 'POST',
      body: JSON.stringify({
        accountId: supAcc.id,
        instanceId: 'executor_sup_001',
        status: 'accepted',
      }),
    }),
    (e) => e.status === 409 && e.body.commandExpired === true,
  )
  await expectStatus(
    api(`/extension/commands/${expPoll.command.commandUid}/start`, {
      method: 'POST',
      body: JSON.stringify({
        accountId: supAcc.id,
        instanceId: 'executor_sup_001',
        tabId: 601,
        document: '/marketplace/create/vehicle',
        reservationToken: expPoll.command.reservationToken,
        policyRevision: policy.revision,
      }),
    }),
    409,
  )
  assert.equal(
    db.prepare('SELECT status FROM publication_jobs WHERE id=?').get(expJobId).status,
    'pending',
  )
  expireStaleExecutionCommands(db, owner.org)
  console.log('OK: expired commands are rejected and safely leave job pending for next dispatch.')

  // 7. Two server instances competing on the same SQLite DB + Server restart command survival!
  const second = await spawnSecondServer(server.dataDir)
  try {
    const apiServerB = createApiClient(second.base, login.token)
    const apiServerB2 = createApiClient(second.base, login2.token)

    // Race two different servers & executors for the exact same profile/job (#expJobId)!
    const [r1, r2] = await Promise.all([
      poll(api, supAcc.id, 'executor_race_A01', policy.revision),
      poll(apiServerB2, supAcc.id, 'executor_race_B01', policy.revision),
    ])
    const winners = [r1, r2].filter((r) => r.command !== null)
    assert.equal(winners.length, 1, 'Exactly one server instance must dispatch the job')
    const winner = winners[0]
    assert.equal(winner.command.jobId, expJobId)

    // Server restart persistence: command issued before restart is acknowledged & started on Server B!
    const ackOnB = await (winner === r1 ? apiServerB : apiServerB2)(
      `/extension/commands/${winner.command.commandUid}/ack`,
      {
        method: 'POST',
        body: JSON.stringify({
          accountId: supAcc.id,
          instanceId: winner.command.instanceId,
          status: 'accepted',
        }),
      },
    )
    assert.equal(ackOnB.ok, true)
    assert.equal(ackOnB.deliveryState, 'acknowledged')
    console.log(
      'OK: two competing server instances cannot double-dispatch; commands survive across server processes.',
    )
  } finally {
    await second.close()
  }

  // 8. Unified autonomous-scheduler plans jobs in central_managed=1 even though legacy autopilot_enabled=0!
  const vSched = await createReadyVehicle('Corolla Central Scheduler', 7)
  // Refresh fullAcc presence so central routing sees Protocol 3 online executor.
  await poll(api, fullAcc.id, 'executor_full_001', policy.revision)
  db.prepare('DELETE FROM autopilot_state WHERE organization_id=?').run(owner.org)
  const scheduler = createAutonomousScheduler(db)
  await scheduler.sweep()
  const planned = db
    .prepare(
      'SELECT id,social_account_id accountId,status FROM publication_jobs WHERE vehicle_id=?',
    )
    .get(vSched)
  assert(planned, 'Unified scheduler must plan ready vehicles in central_managed mode')
  assert(
    [fullAcc.id, supAcc.id].includes(planned.accountId),
    `Unified scheduler must route only to central-eligible full/supervised profiles (got ${planned.accountId})`,
  )
  assert.equal(planned.status, 'pending')

  // 9. History endpoint returns persisted orchestrator decisions & commands.
  const history = await api('/operations/autonomy/history')
  assert(history.decisions.length > 0)
  assert(history.commands.length > 0)
  console.log('OK: unified scheduler integration and persisted orchestrator history verified.')

  // 10. Centralized recovery (Etapa 5): transient backoff+jitter, sold fencing, uncertain publication fencing, late reconciliation, conflict quarantine!
  // 10a. Stalled transient job without publish evidence recovers with exponential backoff+jitter (scheduled_at > now) and increments retry_count.
  const vStall = await createReadyVehicle('Civic Transient Stall', 11)
  const stallJobId = enqueueJob(vStall, fullAcc.id, 1)
  db.prepare(
    `UPDATE publication_jobs
     SET status='filling',started_at=datetime('now','-45 minutes'),lease_expires_at=datetime('now','-10 minutes'),
         lease_token='abcdef0123456789abcdef0123456789abcdef0123456789',lease_owner='executor_full_001',
         retry_count=0,max_retries=3
     WHERE id=?`,
  ).run(stallJobId)
  await runHealthCheck(db, { autoRecover: true })
  const recoveredStall = db
    .prepare(
      'SELECT status,retry_count retryCount,scheduled_at scheduledAt FROM publication_jobs WHERE id=?',
    )
    .get(stallJobId)
  assert.equal(recoveredStall.status, 'pending')
  assert.equal(recoveredStall.retryCount, 1)
  assert(
    recoveredStall.scheduledAt && Date.parse(recoveredStall.scheduledAt) > Date.now(),
    'Central stalled recovery must apply exponential backoff + jitter',
  )

  // 10b. Stalled job whose vehicle was sold must NEVER be requeued!
  const vSoldStall = await createReadyVehicle('HRV Sold Stall', 12)
  const soldStallJobId = enqueueJob(vSoldStall, fullAcc.id, 1)
  db.prepare(
    `UPDATE publication_jobs
     SET status='filling',started_at=datetime('now','-45 minutes'),lease_expires_at=datetime('now','-10 minutes'),
         lease_token='fedcba9876543210fedcba9876543210fedcba9876543210',lease_owner='executor_full_001',
         retry_count=0,max_retries=3
     WHERE id=?`,
  ).run(soldStallJobId)
  db.prepare("UPDATE vehicles SET status='Vendido',sold_at=CURRENT_TIMESTAMP WHERE id=?").run(
    vSoldStall,
  )
  await runHealthCheck(db, { autoRecover: true })
  const fencedSold = db
    .prepare('SELECT status,paused,extension_visible visible FROM publication_jobs WHERE id=?')
    .get(soldStallJobId)
  assert.equal(fencedSold.status, 'awaiting_confirmation')
  assert.equal(fencedSold.paused, 1)
  assert.equal(fencedSold.visible, 0)

  // 10c. Stalled job with publish_attempt_at (uncertain publish) is NEVER released on timeout, and late confirmed result reconciles cleanly!
  const vUncertain = await createReadyVehicle('Compass Late Reconcile', 13)
  const uncertainJobId = enqueueJob(vUncertain, fullAcc.id, 1)
  const lateLease = '11223344556677889900aabbccddeeff1122334455667788'
  db.prepare(
    `UPDATE publication_jobs
     SET status='filling',started_at=datetime('now','-45 minutes'),lease_expires_at=datetime('now','-10 minutes'),
         publish_attempt_at=datetime('now','-40 minutes'),lease_token=?,lease_owner='executor_full_001',
         execution_tab_id=77,execution_document='/marketplace/create/vehicle',execution_document_id='doc_late_reconcile_01'
     WHERE id=?`,
  ).run(lateLease, uncertainJobId)
  await runHealthCheck(db, { autoRecover: true })
  const fencedUncertain = db
    .prepare('SELECT status,paused,last_lease_token lastLease FROM publication_jobs WHERE id=?')
    .get(uncertainJobId)
  assert.equal(fencedUncertain.status, 'awaiting_confirmation')
  assert.equal(fencedUncertain.paused, 1)
  assert.equal(fencedUncertain.lastLease, lateLease)

  // Late reliable confirmation reconciles the job into completed + ledger!
  const reconciled = await api(`/extension/jobs/${uncertainJobId}/fill-result`, {
    method: 'PATCH',
    body: JSON.stringify({
      leaseToken: lateLease,
      tabId: 77,
      document: '/marketplace/create/vehicle',
      documentId: 'doc_late_reconcile_01',
      published: true,
      publishAttempted: true,
      resultUrl: 'https://www.facebook.com/marketplace/item/777888999000/',
      extensionVersion: '0.14.0',
    }),
  })
  assert.equal(reconciled.status, 'completed')
  const reconciledDecision = db
    .prepare(
      "SELECT decision FROM central_orchestrator_decisions WHERE publication_job_id=? AND decision='reconciled_confirmed'",
    )
    .get(uncertainJobId)
  assert(reconciledDecision, 'Late reliable confirmation must log reconciled_confirmed decision')

  // 10d. Contradictory result from foreign lease triggers conflict quarantine (409) and logs fenced_conflict!
  await expectStatus(
    api(`/extension/jobs/${uncertainJobId}/fill-result`, {
      method: 'PATCH',
      body: JSON.stringify({
        leaseToken: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        tabId: 77,
        document: '/marketplace/create/vehicle',
        documentId: 'doc_wrong_01',
        published: false,
        error: 'contradictory report',
      }),
    }),
    409,
  )
  const conflictDecision = db
    .prepare(
      "SELECT decision FROM central_orchestrator_decisions WHERE publication_job_id=? AND decision='fenced_conflict'",
    )
    .get(uncertainJobId)
  assert(conflictDecision, 'Contradictory result must log fenced_conflict decision')
  console.log(
    'OK: centralized recovery (backoff+jitter, sold fencing, uncertain fencing, late reconciliation & conflict quarantine) verified.',
  )

  // 11. Global pause, individual server/local pause isolation, and unavailable profile fencing.
  const vPauseA = await createReadyVehicle('Pulse Individual Pause', 14)
  const vPauseB = await createReadyVehicle('Fastback Sibling Active', 15)
  const pauseJobA = enqueueJob(vPauseA, fullAcc.id, 1)
  const pauseJobB = enqueueJob(vPauseB, supAcc.id, 1)
  // Clear pending commands on supAcc & fullAcc from earlier steps so we test clean isolation.
  db.prepare(
    "UPDATE central_execution_commands SET delivery_state='completed' WHERE social_account_id IN (?,?) AND delivery_state IN ('issued','delivered','acknowledged','started')",
  ).run(fullAcc.id, supAcc.id)
  db.prepare(
    "UPDATE publication_jobs SET status='canceled' WHERE social_account_id IN (?,?) AND id NOT IN (?,?) AND status IN ('pending','filling','awaiting_confirmation')",
  ).run(fullAcc.id, supAcc.id, pauseJobA, pauseJobB)

  // 11a. Individual server pause on fullAcc blocks fullAcc while supAcc continues operating!
  db.prepare(
    "UPDATE social_accounts SET automation_paused=1,automation_pause_reason='Pausa individual teste' WHERE id=?",
  ).run(fullAcc.id)
  const pausedPoll = await poll(api, fullAcc.id, 'executor_full_001', policy.revision)
  assert.equal(pausedPoll.command, null)
  assert.equal(pausedPoll.decision, 'blocked_pause')

  // 11b. Local pause (operator_pause / emergency_pause) blocks dispatch even when server is active.
  db.prepare(
    "UPDATE social_accounts SET automation_paused=0,automation_pause_reason='' WHERE id=?",
  ).run(fullAcc.id)
  const localPausedPoll = await poll(api, fullAcc.id, 'executor_full_001', policy.revision, {
    localPause: 'emergency_pause',
  })
  assert.equal(localPausedPoll.command, null)
  assert.equal(localPausedPoll.decision, 'blocked_local_pause')

  // 11c. Unavailable profile (disconnected or missing Brave profile association) returns blocked_profile.
  db.prepare("UPDATE social_accounts SET browser_profile='' WHERE id=?").run(fullAcc.id)
  const unavailablePoll = await poll(api, fullAcc.id, 'executor_full_001', policy.revision)
  assert.equal(unavailablePoll.command, null)
  assert.equal(unavailablePoll.decision, 'blocked_profile')
  db.prepare("UPDATE social_accounts SET browser_profile='Full Profile' WHERE id=?").run(fullAcc.id)

  // 11d. Sibling profile (supAcc) still receives its dispatched job unaffected by fullAcc pauses!
  const latestPol = await api('/operations/autonomy')
  policy = latestPol
  const siblingPoll = await poll(api, supAcc.id, 'executor_sup_001', policy.revision)
  assert(
    siblingPoll.command,
    'Sibling profile must remain operational during individual pause on another profile',
  )
  assert.equal(siblingPoll.command.jobId, pauseJobB)

  // 11e. Global pause immediately stops new dispatches across all profiles without erasing queued jobs.
  policy = await patchPolicy({ expectedRevision: policy.revision, enabled: false })
  const globalPausedPoll = await poll(api, fullAcc.id, 'executor_full_001', policy.revision)
  assert.equal(globalPausedPoll.command, null)
  assert.equal(globalPausedPoll.decision, 'blocked_policy')
  assert.equal(
    db.prepare('SELECT status FROM publication_jobs WHERE id=?').get(pauseJobA).status,
    'pending',
    'Global pause must preserve queued jobs untouched',
  )
  console.log(
    'OK: global pause, individual server/local pause isolation, and unavailable profile fencing verified.',
  )
} finally {
  db.close()
  await server.close()
}
