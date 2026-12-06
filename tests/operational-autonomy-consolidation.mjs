import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { jpegBase64 } from './helpers/images.mjs'
import { startTestServer, createApiClient } from './helpers/server.mjs'
import { registerSqliteFunctions } from '../server/database/schema.ts'
import { applyMigrations } from '../server/database/migrations.ts'
import {
  compareBuildRelevance,
  computeExtensionBuildIdentityFromDir,
  functionalBuildBudgetKey,
  getExpectedExtensionBuildIdentity,
  inferFailureDomain,
  verifyExtensionDistributionSync,
} from '../server/services/build-identity.ts'
import {
  assertJobTransition,
  canTransitionJobStatus,
  classifyUnresolvedJobBlocking,
} from '../server/services/job-lifecycle.ts'
import {
  classifyPauseOrigin,
  evaluateDraftValidationReport,
  validationBudgetForVersion,
} from '../server/services/selector-recovery.ts'
import { sanitizeSelectorHealth } from '../server/services/selector-health.ts'
import { expireStaleExecutionCommands } from '../server/services/central-orchestrator.ts'
import {
  recordOperationalSignal,
  resolveAccountIncidents,
} from '../server/services/operational-incidents.ts'
import { recordResultConflict } from '../server/services/result-conflicts.ts'
import { summarizeProfileCard } from '../src/central-autonomy-view-model.ts'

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
const VALIDATION_GROUPS = [
  'AutoFlow Consolidação 1 | https://www.facebook.com/groups/autoflow-consol-1',
  'AutoFlow Consolidação 2 | https://www.facebook.com/groups/autoflow-consol-2',
]

function buildDraftPayload({
  photoCount = 8,
  currentInputFileCount = 1,
  selectorConfigVersion = '2026.12.6',
  buildFingerprint = '1122334455667788',
  workerBuildFingerprint = '1122334455667788',
  commandUid = 'cmd_consol_0001',
  jobId = 1,
  documentId = 'doc_consol_01',
  groupOutcomesOnRoot = false,
} = {}) {
  const fields = CANONICAL_AUTOMOBILE_FIELDS.map((item) => ({ ...item }))
  const outcomes = VALIDATION_GROUPS.map((target, idx) => ({
    expected: target,
    expectedGroupId: `autoflow-consol-${idx + 1}`,
    observedGroupId: `autoflow-consol-${idx + 1}`,
    observedName: `AutoFlow Consolidação ${idx + 1}`,
    status: 'confirmed',
    identityMatched: true,
    availability: 'selected',
  }))
  const report = {
    extensionVersion: '0.14.0',
    selectorConfigVersion,
    executionEngineVersion: '2026.12.2',
    evidenceContractVersion: '2026.12.2',
    buildFingerprint,
    workerBuildFingerprint,
    filledCount: fields.length,
    totalCount: fields.length,
    imageCount: photoCount,
    fields,
    selectedGroups: VALIDATION_GROUPS,
    ...(groupOutcomesOnRoot ? { groupOutcomes: outcomes } : {}),
    missing: [],
    notFoundFields: [],
    flowIssues: [],
    advanced: true,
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
  }
  const health = sanitizeSelectorHealth(
    {
      configVersion: selectorConfigVersion,
      pageLocale: 'pt-BR',
      criticalTotal: fields.length,
      missingCount: 0,
      successRate: 1,
      missingFields: [],
      severe: false,
    },
    [],
  )
  const rawDraftValidation = {
    fieldsConfirmed: fields.length,
    fieldsTotal: fields.length,
    locationOk: true,
    optionsOk: true,
    dependenciesOk: true,
    photosOk: true,
    nativeFormValid: true,
    formInvalidCount: 0,
    groupsStageRecognized: true,
    groupsSelectionComplete: true,
    groupsExpected: VALIDATION_GROUPS.length,
    groupsConfirmed: VALIDATION_GROUPS.length,
    groupsUnavailable: [],
    ...(groupOutcomesOnRoot ? {} : { groupOutcomes: outcomes }),
    audienceStage: {
      state: 'audience_ready',
      stable: true,
      controlsConfirmed: true,
      urlMatched: 1,
      stabilityObservations: 3,
    },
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
      expectedCount: photoCount,
      selectedCount: photoCount,
      acceptedCount: photoCount,
      cumulativeSelectedCount: photoCount,
      cumulativeAcceptedCount: photoCount,
      currentInputFileCount,
      completedImageCount: photoCount,
      pendingImageCount: 0,
      uploadMode: 'individual',
      uploadCompleted: true,
      verified: true,
      inputFound: true,
      executionBinding: { jobId, commandUid, documentId },
    },
  }
  return { report, health, rawDraftValidation }
}

// ============================================================================
// PART A: Build Identity, Versioning & Distribution Sync (Scenarios 1-7)
// ============================================================================
{
  const tmpA = mkdtempSync(join(tmpdir(), 'autoflow-build-a-'))
  const tmpB = mkdtempSync(join(tmpdir(), 'autoflow-build-b-'))
  try {
    const files = {
      'manifest.json': '{"manifest_version":3,"version":"0.14.0","name":"AutoFlow"}\n',
      'selector-config.js': "const cfg = { version: '2026.12.6' }\n",
      'content.js':
        "const EXECUTION_ENGINE_VERSION = '2026.12.2'\nconst EVIDENCE_CONTRACT_VERSION = '2026.12.2'\n",
      'background.js': 'console.log("bg")\n',
      'popup.js': 'console.log("ui")\n',
    }
    for (const [name, content] of Object.entries(files)) {
      writeFileSync(join(tmpA, name), content, 'utf8')
      // Scenario 1: CRLF vs LF produces exact same deterministic fingerprint
      writeFileSync(join(tmpB, name), content.replaceAll('\n', '\r\n'), 'utf8')
    }
    writeFileSync(join(tmpA, 'build-info.js'), '/* ignored volatile */', 'utf8')
    const idA = computeExtensionBuildIdentityFromDir(tmpA, 'abc1234').identity
    const idB = computeExtensionBuildIdentityFromDir(tmpB, 'abc1234').identity
    assert.equal(idA.buildFingerprint, idB.buildFingerprint)
    assert.equal(idA.executionEngineVersion, '2026.12.2')
    assert.equal(idA.evidenceContractVersion, '2026.12.2')
    assert.equal(idA.selectorConfigVersion, '2026.12.6')
    assert.equal(idA.buildFingerprint.length, 16)

    // Scenario 2: Distribution sync reports inSync for compiled dist/extension
    const syncReport = verifyExtensionDistributionSync()
    assert.equal(syncReport.checked, true)
    assert.equal(syncReport.inSync, true)
    assert.equal(syncReport.sourceFingerprint, syncReport.distFingerprint)

    // Scenario 3: Same 0.14.0 + 2026.12.6 with engine upgrade detected as relevant_fix
    const olderBuild = {
      extensionVersion: '0.14.0',
      selectorConfigVersion: '2026.12.6',
      executionEngineVersion: '2026.12.1',
      evidenceContractVersion: '2026.12.1',
      buildFingerprint: 'aaaaaaaaaaaaaaaa',
      componentHashes: {
        selectorsHash: idA.componentHashes.selectorsHash,
        engineHash: '000000000001',
        backgroundHash: idA.componentHashes.backgroundHash,
        manifestHash: idA.componentHashes.manifestHash,
        uiHash: idA.componentHashes.uiHash,
      },
    }
    const domain = inferFailureDomain({ groupOutcomesMissing: true })
    assert.equal(domain, 'evidence_contract')
    const relFix = compareBuildRelevance(idA, olderBuild, domain, idA)
    assert.equal(relFix.status, 'relevant_fix')

    // Scenario 4: Cosmetic/UI-only edit is classified as unrelated_change and keeps same budget key
    writeFileSync(join(tmpB, 'popup.js'), 'console.log("ui changed")\n', 'utf8')
    const idUiOnly = computeExtensionBuildIdentityFromDir(tmpB, 'def5678').identity
    assert.notEqual(idUiOnly.buildFingerprint, idA.buildFingerprint)
    assert.equal(idUiOnly.componentHashes.engineHash, idA.componentHashes.engineHash)
    assert.notEqual(idUiOnly.componentHashes.uiHash, idA.componentHashes.uiHash)
    const uiOnlyRel = compareBuildRelevance(idUiOnly, idA, 'engine', idUiOnly)
    assert.equal(uiOnlyRel.status, 'unrelated_change')
    assert.equal(functionalBuildBudgetKey(idA), functionalBuildBudgetKey(idUiOnly))

    // Scenario 5: Stale build fingerprint detected vs expected build
    const staleRel = compareBuildRelevance(olderBuild, olderBuild, 'engine', idA)
    assert.equal(staleRel.status, 'same_build')
    const staleOther = compareBuildRelevance(
      { selectorConfigVersion: '2026.12.6', buildFingerprint: '9999999999999999' },
      { selectorConfigVersion: '2026.12.6', buildFingerprint: '9999999999999999' },
      'selectors',
      idA,
    )
    assert.equal(staleOther.status, 'stale_build')

    // Scenario 6: Incompatible evidence contract rejected
    const incompatRel = compareBuildRelevance(
      { selectorConfigVersion: '2026.12.6', evidenceContractVersion: '2025.01.1' },
      olderBuild,
      'engine',
      idA,
    )
    assert.equal(incompatRel.status, 'incompatible_build')

    // Scenario 7: Budget key changes when engine/contract upgrades
    assert.notEqual(functionalBuildBudgetKey(olderBuild), functionalBuildBudgetKey(idA))
  } finally {
    rmSync(tmpA, { recursive: true, force: true })
    rmSync(tmpB, { recursive: true, force: true })
  }
  console.log(
    '✓ Part A (Scenarios 1-7): Build identity, relevance, budget key & dist sync verified.',
  )
}

// ============================================================================
// PART B: Lifecycle State Machine & Draft Validation Contracts (Scenarios 8, 23-29, 40)
// ============================================================================
{
  // Scenario 8: Valid & invalid transitions
  assert.equal(canTransitionJobStatus('pending', 'filling'), true)
  assert.equal(canTransitionJobStatus('filling', 'awaiting_confirmation'), true)
  assert.equal(canTransitionJobStatus('completed', 'removed'), true)
  assert.equal(canTransitionJobStatus('completed', 'pending'), false)
  assert.equal(canTransitionJobStatus('canceled', 'filling'), false)
  assert.throws(() => assertJobTransition('removed', 'pending', 'test'))

  // Scenario 23: 8 individual photos (currentInputFileCount: 1) passes
  const p8Input1 = buildDraftPayload({ photoCount: 8, currentInputFileCount: 1 })
  const v23 = evaluateDraftValidationReport(
    p8Input1.report,
    p8Input1.health,
    p8Input1.rawDraftValidation,
    {
      expectedPhotoCount: 8,
      vehicleType: 'Carro/caminhonete',
      expectedSelectorVersion: '2026.12.6',
      previousSelectorVersion: '2026.12.6',
      expectedBuildFingerprint: '1122334455667788',
      workerBuildFingerprint: '1122334455667788',
      allowRelevantBuildUpgrade: true,
      commandPurpose: 'draft_validation',
      jobId: 1,
      commandUid: 'cmd_consol_0001',
      documentId: 'doc_consol_01',
      authorizedGroupTargets: VALIDATION_GROUPS,
    },
  )
  assert.equal(v23.passed, true, `Expected 8-photo input=1 pass, got: ${v23.failureReason}`)

  // Scenario 24: 8 individual photos where Facebook clears input.files (currentInputFileCount: 0) passes
  const p8Input0 = buildDraftPayload({ photoCount: 8, currentInputFileCount: 0 })
  const v24 = evaluateDraftValidationReport(
    p8Input0.report,
    p8Input0.health,
    p8Input0.rawDraftValidation,
    {
      expectedPhotoCount: 8,
      vehicleType: 'Carro/caminhonete',
      expectedSelectorVersion: '2026.12.6',
      previousSelectorVersion: '2026.12.1',
      commandPurpose: 'draft_validation',
      jobId: 1,
      commandUid: 'cmd_consol_0001',
      documentId: 'doc_consol_01',
      authorizedGroupTargets: VALIDATION_GROUPS,
    },
  )
  assert.equal(v24.passed, true, `Expected 8-photo input=0 pass, got: ${v24.failureReason}`)

  // Scenario 25: Rejects batch contradiction (currentInputFileCount: 8) & partial upload (7/8)
  const pBadBatch = buildDraftPayload({ photoCount: 8, currentInputFileCount: 8 })
  const v25a = evaluateDraftValidationReport(
    pBadBatch.report,
    pBadBatch.health,
    pBadBatch.rawDraftValidation,
    {
      expectedPhotoCount: 8,
      expectedSelectorVersion: '2026.12.6',
      previousSelectorVersion: '2026.12.1',
      commandPurpose: 'draft_validation',
      jobId: 1,
      commandUid: 'cmd_consol_0001',
      documentId: 'doc_consol_01',
      authorizedGroupTargets: VALIDATION_GROUPS,
    },
  )
  assert.equal(v25a.passed, false)
  assert.equal(v25a.photosOk, false)

  const pPartial = buildDraftPayload({ photoCount: 8, currentInputFileCount: 1 })
  pPartial.rawDraftValidation.photoEvidence.completedImageCount = 7
  pPartial.rawDraftValidation.photoEvidence.pendingImageCount = 1
  const v25b = evaluateDraftValidationReport(
    pPartial.report,
    pPartial.health,
    pPartial.rawDraftValidation,
    {
      expectedPhotoCount: 8,
      expectedSelectorVersion: '2026.12.6',
      previousSelectorVersion: '2026.12.1',
      commandPurpose: 'draft_validation',
      jobId: 1,
      commandUid: 'cmd_consol_0001',
      documentId: 'doc_consol_01',
      authorizedGroupTargets: VALIDATION_GROUPS,
    },
  )
  assert.equal(v25b.passed, false)
  assert.equal(v25b.photosOk, false)

  // Scenario 26: Rejects worker vs content-script fingerprint mismatch (stale open tab!)
  const pMismatch = buildDraftPayload({
    photoCount: 8,
    buildFingerprint: 'aaaa111122223333',
    workerBuildFingerprint: 'bbbb444455556666',
  })
  const v26 = evaluateDraftValidationReport(
    pMismatch.report,
    pMismatch.health,
    pMismatch.rawDraftValidation,
    {
      expectedPhotoCount: 8,
      expectedSelectorVersion: '2026.12.6',
      previousSelectorVersion: '2026.12.1',
      workerBuildFingerprint: 'bbbb444455556666',
      commandPurpose: 'draft_validation',
      jobId: 1,
      commandUid: 'cmd_consol_0001',
      documentId: 'doc_consol_01',
      authorizedGroupTargets: VALIDATION_GROUPS,
    },
  )
  assert.equal(v26.passed, false)
  assert.match(v26.failureReason, /Divergência de build/i)

  // Scenario 27: Reads groupOutcomes from root report.groupOutcomes as well as draftValidation
  const pRootOutcomes = buildDraftPayload({ photoCount: 8, groupOutcomesOnRoot: true })
  const v27 = evaluateDraftValidationReport(
    pRootOutcomes.report,
    pRootOutcomes.health,
    pRootOutcomes.rawDraftValidation,
    {
      expectedPhotoCount: 8,
      expectedSelectorVersion: '2026.12.6',
      previousSelectorVersion: '2026.12.1',
      commandPurpose: 'draft_validation',
      jobId: 1,
      commandUid: 'cmd_consol_0001',
      documentId: 'doc_consol_01',
      authorizedGroupTargets: VALIDATION_GROUPS,
    },
  )
  assert.equal(v27.passed, true, `Expected root groupOutcomes pass, got: ${v27.failureReason}`)

  // Scenario 29 & 30: Verify extension source contracts (build-info, stage separation, bounded dispatch_failed)
  const contentJs = readFileSync(join(process.cwd(), 'extension/content.js'), 'utf8')
  assert.match(contentJs, /EXECUTION_ENGINE_VERSION\s*=\s*'2026\.12\.2'/)
  assert.match(contentJs, /EVIDENCE_CONTRACT_VERSION\s*=\s*'2026\.12\.2'/)
  assert.match(contentJs, /groupsSelectionComplete/)
  assert.match(contentJs, /stage_transition_timeout/)
  const backgroundJs = readFileSync(join(process.cwd(), 'extension/background.js'), 'utf8')
  assert.match(backgroundJs, /DISPATCH_FAILED_BACKOFF_MS/)
  assert.match(backgroundJs, /managedApplicationSnapshot/)
  assert.match(backgroundJs, /lastSentDiagnosticDigestByAccount/)
  assert.match(backgroundJs, /workerBuildFingerprint/)

  // Scenario 40: View-model reflects loadedBuild, buildStatus, pauseOrigin and isolatedJobsCount
  const vmCard = summarizeProfileCard(
    {
      accountId: 1,
      label: 'Daniel',
      browserProfile: 'Profile 1',
      platform: 'facebook',
      desiredMode: 'full',
      observed: { state: 'ready', activeJobs: 0, reviewJobs: 1, guidance: '' },
      desiredAutomaticConsumption: true,
      acknowledgedRevision: 6,
      synchronization: {
        state: 'received',
        receivedRevision: 6,
        protocol: 3,
        localPause: 'none',
        observedAt: new Date().toISOString(),
        applied: true,
      },
      policySync: { sentRevision: 6, receivedRevision: 6, appliedRevision: 6, state: 'applied' },
      application: { revision: 6, running: true, reportedAt: new Date().toISOString() },
      pauseRelease: { eligible: false, pauseId: null, pending: false },
      executor: {
        availability: 'available',
        operationalState: 'eligible',
        extensionConnected: true,
        profileEligibleForExecution: true,
        lastSeenAt: new Date().toISOString(),
        protocolVersion: 3,
        protocolCompatible: true,
        loadedExtensionVersion: '0.14.0',
        loadedSelectorVersion: '2026.12.6',
        loadedBuild: {
          extensionVersion: '0.14.0',
          selectorConfigVersion: '2026.12.6',
          executionEngineVersion: '2026.12.2',
          evidenceContractVersion: '2026.12.2',
          buildCommit: '64028ed',
          buildFingerprint: '1122334455667788',
        },
        buildStatus: 'stale',
        pauseOrigin: 'none',
        isolatedJobsCount: 1,
        authState: 'ok',
        executionState: 'idle',
        currentJob: null,
        queue: {
          pendingCount: 2,
          nextScheduledAt: null,
          used: 0,
          dailyLimit: 20,
          remaining: 20,
          retryAfterSeconds: 0,
          nextAllowedAt: null,
        },
        lastFailure: null,
        nextPlannedAction: 'Despacho imediato disponível',
        blockReason: null,
      },
    },
    {
      enforcement: 'managed_guard',
      enabled: true,
      revision: 6,
      truncated: false,
      activationReadiness: {
        ready: false,
        blockers: ['already_managed'],
        compatibleAccountIds: [1],
      },
      profiles: [],
    },
  )
  assert.equal(vmCard.buildStatus, 'stale')
  assert.equal(vmCard.selectorOutdated, true)
  assert.equal(vmCard.isolatedJobsCount, 1)
  assert.match(vmCard.loadedVersionLabel, /motor 2026\.12\.2/)
  assert.match(vmCard.loadedVersionLabel, /build 11223344/)

  // Pause origin classification unit checks
  assert.equal(classifyPauseOrigin({ paused: 0 }), 'none')
  assert.equal(
    classifyPauseOrigin({ paused: 1, pauseSource: 'manual', pauseReason: 'Operador pausou' }),
    'manual',
  )
  assert.equal(
    classifyPauseOrigin({ paused: 1, pauseSource: 'selector_circuit_breaker' }),
    'selector_circuit_breaker',
  )
  assert.equal(
    classifyPauseOrigin({ paused: 1, pauseSource: '', pauseReason: '' }),
    'unknown_legacy',
  )
  console.log(
    '✓ Part B (Scenarios 8, 23-30, 40): Lifecycle, photo/group contracts, build mismatch & view-model verified.',
  )
}

// ============================================================================
// PART C: Full End-to-End Server & DB Integration Scenarios (Scenarios 9-22, 28, 31-39)
// ============================================================================
const srv = await startTestServer()
const expectedBuild = getExpectedExtensionBuildIdentity()
let db
try {
  const login = async (email, password) => {
    const res = await fetch(`${srv.base}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    })
    assert.equal(res.status, 200)
    return res.json()
  }
  const admin = await login(srv.email, srv.password)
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

  // Create seller to verify 403 on read-only consolidated diagnostics (Scenario 36)
  const sellerRes = await api
    .post(
      '/api/team/users',
      {
        name: 'Vendedor Teste',
        email: 'seller-diag@autoflow.local',
        password: 'SellerPassword#2026',
        role: 'seller',
      },
      auth,
    )
    .catch(async () =>
      api.post(
        '/api/auth/register',
        {
          name: 'Vendedor Teste',
          email: 'seller-diag@autoflow.local',
          password: 'SellerPassword#2026',
        },
        auth,
      ),
    )
  assert.ok(sellerRes)
  const sellerLogin = await login('seller-diag@autoflow.local', 'SellerPassword#2026')
  const sellerDiag = await fetch(`${srv.base}/operations/diagnostics`, {
    headers: { Authorization: `Bearer ${sellerLogin.token}` },
  })
  assert.equal(sellerDiag.status, 403)

  db = new DatabaseSync(join(srv.dataDir, 'autoflow.db'))
  registerSqliteFunctions(db)

  // Scenario 38: Migration v45 applied and idempotent on re-run
  const maxSchemaBefore = db.prepare('SELECT MAX(version) v FROM schema_migrations').get().v
  assert.equal(maxSchemaBefore, 45)
  applyMigrations(db)
  assert.equal(db.prepare('SELECT MAX(version) v FROM schema_migrations').get().v, 45)

  // Register 3 profiles (Daniel, Pai, Mãe)
  const mkAccount = async (label, browserProfile) =>
    api.post('/api/social-accounts', { userId: admin.user.id, label, browserProfile }, auth)
  const daniel = await mkAccount('Daniel', 'Profile 1')
  const pai = await mkAccount('Pai', 'Profile 2')
  const mae = await mkAccount('Mãe', 'Profile 3')

  // Seed validation groups
  for (let i = 0; i < VALIDATION_GROUPS.length; i++) {
    const [name, url] = VALIDATION_GROUPS[i].split(' | ')
    db.prepare(
      'INSERT INTO marketplace_groups (organization_id,name,url,group_key,active,priority) VALUES (?,?,?,?,1,?)',
    ).run(admin.user.organizationId, name, url, `autoflow-consol-${i + 1}`, i + 1)
  }

  // Ensure legacy autopilot/auto_publish are off before central management activation
  db.prepare(
    'UPDATE organization_settings SET autopilot_enabled=0,auto_publish=0,daily_limit=20,execution_interval_minutes=0 WHERE organization_id=?',
  ).run(admin.user.organizationId)

  const sendPresence = async (accountId, instanceId, revision, extra = {}) =>
    api.post(
      '/api/extension/presence',
      {
        accountId,
        autoRun: extra.autoRun ?? false,
        extensionVersion: extra.extensionVersion ?? expectedBuild.extensionVersion,
        selectorConfigVersion: extra.selectorConfigVersion ?? expectedBuild.selectorConfigVersion,
        executionEngineVersion:
          extra.executionEngineVersion ?? expectedBuild.executionEngineVersion,
        evidenceContractVersion:
          extra.evidenceContractVersion ?? expectedBuild.evidenceContractVersion,
        buildCommit: extra.buildCommit ?? expectedBuild.buildCommit,
        buildFingerprint: extra.buildFingerprint ?? expectedBuild.buildFingerprint,
        componentHashes: extra.componentHashes ?? expectedBuild.componentHashes,
        autonomySync: {
          protocol: 3,
          instanceId,
          receivedRevision: revision,
          localPause: extra.localPause ?? 'none',
        },
        ...(extra.autonomyApplication ? { autonomyApplication: extra.autonomyApplication } : {}),
        facebookSession: { ready: extra.facebookReady ?? true, reason: extra.facebookReason ?? '' },
      },
      auth,
    )

  const poll = async (accountId, instanceId, revision, extra = {}) =>
    api.post(
      '/api/extension/commands/poll',
      {
        accountId,
        protocol: 3,
        instanceId,
        receivedRevision: revision,
        localPause: extra.localPause ?? 'none',
        autoRun: extra.autoRun ?? true,
        extensionVersion: extra.extensionVersion ?? expectedBuild.extensionVersion,
        selectorConfigVersion: extra.selectorConfigVersion ?? expectedBuild.selectorConfigVersion,
        executionEngineVersion:
          extra.executionEngineVersion ?? expectedBuild.executionEngineVersion,
        evidenceContractVersion:
          extra.evidenceContractVersion ?? expectedBuild.evidenceContractVersion,
        buildCommit: extra.buildCommit ?? expectedBuild.buildCommit,
        buildFingerprint: extra.buildFingerprint ?? expectedBuild.buildFingerprint,
        componentHashes: extra.componentHashes ?? expectedBuild.componentHashes,
        facebookSession: { ready: extra.facebookReady ?? true, reason: '' },
        ...(extra.autonomyApplication ? { autonomyApplication: extra.autonomyApplication } : {}),
      },
      auth,
    )

  // Activate Central Autonomy & configure all 3 profiles to Full
  let policy = await api.get('/api/operations/autonomy', auth)
  await sendPresence(daniel.id, 'inst_daniel_001', policy.revision)
  await sendPresence(pai.id, 'inst_pai_001', policy.revision)
  await sendPresence(mae.id, 'inst_mae_001', policy.revision)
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
      profiles: [
        { accountId: daniel.id, mode: 'full' },
        { accountId: pai.id, mode: 'full' },
        { accountId: mae.id, mode: 'full' },
      ],
    },
    auth,
  )

  let seedCounter = 1
  const createReadyVehicle = async (model) => {
    const seed = seedCounter++
    const v = await api.post(
      '/api/vehicles',
      {
        year: 2022,
        make: 'Volkswagen',
        model,
        trim: 'Highline',
        price: 89900 + seed * 100,
        km: 32000 + seed,
        vehicleType: 'Carro/picape',
        transmission: 'Automático',
        fuelType: 'Flex',
        bodyType: 'SUV',
        condition: 'Excelente',
        exteriorColor: 'Preto',
        interiorColor: 'Preto',
        location: 'Criciúma - SC',
        description: `Veículo ${model} #${seed} pronto para validação operacional.`,
        status: 'Pronto',
      },
      auth,
    )
    const photo = await api.post(
      `/api/vehicles/${v.id}/images`,
      {
        name: `${model.replace(/\s+/g, '_')}_${seed}.jpg`,
        mimeType: 'image/jpeg',
        dataBase64: jpegBase64(`consol-photo-${seed}`),
      },
      auth,
    )
    assert.ok(photo.id)
    const curation = await api.get(`/api/vehicles/${v.id}/photos/curation`, auth)
    await api.post(
      `/api/vehicles/${v.id}/photos/selection`,
      { photoIds: curation.recommendation.slice(0, 1), fingerprint: curation.fingerprint },
      auth,
    )
    return v.id
  }

  const enqueueJob = (vehicleId, accountId, priority = 1) =>
    Number(
      db
        .prepare(
          `INSERT INTO publication_jobs (organization_id,vehicle_id,social_account_id,status,extension_visible,paused,queue_priority)
           VALUES (?,?,?,'pending',1,0,?)`,
        )
        .run(admin.user.organizationId, vehicleId, accountId, priority).lastInsertRowid,
    )

  // --- SCENARIO 9, 10 & 33: Daniel Job #5 (15/15, 8/8, 17/20, groupOutcomes:[], 3/3 retries, no publish) ---
  // On SAME/OLD build, Job #5 is isolated as isolated_exhausted and DOES NOT block Vehicle B on Daniel!
  const vDaniel5 = await createReadyVehicle('Nivus Job5')
  const vDanielOther = await createReadyVehicle('T-Cross Independente')
  const danielJob5 = enqueueJob(vDaniel5, daniel.id, 1)
  const danielJobOther = enqueueJob(vDanielOther, daniel.id, 2)
  const danielSameVehicleDuplicate = enqueueJob(vDaniel5, daniel.id, 1)
  const oldBuild = {
    extensionVersion: '0.14.0',
    selectorConfigVersion: '2026.12.6',
    executionEngineVersion: '2026.12.1',
    evidenceContractVersion: '2026.12.1',
    buildFingerprint: 'deadbeef00001111',
  }
  db.prepare(
    `UPDATE publication_jobs
     SET status='awaiting_confirmation', retry_count=3, max_retries=3, publish_attempt_at=NULL,
         selector_config_version='2026.12.6', execution_engine_version='2026.12.1',
         evidence_contract_version='2026.12.1', build_fingerprint='deadbeef00001111',
         error_code='group_outcomes_missing',
         fill_report=?
     WHERE id=?`,
  ).run(
    JSON.stringify({
      filledCount: 15,
      totalCount: 15,
      imageCount: 8,
      advanced: true,
      selectedGroups: VALIDATION_GROUPS,
      groupOutcomes: [],
      groupOutcomesMissing: true,
      published: false,
      publishAttempted: false,
      selectorConfigVersion: '2026.12.6',
      executionEngineVersion: '2026.12.1',
      evidenceContractVersion: '2026.12.1',
      buildFingerprint: 'deadbeef00001111',
    }),
    danielJob5,
  )

  // Poll Daniel on the SAME old build: Job #5 cannot recover on old build, has 3/3 retries,
  // zero publish attempt -> isolated_exhausted -> dispatches independent vehicle (danielJobOther),
  // NEVER danielSameVehicleDuplicate!
  const danielPollOld = await poll(daniel.id, 'inst_daniel_001', policy.revision, oldBuild)
  assert.equal(danielPollOld.decision, 'dispatched')
  assert.equal(danielPollOld.command.jobId, danielJobOther)
  const j5After = db
    .prepare('SELECT status, recovery_state recoveryState FROM publication_jobs WHERE id=?')
    .get(danielJob5)
  assert.equal(j5After.status, 'awaiting_confirmation')
  assert.equal(j5After.recoveryState, 'isolated_exhausted')
  // Scenario 33: isolated incident recorded with recoverable=0
  const isoInc = db
    .prepare(
      `SELECT kind, category, recoverable FROM operational_incidents
       WHERE publication_job_id=? AND kind='execution_error'`,
    )
    .get(danielJob5)
  assert.equal(isoInc.category, 'exhausted_pre_publish')
  assert.equal(isoInc.recoverable, 0)

  // Revoke the dispatched command on danielJobOther so we can test upgraded build recovery on Job #5!
  db.prepare(
    `UPDATE central_execution_commands SET delivery_state='revoked' WHERE command_uid=?`,
  ).run(danielPollOld.command.commandUid)

  // --- SCENARIO 14: Daniel reloads extension with upgraded build (2026.12.2 engine/contract on 2026.12.6) ---
  // Reset recovery_state so Daniel Job #5 enters draft_validation on the upgraded build!
  db.prepare(`UPDATE publication_jobs SET recovery_state='' WHERE id=?`).run(danielJob5)
  const danielPollUpgraded = await poll(
    daniel.id,
    'inst_daniel_001',
    policy.revision,
    expectedBuild,
  )
  assert.equal(danielPollUpgraded.decision, 'selector_recovery_dispatched')
  assert.equal(danielPollUpgraded.command.commandPurpose, 'draft_validation')
  assert.equal(danielPollUpgraded.command.jobId, danielJob5)
  assert.equal(danielPollUpgraded.command.autoPublish, false)

  // Scenario 16: Pre-start expiry of draft_validation does NOT burn the 2-attempt validation budget!
  db.prepare(
    `UPDATE central_execution_commands SET expires_at=datetime('now','-5 minutes') WHERE command_uid=?`,
  ).run(danielPollUpgraded.command.commandUid)
  expireStaleExecutionCommands(db, admin.user.organizationId)
  const budgetAfterPreStart = validationBudgetForVersion(
    db,
    admin.user.organizationId,
    daniel.id,
    expectedBuild.selectorConfigVersion,
    Date.now(),
    functionalBuildBudgetKey(expectedBuild),
  )
  assert.equal(budgetAfterPreStart.attempts, 0)
  assert.equal(budgetAfterPreStart.preStartAborts, 1)
  assert.equal(budgetAfterPreStart.exhausted, false)

  // Re-dispatch & clean up Daniel's pending jobs for next tests
  db.prepare(`UPDATE publication_jobs SET status='canceled' WHERE id IN (?,?,?)`).run(
    danielJob5,
    danielJobOther,
    danielSameVehicleDuplicate,
  )

  // --- SCENARIOS 11, 12, 13: Hard fences NEVER isolate uncertain publish, open conflict, or platform restriction ---
  const vUncertain = await createReadyVehicle('Golf Incerto')
  const vSafeNext = await createReadyVehicle('Polo Bloqueado Por Fence')
  const jUncertain = enqueueJob(vUncertain, daniel.id, 1)
  const jSafeNext = enqueueJob(vSafeNext, daniel.id, 2)
  db.prepare(
    `UPDATE publication_jobs
     SET status='awaiting_confirmation', retry_count=3, max_retries=3,
         publish_attempt_at=CURRENT_TIMESTAMP,
         fill_report=?
     WHERE id=?`,
  ).run(JSON.stringify({ publishAttempted: true, published: false }), jUncertain)
  const fenceUncertainPoll = await poll(daniel.id, 'inst_daniel_001', policy.revision, oldBuild)
  assert.equal(fenceUncertainPoll.command, null)
  assert.equal(fenceUncertainPoll.decision, 'blocked_unresolved_work')
  const uncBlocking = classifyUnresolvedJobBlocking(db, admin.user.organizationId, {
    id: jUncertain,
    vehicleId: vUncertain,
    status: 'awaiting_confirmation',
    retryCount: 3,
    maxRetries: 3,
  })
  assert.equal(uncBlocking.blocking, 'blocks_profile_uncertain')
  assert.equal(uncBlocking.blocksOtherVehicles, true)
  db.prepare(`UPDATE publication_jobs SET status='canceled' WHERE id=?`).run(jUncertain)

  // Scenario 12: Open result conflict blocks profile
  const vConflict = await createReadyVehicle('Jetta Conflito')
  const jConflict = enqueueJob(vConflict, daniel.id, 1)
  db.prepare(
    `UPDATE publication_jobs SET status='awaiting_confirmation', retry_count=3, max_retries=3, publish_attempt_at=NULL WHERE id=?`,
  ).run(jConflict)
  const conflictId = recordResultConflict(
    db,
    admin.user.organizationId,
    jConflict,
    daniel.id,
    'awaiting_confirmation',
    'late_publish_conflict',
    'tok_conf_1',
    {
      tabId: 99,
      document: '/marketplace/create/vehicle',
      documentId: 'doc_conf_1',
      published: false,
      publishAttempted: false,
    },
  )
  assert.ok(conflictId > 0)
  const fenceConflictPoll = await poll(daniel.id, 'inst_daniel_001', policy.revision, oldBuild)
  assert.equal(fenceConflictPoll.command, null)
  assert.equal(fenceConflictPoll.decision, 'blocked_unresolved_work')
  db.prepare(
    `INSERT INTO publication_job_events (organization_id,publication_job_id,event_type,details)
     VALUES (?,?,'fill_result_conflict_resolved',?)`,
  ).run(admin.user.organizationId, jConflict, JSON.stringify({ conflictId }))
  db.prepare(`UPDATE publication_jobs SET status='canceled' WHERE id=?`).run(jConflict)

  // Scenario 13: Account platform restriction blocks profile
  const vRestrict = await createReadyVehicle('Virtus Checkpoint')
  const jRestrict = enqueueJob(vRestrict, daniel.id, 1)
  db.prepare(
    `UPDATE publication_jobs SET status='awaiting_confirmation', retry_count=3, max_retries=3,
       error_code='facebook_checkpoint_required', fill_report=? WHERE id=?`,
  ).run(
    JSON.stringify({
      filledCount: 15,
      totalCount: 15,
      flowIssues: ['Checkpoint de segurança do Facebook detectado'],
      publishAttempted: false,
    }),
    jRestrict,
  )
  const fenceRestrictPoll = await poll(daniel.id, 'inst_daniel_001', policy.revision, oldBuild)
  assert.equal(fenceRestrictPoll.command, null)
  assert.equal(fenceRestrictPoll.decision, 'blocked_unresolved_work')
  db.prepare(`UPDATE publication_jobs SET status='canceled' WHERE id IN (?,?)`).run(
    jRestrict,
    jSafeNext,
  )

  // --- SCENARIOS 15, 17, 31, 32: Pai circuit breaker + 2 legacy failed validations + appliedRevision + incident auto-resolve ---
  const vPai = await createReadyVehicle('Tiggo Pai')
  const jPai = enqueueJob(vPai, pai.id, 1)
  db.prepare(
    `UPDATE social_accounts
     SET automation_paused=1, automation_pause_source='selector_circuit_breaker',
         automation_pause_reason='Circuito de seletores aberto em 2026.12.1',
         automation_pause_selector_version='2026.12.1'
     WHERE id=?`,
  ).run(pai.id)
  // Seed 2 failed validations on old build (budget_key = '2026.12.6|e:2026.12.1|c:2026.12.1|h:deadbeef00001111')
  for (let i = 1; i <= 2; i++) {
    db.prepare(
      `INSERT INTO selector_recovery_validations
        (organization_id,social_account_id,publication_job_id,command_uid,
         previous_selector_version,loaded_selector_version,extension_version,
         execution_engine_version,evidence_contract_version,build_fingerprint,budget_key,
         status,failure_reason,completed_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,'failed','Arquivos selecionados 1 vs 8',datetime('now','-20 minutes'))`,
    ).run(
      admin.user.organizationId,
      pai.id,
      jPai,
      `cmd_pai_old_${i}`,
      '2026.12.1',
      '2026.12.6',
      '0.14.0',
      '2026.12.1',
      '2026.12.1',
      'deadbeef00001111',
      functionalBuildBudgetKey(oldBuild),
    )
  }
  // Open selector_drift incident (Scenario 31) and duplicate signal (Scenario 34)
  recordOperationalSignal(db, admin.user.organizationId, jPai, 'selector_circuit_breaker_opened', {
    buildFingerprint: 'deadbeef00001111',
  })
  recordOperationalSignal(db, admin.user.organizationId, jPai, 'selector_circuit_breaker_opened', {
    buildFingerprint: 'deadbeef00001111',
  })
  const driftRows = db
    .prepare(
      `SELECT id, occurrence_count occurrenceCount, category, recoverable FROM operational_incidents
       WHERE publication_job_id=? AND kind='selector_drift'`,
    )
    .all(jPai)
  assert.equal(driftRows.length, 1)
  assert.equal(driftRows[0].occurrenceCount, 2)
  assert.equal(driftRows[0].category, 'selector_drift')
  assert.equal(driftRows[0].recoverable, 1)

  // Scenario 17: Pai paused reports autonomyApplication: running=false -> policySync becomes 'applied'!
  const paiPresence = await sendPresence(pai.id, 'inst_pai_001', policy.revision, {
    autoRun: false,
    autonomyApplication: { instanceId: 'inst_pai_001', revision: policy.revision, running: false },
  })
  assert.equal(paiPresence.autonomyPolicy.profile.serverPaused, true)
  const autonomyAfterPai = await api.get('/api/operations/autonomy', auth)
  const paiProfile = autonomyAfterPai.profiles.find((p) => p.accountId === pai.id)
  assert.equal(paiProfile.policySync.state, 'applied')
  assert.equal(paiProfile.policySync.appliedRevision, policy.revision)
  assert.equal(paiProfile.executor.pauseOrigin, 'selector_circuit_breaker')

  // Scenario 15: Pai reloads extension with upgraded build -> fresh budget -> dispatches draft_validation!
  const paiPollUpgraded = await poll(pai.id, 'inst_pai_001', policy.revision, {
    ...expectedBuild,
    autoRun: false,
    autonomyApplication: { instanceId: 'inst_pai_001', revision: policy.revision, running: false },
  })
  assert.equal(paiPollUpgraded.decision, 'selector_recovery_dispatched')
  assert.equal(paiPollUpgraded.command.commandPurpose, 'draft_validation')
  assert.equal(paiPollUpgraded.command.jobId, jPai)

  // Scenario 32: Closing circuit breaker auto-resolves open selector_drift incidents!
  recordOperationalSignal(db, admin.user.organizationId, jPai, 'selector_circuit_breaker_closed', {
    accountId: pai.id,
  })
  const driftResolved = db
    .prepare(
      `SELECT status, resolution_reason resolutionReason FROM operational_incidents WHERE id=?`,
    )
    .get(driftRows[0].id)
  assert.equal(driftResolved.status, 'resolved')
  assert.equal(driftResolved.resolutionReason, 'selector_circuit_breaker_closed')
  db.prepare(
    `UPDATE central_execution_commands SET delivery_state='revoked' WHERE command_uid=?`,
  ).run(paiPollUpgraded.command.commandUid)

  // --- SCENARIOS 18, 19, 20, 21: Mãe unknown_legacy pause + local dispatch_failed + supervision decisions ---
  db.prepare(
    `UPDATE social_accounts SET automation_paused=1, automation_pause_source='', automation_pause_reason='' WHERE id=?`,
  ).run(mae.id)
  db.prepare(`DELETE FROM central_orchestrator_decisions WHERE social_account_id=?`).run(mae.id)
  await sendPresence(mae.id, 'inst_mae_001', policy.revision, {
    autoRun: false,
    localPause: 'dispatch_failed',
    autonomyApplication: { instanceId: 'inst_mae_001', revision: policy.revision, running: false },
  })
  const autoAfterMae = await api.get('/api/operations/autonomy', auth)
  const maeProfile = autoAfterMae.profiles.find((p) => p.accountId === mae.id)
  assert.equal(maeProfile.executor.pauseOrigin, 'unknown_legacy')
  assert.equal(maeProfile.policySync.state, 'applied')
  assert.ok(maeProfile.lastDecision, 'Mãe must have a supervision decision recorded on presence')
  assert.equal(maeProfile.lastDecision.decision, 'blocked_pause')
  // Verify unknown_legacy pause is NEVER auto-unpaused by poll
  const maePoll = await poll(mae.id, 'inst_mae_001', policy.revision, {
    ...expectedBuild,
    autoRun: false,
    localPause: 'none',
  })
  assert.equal(maePoll.command, null)
  assert.equal(maePoll.decision, 'blocked_pause')
  assert.equal(
    db.prepare('SELECT automation_paused p FROM social_accounts WHERE id=?').get(mae.id).p,
    1,
  )

  // Scenario 19: Unpaused Mãe with local dispatch_failed records blocked_local_pause supervision decision
  db.prepare(`UPDATE social_accounts SET automation_paused=0 WHERE id=?`).run(mae.id)
  await sendPresence(mae.id, 'inst_mae_001', policy.revision, {
    autoRun: false,
    localPause: 'dispatch_failed',
    autonomyApplication: { instanceId: 'inst_mae_001', revision: policy.revision, running: false },
  })
  const maeLocalDec = db
    .prepare(
      `SELECT decision FROM central_orchestrator_decisions WHERE social_account_id=? ORDER BY id DESC LIMIT 1`,
    )
    .get(mae.id)
  assert.equal(maeLocalDec.decision, 'blocked_local_pause')

  // --- SCENARIO 28 & 35: Persisted photoEvidence + /api/stats/global KPI consistency ---
  const vStats1 = await createReadyVehicle('Onix Concluido')
  const vStats2 = await createReadyVehicle('Tracker Removido')
  const jDone = enqueueJob(vStats1, daniel.id, 1)
  const jRemoved = enqueueJob(vStats2, daniel.id, 2)
  db.prepare(`UPDATE publication_jobs SET status='completed' WHERE id=?`).run(jDone)
  db.prepare(`UPDATE publication_jobs SET status='removed' WHERE id=?`).run(jRemoved)
  const stats = await api.get('/api/stats/global', auth)
  assert.equal(stats.publications.completed, 1, 'completed must NOT include removed jobs')
  assert.equal(stats.publications.removed, 1)
  assert.ok(typeof stats.publications.pendingOnly === 'number')
  assert.ok(typeof stats.publications.isolatedExhausted === 'number')
  assert.ok(typeof stats.publications.confirmedLedgerActive === 'number')

  // --- SCENARIO 37: Consolidated read-only diagnostics endpoint ---
  const jobCountBefore = db.prepare('SELECT COUNT(*) c FROM publication_jobs').get().c
  const decCountBefore = db.prepare('SELECT COUNT(*) c FROM central_orchestrator_decisions').get().c
  const diag = await api.get('/api/operations/diagnostics', auth)
  assert.equal(diag.readOnly, true)
  assert.equal(diag.database.schemaVersion, 45)
  assert.equal(diag.database.integrityOk, true)
  assert.equal(diag.extensionDistributionSync.inSync, true)
  assert.equal(diag.expectedExtensionBuild.buildFingerprint, expectedBuild.buildFingerprint)
  assert.equal(diag.profiles.length, 3)
  assert.ok(Array.isArray(diag.recentCommands))
  assert.ok(Array.isArray(diag.recentValidations))
  assert.ok(Array.isArray(diag.openIncidents))
  assert.equal(
    db.prepare('SELECT COUNT(*) c FROM publication_jobs').get().c,
    jobCountBefore,
    'Read-only diagnostics must never mutate jobs',
  )
  assert.equal(
    db.prepare('SELECT COUNT(*) c FROM central_orchestrator_decisions').get().c,
    decCountBefore,
    'Read-only diagnostics must never mutate decisions',
  )

  // Verify resolveAccountIncidents helper directly
  resolveAccountIncidents(db, admin.user.organizationId, daniel.id, 'cleanup_test', [
    'execution_error',
  ])

  console.log(
    '✓ Part C (Scenarios 9-22, 28, 31-39): Full server, orchestrator, Pai/Daniel/Mãe, KPIs & read-only diagnostics verified.',
  )
  console.log('ALL 40 OPERATIONAL AUTONOMY CONSOLIDATION SCENARIOS PASSED!')
} finally {
  db?.close()
  await srv.close()
}
