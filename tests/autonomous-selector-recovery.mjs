import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { jpegBase64 } from './helpers/images.mjs'
import { startTestServer, createApiClient } from './helpers/server.mjs'
import { registerSqliteFunctions } from '../server/database/schema.ts'
import { expireStaleExecutionCommands } from '../server/services/central-orchestrator.ts'
import { runHealthCheck } from '../server/services/health-monitor.ts'
import { classifyJobReconciliation } from '../server/services/execution-reconciliation.ts'
import {
  compareSelectorVersions,
  isNewerSelectorVersion,
  getCompiledSelectorConfigVersion,
} from '../server/services/selector-health.ts'
import { MAX_VALIDATION_ATTEMPTS_PER_VERSION } from '../server/services/selector-recovery.ts'
import { summarizeProfileCard } from '../src/central-autonomy-view-model.ts'

// Pure selector version comparison checks.
assert.equal(compareSelectorVersions('2026.12.4', '2026.12.1'), 1)
assert.equal(compareSelectorVersions('2026.12.1', '2026.12.4'), -1)
assert.equal(compareSelectorVersions('2026.12.4', '2026.12.4'), 0)
assert.equal(compareSelectorVersions('unknown', '2026.12.1'), null)
assert.equal(isNewerSelectorVersion('2026.12.4', '2026.12.1'), true)
assert.equal(isNewerSelectorVersion('2026.12.1', '2026.12.1'), false)
assert.equal(isNewerSelectorVersion('', '2026.12.1'), false)
assert.equal(getCompiledSelectorConfigVersion(), '2026.12.4')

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

  const danielAcc = await createAccount('Daniel')
  const paiAcc = await createAccount('Pai')
  const maeAcc = await createAccount('Mae')
  const manualPauseAcc = await createAccount('Pausa Manual')
  const fenceAcc = await createAccount('Fence Incerto')
  const stallAcc = await createAccount('Execucao Travada')
  const failAcc = await createAccount('Falha Persistente')

  for (const acc of [danielAcc, paiAcc, maeAcc, manualPauseAcc, fenceAcc, stallAcc, failAcc]) {
    db.prepare(
      "UPDATE social_accounts SET status='connected',automation_paused=0,last_seen_at=CURRENT_TIMESTAMP WHERE id=?",
    ).run(acc.id)
  }
  db.prepare(
    'UPDATE organization_settings SET autopilot_enabled=0,auto_publish=0,auto_advance=1,execution_interval_minutes=0,daily_limit=20,stuck_timeout_minutes=15 WHERE organization_id=?',
  ).run(owner.org)

  let seedCounter = 1
  async function createReadyVehicle(model) {
    const seed = seedCounter++
    const v = await api('/vehicles', {
      method: 'POST',
      body: JSON.stringify({
        year: 2024,
        make: 'Toyota',
        model,
        trim: 'XEi',
        price: 125000 + seed * 100,
        km: 15000 + seed,
        vehicleType: 'Carro/picape',
        location: 'Criciúma - SC',
        transmission: 'Automático',
        fuelType: 'Flex',
        bodyType: 'Sedã',
        condition: 'Excelente',
        exteriorColor: 'Branco',
        interiorColor: 'Preto',
        description: `Veículo ${model} #${seed} para teste de recuperação autônoma de seletores.`,
        status: 'Pronto',
      }),
    })
    await api(`/vehicles/${v.id}/images`, {
      method: 'POST',
      body: JSON.stringify({
        name: `foto-${seed}.jpg`,
        mimeType: 'image/jpeg',
        dataBase64: jpegBase64(`selector-recovery-photo-${seed}`),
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

  const poll = (accountId, instanceId, revision, extra = {}) =>
    api('/extension/commands/poll', {
      method: 'POST',
      body: JSON.stringify({
        accountId,
        instanceId,
        protocol: 3,
        receivedRevision: revision,
        localPause: 'none',
        autoRun: true,
        extensionVersion: '0.14.0',
        facebookSession: { ready: true, reason: '' },
        hasPendingWork: false,
        hasUnresolvedResults: false,
        quarantinedJobIds: [],
        ...extra,
      }),
    })

  // Activate central management and configure all profiles to full mode.
  const initialPolicy = await api('/operations/autonomy')
  await api('/extension/presence', {
    method: 'POST',
    body: JSON.stringify({
      accountId: danielAcc.id,
      autoRun: true,
      extensionVersion: '0.14.0',
      selectorConfigVersion: '2026.12.1',
      facebookSession: { ready: true, reason: '' },
      autonomySync: {
        protocol: 3,
        instanceId: 'executor_daniel_001',
        receivedRevision: initialPolicy.revision,
        localPause: 'none',
      },
    }),
  })
  await api('/operations/autonomy/activate', {
    method: 'POST',
    body: JSON.stringify({
      expectedRevision: initialPolicy.revision,
      confirm: 'activate_managed_stopped',
    }),
  })
  let policy = await api('/operations/autonomy')
  policy = await api('/operations/autonomy', {
    method: 'PATCH',
    body: JSON.stringify({
      expectedRevision: policy.revision,
      enabled: true,
      profiles: [
        { accountId: danielAcc.id, mode: 'full' },
        { accountId: paiAcc.id, mode: 'full' },
        { accountId: maeAcc.id, mode: 'full' },
        { accountId: manualPauseAcc.id, mode: 'full' },
        { accountId: fenceAcc.id, mode: 'full' },
        { accountId: stallAcc.id, mode: 'full' },
        { accountId: failAcc.id, mode: 'full' },
      ],
    }),
  })
  assert.equal(policy.enforcement, 'managed_guard')
  assert.equal(policy.enabled, true)

  // Helper to run ack -> start -> bind-document -> heartbeat on any dispatched command.
  async function startBoundCommand(cmd, instanceId, tabId, documentId) {
    await api(`/extension/commands/${cmd.commandUid}/ack`, {
      method: 'POST',
      body: JSON.stringify({
        accountId: cmd.accountId,
        instanceId,
        status: 'accepted',
        policyRevision: cmd.policyRevision,
      }),
    })
    const started = await api(`/extension/commands/${cmd.commandUid}/start`, {
      method: 'POST',
      body: JSON.stringify({
        accountId: cmd.accountId,
        instanceId,
        tabId,
        document: '/marketplace/create/vehicle',
        reservationToken: cmd.reservationToken,
        policyRevision: cmd.policyRevision,
      }),
    })
    await api(`/extension/jobs/${cmd.jobId}/bind-document`, {
      method: 'POST',
      body: JSON.stringify({
        leaseToken: started.leaseToken,
        tabId,
        document: '/marketplace/create/vehicle',
        documentId,
        commandUid: cmd.commandUid,
        instanceId,
        policyRevision: cmd.policyRevision,
      }),
    })
    return started
  }

  // =========================================================================
  // 1. REAL PRODUCTION SCENARIO — DANIEL (Job #7 in awaiting_confirmation, 14/15 location failure on 2026.12.1)
  // =========================================================================
  const vDaniel = await createReadyVehicle('Corolla Daniel')
  const danielJobId = enqueueJob(vDaniel, danielAcc.id, 1)
  db.prepare(
    `UPDATE publication_jobs
     SET status='awaiting_confirmation', selector_config_version='2026.12.1',
         fill_report=?
     WHERE id=?`,
  ).run(
    JSON.stringify({
      filledCount: 14,
      totalCount: 15,
      imageCount: 1,
      missing: ['Localização'],
      notFoundFields: [],
      advanced: false,
      published: false,
      publishAttempted: false,
      flowIssues: ['Insira uma localização válida.'],
      selectorConfigVersion: '2026.12.1',
    }),
    danielJobId,
  )

  const danielAssessment = classifyJobReconciliation(db, owner.org, danielJobId)
  assert.equal(danielAssessment?.classification, 'pre_publish_fill_failure')
  assert.equal(danielAssessment?.safeForSelectorRecovery, true)
  assert.equal(danielAssessment?.failedSelectorVersion, '2026.12.1')

  // 1a. Compiled repo has 2026.12.4, but Daniel's executor still reports 2026.12.1 -> MUST stay blocked!
  const danielOldPoll = await poll(danielAcc.id, 'executor_daniel_001', policy.revision, {
    selectorConfigVersion: '2026.12.1',
  })
  assert.equal(danielOldPoll.command, null)
  assert.equal(danielOldPoll.decision, 'blocked_unresolved_work')

  // Verify observability reports outdated loaded version truthfully!
  const reportWhileOutdated = await api('/operations/autonomy')
  const danielOutdatedProfile = reportWhileOutdated.profiles.find(
    (p) => p.accountId === danielAcc.id,
  )
  assert.equal(danielOutdatedProfile.executor.loadedSelectorVersion, '2026.12.1')
  assert.equal(danielOutdatedProfile.executor.compiledSelectorVersion, '2026.12.4')
  assert.equal(danielOutdatedProfile.executor.selectorVersionOutdated, true)
  assert.equal(danielOutdatedProfile.executor.recovery.state, 'outdated_extension')
  assert.equal(danielOutdatedProfile.executor.exactBlockCode, 'blocked_extension_outdated')
  const outdatedCard = summarizeProfileCard(danielOutdatedProfile, reportWhileOutdated)
  assert.equal(outdatedCard.selectorOutdated, true)
  assert.match(outdatedCard.loadedVersionLabel, /2026\.12\.1/)
  assert.match(outdatedCard.loadedVersionLabel, /2026\.12\.4/)
  assert.match(outdatedCard.evidenceSummaryLabel || '', /Falha pré-publicação/)

  // 1b. Daniel reloads extension -> executor effectively reports 2026.12.4 -> dispatches draft_validation!
  const danielNewPoll = await poll(danielAcc.id, 'executor_daniel_001', policy.revision, {
    selectorConfigVersion: '2026.12.4',
  })
  assert.equal(danielNewPoll.decision, 'selector_recovery_dispatched')
  assert(danielNewPoll.command)
  assert.equal(danielNewPoll.command.jobId, danielJobId)
  assert.equal(danielNewPoll.command.commandPurpose, 'draft_validation')
  assert.equal(danielNewPoll.command.validationOnly, true)
  assert.equal(danielNewPoll.command.autoPublish, false)

  // Concurrent poll from another instance cannot duplicate the validation command!
  const danielConcurrent = await poll(danielAcc.id, 'executor_daniel_other', policy.revision, {
    selectorConfigVersion: '2026.12.4',
  })
  assert.equal(danielConcurrent.command, null)
  assert.equal(danielConcurrent.decision, 'blocked_other_instance')

  // Start draft validation and verify publish-check & publish-started are HARD BLOCKED!
  const danielStarted = await startBoundCommand(
    danielNewPoll.command,
    'executor_daniel_001',
    101,
    'doc_daniel_val_01',
  )
  assert.equal(danielStarted.automation.validationOnly, true)
  assert.equal(danielStarted.automation.autoPublish, false)
  assert.equal(danielStarted.automation.autoAdvance, true)
  assert.equal(danielStarted.automation.fillGroups, false)

  await expectStatus(
    api(`/extension/jobs/${danielJobId}/publish-check`, {
      method: 'POST',
      body: JSON.stringify({
        leaseToken: danielStarted.leaseToken,
        tabId: 101,
        document: '/marketplace/create/vehicle',
        documentId: 'doc_daniel_val_01',
        commandUid: danielNewPoll.command.commandUid,
        instanceId: 'executor_daniel_001',
        policyRevision: policy.revision,
      }),
    }),
    409,
  )
  await expectStatus(
    api(`/extension/jobs/${danielJobId}/publish-started`, {
      method: 'POST',
      body: JSON.stringify({
        leaseToken: danielStarted.leaseToken,
        tabId: 101,
        document: '/marketplace/create/vehicle',
        documentId: 'doc_daniel_val_01',
        commandUid: danielNewPoll.command.commandUid,
        instanceId: 'executor_daniel_001',
        policyRevision: policy.revision,
        report: { publishAttempted: true },
      }),
    }),
    409,
  )

  // Heartbeat with stage works during validation.
  const valHb = await api(`/extension/jobs/${danielJobId}/heartbeat`, {
    method: 'POST',
    body: JSON.stringify({
      leaseToken: danielStarted.leaseToken,
      tabId: 101,
      document: '/marketplace/create/vehicle',
      documentId: 'doc_daniel_val_01',
      stage: 'validating',
      commandUid: danielNewPoll.command.commandUid,
      instanceId: 'executor_daniel_001',
      policyRevision: policy.revision,
    }),
  })
  assert.equal(valHb.ok, true)

  // Report passing draft validation (15/15, location/options/deps/photos/native/groups OK, zero publish!).
  const danielValResult = await api(`/extension/jobs/${danielJobId}/fill-result`, {
    method: 'PATCH',
    body: JSON.stringify({
      leaseToken: danielStarted.leaseToken,
      tabId: 101,
      document: '/marketplace/create/vehicle',
      documentId: 'doc_daniel_val_01',
      commandUid: danielNewPoll.command.commandUid,
      instanceId: 'executor_daniel_001',
      policyRevision: policy.revision,
      extensionVersion: '0.14.0',
      selectorConfigVersion: '2026.12.4',
      filledCount: 15,
      totalCount: 15,
      imageCount: 1,
      missing: [],
      notFoundFields: [],
      flowIssues: [],
      advanced: true,
      published: false,
      publishAttempted: false,
      draftValidation: {
        fieldsConfirmed: 15,
        fieldsTotal: 15,
        locationOk: true,
        optionsOk: true,
        dependenciesOk: true,
        photosOk: true,
        nativeFormValid: true,
        groupsStageRecognized: true,
        missingFields: [],
      },
    }),
  })
  assert.equal(danielValResult.ok, true)
  assert.equal(danielValResult.status, 'pending')
  assert.equal(danielValResult.draftValidation.passed, true)
  assert.deepEqual(danielValResult.draftValidation.recoveredJobIds, [danielJobId])

  // Verify Daniel's Job #7 is now automatically dispatched in normal Full autonomy mode!
  const danielResumePoll = await poll(danielAcc.id, 'executor_daniel_001', policy.revision, {
    selectorConfigVersion: '2026.12.4',
  })
  assert.equal(danielResumePoll.decision, 'dispatched')
  assert.equal(danielResumePoll.command.jobId, danielJobId)
  assert.equal(danielResumePoll.command.autoPublish, true)
  assert.equal(danielResumePoll.command.commandPurpose, undefined)
  // Clean up Daniel's normal command so it doesn't interfere with later steps.
  db.prepare(
    "UPDATE central_execution_commands SET delivery_state='completed' WHERE command_uid=?",
  ).run(danielResumePoll.command.commandUid)
  console.log(
    '✓ Scenario 1 (Daniel): outdated 2026.12.1 blocked -> 2026.12.4 draft validation -> automatic Full recovery',
  )

  // =========================================================================
  // 2. REAL PRODUCTION SCENARIO — PAI (automation_paused=1 circuit breaker, Job #8 11/15 on 2026.12.1)
  // =========================================================================
  const vPai = await createReadyVehicle('Compass Pai')
  const paiJobId = enqueueJob(vPai, paiAcc.id, 1)
  db.prepare(
    `UPDATE social_accounts
     SET automation_paused=1,
         automation_pause_reason='Possível mudança no formulário do Facebook: Tipo de veículo, Localização, Quilometragem, Combustível.',
         automation_paused_at=CURRENT_TIMESTAMP,
         automation_pause_source='selector_circuit_breaker',
         automation_pause_selector_version='2026.12.1'
     WHERE id=?`,
  ).run(paiAcc.id)
  db.prepare(
    `UPDATE publication_jobs
     SET status='awaiting_confirmation', selector_config_version='2026.12.1', fill_report=?
     WHERE id=?`,
  ).run(
    JSON.stringify({
      filledCount: 11,
      totalCount: 15,
      imageCount: 1,
      missing: ['Tipo de veículo', 'Localização', 'Quilometragem', 'Combustível'],
      notFoundFields: ['Tipo de veículo', 'Localização', 'Quilometragem', 'Combustível'],
      layoutDriftSuspected: true,
      advanced: false,
      published: false,
      publishAttempted: false,
      selectorConfigVersion: '2026.12.1',
    }),
    paiJobId,
  )

  const paiOldPoll = await poll(paiAcc.id, 'executor_pai_001', policy.revision, {
    selectorConfigVersion: '2026.12.1',
  })
  assert.equal(paiOldPoll.decision, 'blocked_pause')
  assert.equal(paiOldPoll.command, null)

  const paiNewPoll = await poll(paiAcc.id, 'executor_pai_001', policy.revision, {
    selectorConfigVersion: '2026.12.4',
  })
  assert.equal(paiNewPoll.decision, 'selector_recovery_dispatched')
  assert.equal(paiNewPoll.command.jobId, paiJobId)
  assert.equal(paiNewPoll.command.commandPurpose, 'draft_validation')
  assert.equal(paiNewPoll.command.autoPublish, false)

  const paiStarted = await startBoundCommand(
    paiNewPoll.command,
    'executor_pai_001',
    102,
    'doc_pai_val_01',
  )
  const paiValResult = await api(`/extension/jobs/${paiJobId}/fill-result`, {
    method: 'PATCH',
    body: JSON.stringify({
      leaseToken: paiStarted.leaseToken,
      tabId: 102,
      document: '/marketplace/create/vehicle',
      documentId: 'doc_pai_val_01',
      commandUid: paiNewPoll.command.commandUid,
      instanceId: 'executor_pai_001',
      policyRevision: policy.revision,
      extensionVersion: '0.14.0',
      selectorConfigVersion: '2026.12.4',
      filledCount: 15,
      totalCount: 15,
      imageCount: 1,
      missing: [],
      notFoundFields: [],
      flowIssues: [],
      advanced: true,
      published: false,
      publishAttempted: false,
      draftValidation: {
        fieldsConfirmed: 15,
        fieldsTotal: 15,
        locationOk: true,
        optionsOk: true,
        dependenciesOk: true,
        photosOk: true,
        nativeFormValid: true,
        groupsStageRecognized: true,
        missingFields: [],
      },
    }),
  })
  assert.equal(paiValResult.draftValidation.passed, true)
  assert.equal(paiValResult.draftValidation.circuitBreakerClosed, true)

  const paiAccountRow = db
    .prepare('SELECT automation_paused paused FROM social_accounts WHERE id=?')
    .get(paiAcc.id)
  assert.equal(paiAccountRow.paused, 0)
  const paiResumePoll = await poll(paiAcc.id, 'executor_pai_001', policy.revision, {
    selectorConfigVersion: '2026.12.4',
  })
  assert.equal(paiResumePoll.decision, 'dispatched')
  assert.equal(paiResumePoll.command.jobId, paiJobId)
  assert.equal(paiResumePoll.command.autoPublish, true)
  db.prepare(
    "UPDATE central_execution_commands SET delivery_state='completed' WHERE command_uid=?",
  ).run(paiResumePoll.command.commandUid)
  console.log(
    '✓ Scenario 2 (Pai): selector circuit breaker + 11/15 review job automatically validated & recovered',
  )

  // =========================================================================
  // 3. REAL PRODUCTION SCENARIO — MÃE (legacy circuit breaker with 7 missing fields on 2026.12.1 + pending Job #4)
  // =========================================================================
  const vMae = await createReadyVehicle('Tracker Mae')
  const maeJobId = enqueueJob(vMae, maeAcc.id, 1)
  // Simulate legacy schema 43 state: automation_pause_source='', pause reason prefix matches circuit breaker,
  // and failure version recorded only in selector_health_events!
  db.prepare(
    `UPDATE social_accounts
     SET automation_paused=1,
         automation_pause_reason='Possível mudança no formulário do Facebook: 7 campos críticos não encontrados.',
         automation_paused_at=CURRENT_TIMESTAMP,
         automation_pause_source='',
         automation_pause_selector_version=''
     WHERE id=?`,
  ).run(maeAcc.id)
  db.prepare(
    `INSERT INTO selector_health_events
      (organization_id,social_account_id,publication_job_id,selector_config_version,page_locale,critical_total,missing_count,success_rate,missing_fields,severe)
     VALUES (?,?,?,'2026.12.1','pt-BR',10,7,0.3,'["Tipo","Ano","Fabricante","Modelo","Km","Preço","Localização"]',1)`,
  ).run(owner.org, maeAcc.id, maeJobId)

  const maePoll = await poll(maeAcc.id, 'executor_mae_001', policy.revision, {
    selectorConfigVersion: '2026.12.4',
  })
  assert.equal(maePoll.decision, 'selector_recovery_dispatched')
  assert.equal(maePoll.command.jobId, maeJobId)
  assert.equal(maePoll.command.commandPurpose, 'draft_validation')
  assert.equal(maePoll.command.autoPublish, false)

  const maeStarted = await startBoundCommand(
    maePoll.command,
    'executor_mae_001',
    103,
    'doc_mae_val_01',
  )
  const maeVal = await api(`/extension/jobs/${maeJobId}/fill-result`, {
    method: 'PATCH',
    body: JSON.stringify({
      leaseToken: maeStarted.leaseToken,
      tabId: 103,
      document: '/marketplace/create/vehicle',
      documentId: 'doc_mae_val_01',
      commandUid: maePoll.command.commandUid,
      instanceId: 'executor_mae_001',
      policyRevision: policy.revision,
      extensionVersion: '0.14.0',
      selectorConfigVersion: '2026.12.4',
      filledCount: 15,
      totalCount: 15,
      imageCount: 1,
      missing: [],
      notFoundFields: [],
      flowIssues: [],
      advanced: true,
      published: false,
      publishAttempted: false,
      draftValidation: {
        fieldsConfirmed: 15,
        fieldsTotal: 15,
        locationOk: true,
        optionsOk: true,
        dependenciesOk: true,
        photosOk: true,
        nativeFormValid: true,
        groupsStageRecognized: true,
        missingFields: [],
      },
    }),
  })
  assert.equal(maeVal.draftValidation.passed, true)
  assert.equal(maeVal.draftValidation.circuitBreakerClosed, true)
  assert.equal(
    db.prepare('SELECT automation_paused paused FROM social_accounts WHERE id=?').get(maeAcc.id)
      .paused,
    0,
  )
  console.log(
    '✓ Scenario 3 (Mãe): legacy circuit breaker + pending job validated & unpaused safely',
  )

  // =========================================================================
  // 4. MANUAL ADMIN PAUSE PRESERVATION (NEVER auto-unpaused by selector update!)
  // =========================================================================
  const vManual = await createReadyVehicle('Civic Pausa Manual')
  enqueueJob(vManual, manualPauseAcc.id, 1)
  await api(`/social-accounts/${manualPauseAcc.id}/automation`, {
    method: 'PATCH',
    body: JSON.stringify({ paused: true, reason: 'Pausa administrativa de rotina.' }),
  })
  const manualPausePoll = await poll(manualPauseAcc.id, 'executor_manual_001', policy.revision, {
    selectorConfigVersion: '2026.12.4',
  })
  assert.equal(manualPausePoll.decision, 'blocked_pause')
  assert.equal(manualPausePoll.command, null)
  assert.equal(
    db
      .prepare(
        'SELECT automation_paused paused, automation_pause_source source FROM social_accounts WHERE id=?',
      )
      .get(manualPauseAcc.id).source,
    'manual',
  )
  console.log('✓ Scenario 4: manual admin pause is never bypassed by selector updates')

  // =========================================================================
  // 5. FULL-HISTORY UNCERTAIN PUBLICATION & PLATFORM RESTRICTION FENCES
  // =========================================================================
  const vUncertain = await createReadyVehicle('HRV Publicacao Incerta')
  const uncertainJobId = enqueueJob(vUncertain, fenceAcc.id, 1)
  // Historical publish_attempted event exists, EVEN THOUGH fill_report looks like a clean pre-publish failure!
  db.prepare(
    `UPDATE publication_jobs
     SET status='awaiting_confirmation', selector_config_version='2026.12.1', fill_report=?
     WHERE id=?`,
  ).run(
    JSON.stringify({
      filledCount: 14,
      totalCount: 15,
      missing: ['Localização'],
      advanced: false,
      published: false,
      publishAttempted: false,
      selectorConfigVersion: '2026.12.1',
    }),
    uncertainJobId,
  )
  db.prepare(
    `INSERT INTO publication_job_events (organization_id,publication_job_id,event_type,details)
     VALUES (?,?,'publish_attempted','{"publishAttempted":true}')`,
  ).run(owner.org, uncertainJobId)

  const uncertainAssessment = classifyJobReconciliation(db, owner.org, uncertainJobId)
  assert.equal(uncertainAssessment?.classification, 'publication_uncertain')
  assert.equal(uncertainAssessment?.publicationMayExist, true)
  assert.equal(uncertainAssessment?.safeForSelectorRecovery, false)

  const fencePoll = await poll(fenceAcc.id, 'executor_fence_001', policy.revision, {
    selectorConfigVersion: '2026.12.4',
  })
  assert.equal(fencePoll.decision, 'blocked_unresolved_work')
  assert.equal(fencePoll.command, null)

  // Platform restriction (Facebook checkpoint) is also never recovered by selector upgrade!
  const vCheckpoint = await createReadyVehicle('Nivus Checkpoint')
  const checkpointJobId = enqueueJob(vCheckpoint, fenceAcc.id, 2)
  db.prepare(
    `UPDATE publication_jobs
     SET status='awaiting_confirmation', error_code='facebook_checkpoint_required',
         selector_config_version='2026.12.1', fill_report=?
     WHERE id=?`,
  ).run(
    JSON.stringify({
      filledCount: 0,
      totalCount: 15,
      advanced: false,
      published: false,
      publishAttempted: false,
      selectorConfigVersion: '2026.12.1',
    }),
    checkpointJobId,
  )
  const cpAssessment = classifyJobReconciliation(db, owner.org, checkpointJobId)
  assert.equal(cpAssessment?.classification, 'platform_restriction')
  assert.equal(cpAssessment?.safeForSelectorRecovery, false)
  console.log(
    '✓ Scenario 5: full-history uncertain publication and platform restriction remain strictly fenced',
  )

  // =========================================================================
  // 6. STUCK EXECUTION (~6h50min JOBS #5 & #6) PREVENTION, STAGE TIMEOUT & HARD DEADLINE RECOVERY
  // =========================================================================
  const vStall = await createReadyVehicle('Onix Travado 6h50')
  const stallJobId = enqueueJob(vStall, stallAcc.id, 1)
  const stallPoll = await poll(stallAcc.id, 'executor_stall_001', policy.revision, {
    selectorConfigVersion: '2026.12.4',
  })
  assert.equal(stallPoll.decision, 'dispatched')
  const stallStarted = await startBoundCommand(
    stallPoll.command,
    'executor_stall_001',
    104,
    'doc_stall_01',
  )

  // 6a. Normal heartbeat with stage succeeds.
  const hb1 = await api(`/extension/jobs/${stallJobId}/heartbeat`, {
    method: 'POST',
    body: JSON.stringify({
      leaseToken: stallStarted.leaseToken,
      tabId: 104,
      document: '/marketplace/create/vehicle',
      documentId: 'doc_stall_01',
      stage: 'filling_fields',
      commandUid: stallPoll.command.commandUid,
      instanceId: 'executor_stall_001',
      policyRevision: policy.revision,
    }),
  })
  assert.equal(hb1.ok, true)

  // 6b. Stage stagnated > 5 min without advancing -> heartbeat REJECTED (409 stage_timeout_exceeded)!
  db.prepare(
    `UPDATE publication_jobs SET execution_stage_updated_at=datetime('now','-6 minutes') WHERE id=?`,
  ).run(stallJobId)
  await expectStatus(
    api(`/extension/jobs/${stallJobId}/heartbeat`, {
      method: 'POST',
      body: JSON.stringify({
        leaseToken: stallStarted.leaseToken,
        tabId: 104,
        document: '/marketplace/create/vehicle',
        documentId: 'doc_stall_01',
        stage: 'filling_fields',
        commandUid: stallPoll.command.commandUid,
        instanceId: 'executor_stall_001',
        policyRevision: policy.revision,
      }),
    }),
    409,
  )

  // 6c. Hard maximum execution deadline exceeded (> 15 min) EVEN WITH LIVE lease_expires_at (zombie heartbeat)!
  db.prepare(
    `UPDATE publication_jobs
     SET started_at=datetime('now','-20 minutes'),
         execution_stage_updated_at=CURRENT_TIMESTAMP,
         lease_expires_at=datetime('now','+2 minutes')
     WHERE id=?`,
  ).run(stallJobId)
  await expectStatus(
    api(`/extension/jobs/${stallJobId}/heartbeat`, {
      method: 'POST',
      body: JSON.stringify({
        leaseToken: stallStarted.leaseToken,
        tabId: 104,
        document: '/marketplace/create/vehicle',
        documentId: 'doc_stall_01',
        stage: 'advancing_stage',
        commandUid: stallPoll.command.commandUid,
        instanceId: 'executor_stall_001',
        policyRevision: policy.revision,
      }),
    }),
    409,
  )

  // Watchdog / orphan reconciler recovers the zombie-lease job cleanly within bounded deadline!
  await runHealthCheck(db, { autoRecover: true })
  const stallAfter = db
    .prepare(
      'SELECT status, retry_count retryCount, scheduled_at scheduledAt, lease_token leaseToken FROM publication_jobs WHERE id=?',
    )
    .get(stallJobId)
  assert.equal(stallAfter.status, 'pending')
  assert.equal(stallAfter.retryCount, 1)
  assert.equal(stallAfter.leaseToken, null)
  assert(
    stallAfter.scheduledAt && Date.parse(stallAfter.scheduledAt) > Date.now(),
    'Recovered stuck job must carry bounded backoff scheduled_at',
  )

  // 6d. Stuck job past hard deadline WITH publish_attempted history -> NEVER retried, FENCED to awaiting_confirmation!
  const vStallUncertain = await createReadyVehicle('T-Cross Travado Ambiguo')
  const stallUncertainId = enqueueJob(vStallUncertain, stallAcc.id, 1)
  db.prepare("UPDATE publication_jobs SET status='canceled' WHERE id=?").run(stallJobId)
  const stallPoll2 = await poll(stallAcc.id, 'executor_stall_001', policy.revision, {
    selectorConfigVersion: '2026.12.4',
  })
  await startBoundCommand(stallPoll2.command, 'executor_stall_001', 105, 'doc_stall_02')
  db.prepare(
    `INSERT INTO publication_job_events (organization_id,publication_job_id,event_type,details)
     VALUES (?,?,'publish_attempted','{"publishAttempted":true}')`,
  ).run(owner.org, stallUncertainId)
  db.prepare(
    `UPDATE publication_jobs
     SET started_at=datetime('now','-25 minutes'), lease_expires_at=datetime('now','+2 minutes')
     WHERE id=?`,
  ).run(stallUncertainId)
  await runHealthCheck(db, { autoRecover: true })
  const stallUncertainAfter = db
    .prepare('SELECT status, paused FROM publication_jobs WHERE id=?')
    .get(stallUncertainId)
  assert.equal(stallUncertainAfter.status, 'awaiting_confirmation')
  assert.equal(stallUncertainAfter.paused, 1)
  console.log(
    '✓ Scenario 6 (Jobs #5 & #6): stage timeout & hard max execution deadline stop 6h50m hangs while fencing uncertain publishes',
  )

  // =========================================================================
  // 7. PERSISTENT VALIDATION FAILURE BACKOFF + RETRY CAP + RESTART RECONCILIATION + DAILY LIMIT
  // =========================================================================
  const vFail = await createReadyVehicle('Kicks Falha Persistente')
  const failJobId = enqueueJob(vFail, failAcc.id, 1)
  db.prepare(
    `UPDATE publication_jobs
     SET status='awaiting_confirmation', selector_config_version='2026.12.1', fill_report=?
     WHERE id=?`,
  ).run(
    JSON.stringify({
      filledCount: 14,
      totalCount: 15,
      missing: ['Localização'],
      advanced: false,
      published: false,
      publishAttempted: false,
      selectorConfigVersion: '2026.12.1',
    }),
    failJobId,
  )

  // Attempt 1 on 2026.12.4 fails location validation -> job remains awaiting_confirmation, backoff starts!
  const failPoll1 = await poll(failAcc.id, 'executor_fail_001', policy.revision, {
    selectorConfigVersion: '2026.12.4',
  })
  assert.equal(failPoll1.decision, 'selector_recovery_dispatched')
  const failStart1 = await startBoundCommand(
    failPoll1.command,
    'executor_fail_001',
    106,
    'doc_fail_01',
  )
  const failRes1 = await api(`/extension/jobs/${failJobId}/fill-result`, {
    method: 'PATCH',
    body: JSON.stringify({
      leaseToken: failStart1.leaseToken,
      tabId: 106,
      document: '/marketplace/create/vehicle',
      documentId: 'doc_fail_01',
      commandUid: failPoll1.command.commandUid,
      instanceId: 'executor_fail_001',
      policyRevision: policy.revision,
      extensionVersion: '0.14.0',
      selectorConfigVersion: '2026.12.4',
      filledCount: 14,
      totalCount: 15,
      imageCount: 1,
      missing: ['Localização'],
      notFoundFields: [],
      flowIssues: ['Insira uma localização válida.'],
      advanced: false,
      published: false,
      publishAttempted: false,
      draftValidation: {
        fieldsConfirmed: 14,
        fieldsTotal: 15,
        locationOk: false,
        optionsOk: true,
        dependenciesOk: true,
        photosOk: true,
        nativeFormValid: false,
        groupsStageRecognized: false,
        missingFields: ['Localização'],
      },
    }),
  })
  assert.equal(failRes1.draftValidation.passed, false)
  assert.equal(failRes1.status, 'awaiting_confirmation')

  // Immediate re-poll must respect backoff (no infinite loop!).
  const failBackoffPoll = await poll(failAcc.id, 'executor_fail_001', policy.revision, {
    selectorConfigVersion: '2026.12.4',
  })
  assert.equal(failBackoffPoll.command, null)
  assert.equal(failBackoffPoll.decision, 'blocked_unresolved_work')

  // Expire backoff window, trigger Attempt 2, and simulate server restart mid-validation!
  db.prepare(
    `UPDATE selector_recovery_validations SET completed_at=datetime('now','-10 minutes') WHERE social_account_id=?`,
  ).run(failAcc.id)
  const failPoll2 = await poll(failAcc.id, 'executor_fail_001', policy.revision, {
    selectorConfigVersion: '2026.12.4',
  })
  assert.equal(failPoll2.decision, 'selector_recovery_dispatched')
  await startBoundCommand(failPoll2.command, 'executor_fail_001', 107, 'doc_fail_02')
  // Simulate crash/restart past deadline: reconcile aborts validation cleanly and restores awaiting_confirmation!
  db.prepare(
    `UPDATE publication_jobs SET started_at=datetime('now','-25 minutes'), lease_expires_at=datetime('now','-1 minute') WHERE id=?`,
  ).run(failJobId)
  expireStaleExecutionCommands(db)
  assert.equal(
    db.prepare('SELECT status FROM publication_jobs WHERE id=?').get(failJobId).status,
    'awaiting_confirmation',
  )

  // Now attempts == MAX_VALIDATION_ATTEMPTS_PER_VERSION (2) on 2026.12.4 -> stopped until 2026.12.5!
  assert.equal(MAX_VALIDATION_ATTEMPTS_PER_VERSION, 2)
  const failExhaustedPoll = await poll(failAcc.id, 'executor_fail_001', policy.revision, {
    selectorConfigVersion: '2026.12.4',
  })
  assert.equal(failExhaustedPoll.command, null)
  assert.equal(failExhaustedPoll.decision, 'blocked_unresolved_work')

  // Loading an even newer selector version (2026.12.5) grants a fresh validation budget!
  const failNextVersionPoll = await poll(failAcc.id, 'executor_fail_001', policy.revision, {
    selectorConfigVersion: '2026.12.5',
  })
  assert.equal(failNextVersionPoll.decision, 'selector_recovery_dispatched')
  assert.equal(failNextVersionPoll.command.commandPurpose, 'draft_validation')
  db.prepare(
    "UPDATE central_execution_commands SET delivery_state='revoked' WHERE command_uid=?",
  ).run(failNextVersionPoll.command.commandUid)

  // Daily limit & operational interval respected on post-recovery normal dispatch!
  db.prepare(
    'UPDATE organization_settings SET daily_limit=1, execution_interval_minutes=30 WHERE organization_id=?',
  ).run(owner.org)
  const vLimit = await createReadyVehicle('Polo Limite Diario')
  const limitDoneId = enqueueJob(vLimit, maeAcc.id, 1)
  db.prepare(
    "UPDATE publication_jobs SET status='completed', started_at=CURRENT_TIMESTAMP, filled_at=CURRENT_TIMESTAMP WHERE id=?",
  ).run(limitDoneId)
  db.prepare(
    `INSERT INTO publication_job_events (organization_id,publication_job_id,event_type,details)
     VALUES (?,?,'filling_started',?)`,
  ).run(owner.org, limitDoneId, JSON.stringify({ accountId: maeAcc.id }))
  const maeCapacityPoll = await poll(maeAcc.id, 'executor_mae_001', policy.revision, {
    selectorConfigVersion: '2026.12.4',
  })
  assert.equal(maeCapacityPoll.command, null)
  assert.equal(maeCapacityPoll.decision, 'blocked_capacity')

  // Raise daily limit to 5 -> operational interval still blocks!
  db.prepare('UPDATE organization_settings SET daily_limit=5 WHERE organization_id=?').run(
    owner.org,
  )
  const maeIntervalPoll = await poll(maeAcc.id, 'executor_mae_001', policy.revision, {
    selectorConfigVersion: '2026.12.4',
  })
  assert.equal(maeIntervalPoll.command, null)
  assert.equal(maeIntervalPoll.decision, 'blocked_interval')

  // Final observability verification on /api/operations/autonomy.
  const finalReport = await api('/operations/autonomy')
  const danielFinal = finalReport.profiles.find((p) => p.accountId === danielAcc.id)
  assert.equal(danielFinal.executor.loadedSelectorVersion, '2026.12.4')
  assert.equal(danielFinal.executor.selectorVersionOutdated, false)
  assert.equal(danielFinal.executor.recovery.lastValidation.status, 'passed')
  assert.equal(danielFinal.executor.recovery.lastValidation.fieldsConfirmed, 15)
  assert.equal(danielFinal.executor.recovery.lastValidation.groupsStageRecognized, true)
  const danielFinalCard = summarizeProfileCard(danielFinal, finalReport)
  assert.match(danielFinalCard.lastValidationLabel, /Aprovada \(15\/15/)

  console.log(
    '✓ Scenario 7: persistent failure cap/backoff, restart reconciliation, daily limits & observability verified',
  )
  console.log('ALL AUTONOMOUS SELECTOR RECOVERY REGRESSION TESTS PASSED')
} finally {
  db.close()
  await server.close()
}
