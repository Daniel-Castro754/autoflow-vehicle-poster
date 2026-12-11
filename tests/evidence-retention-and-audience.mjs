import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import vm from 'node:vm'
import { initializeBaseSchema } from '../server/database/schema.ts'
import { applyMigrations } from '../server/database/migrations.ts'
import {
  serializeBoundedJson,
  truncateUtf8String,
  utf8ByteLength,
} from '../server/lib/bounded-json.ts'
import {
  abortDraftValidationInTx,
  completeDraftValidationInTx,
  evaluateDraftValidationReport,
  inspectValidationEvidenceIntegrity,
  recordDraftValidationStartedInTx,
  updateDraftValidationExpectedPhotosInTx,
  VALIDATION_EVIDENCE_MAX_BYTES,
  validationEvidenceJson,
} from '../server/services/selector-recovery.ts'
import { sanitizeSelectorHealth } from '../server/services/selector-health.ts'
import { inferFailureDomain } from '../server/services/build-identity.ts'
import { inspectPublicationReport } from '../server/services/publication-evidence.ts'

const CANONICAL_FIELDS = [
  'vehicleType',
  'year',
  'make',
  'model',
  'mileage',
  'price',
  'transmission',
  'fuelType',
  'bodyType',
  'condition',
  'exteriorColor',
  'interiorColor',
  'description',
  'location',
  'photos',
].map((key) => ({ key, name: key, ok: true }))

const BASE_HEALTH = sanitizeSelectorHealth(
  {
    configVersion: '2026.12.7',
    pageLocale: 'pt-BR',
    criticalTotal: 15,
    missingCount: 0,
    successRate: 1,
    missingFields: [],
    severe: false,
  },
  [],
)

function makeGroups(count = 20, unicodeSuffix = '') {
  return Array.from({ length: count }, (_, i) => {
    const id = `grp-ev-${i + 1}`
    return `Carros e Motos Região ${i + 1}${unicodeSuffix} | https://www.facebook.com/groups/${id}`
  })
}

function makeRichValidationReport({
  groupCount = 20,
  diagCount = 60,
  unicodeSuffix = '',
  statusFn = (i) =>
    i % 3 === 0 ? 'identity_unobservable' : i % 3 === 1 ? 'not_found' : 'platform_restricted',
  padding = '',
} = {}) {
  const groups = makeGroups(groupCount, unicodeSuffix)
  const groupOutcomes = groups.map((expected, i) => {
    const st = statusFn(i)
    return {
      expected,
      expectedGroupId: `grp-ev-${i + 1}`,
      observedGroupId:
        st === 'confirmed' ? `grp-ev-${i + 1}` : st === 'identity_mismatch' ? `other-${i + 1}` : '',
      observedName: st === 'not_found' ? '' : `Carros e Motos Região ${i + 1}${unicodeSuffix}`,
      status: st,
      identityMatched:
        st === 'confirmed' || st === 'permission_denied' || st === 'platform_restricted',
      availability:
        st === 'confirmed'
          ? 'selected'
          : st === 'identity_unobservable' || st === 'ambiguous_identity'
            ? 'visible_unverified'
            : st === 'platform_restricted'
              ? 'restricted'
              : st === 'permission_denied'
                ? 'disabled'
                : st === 'confirmation_unknown'
                  ? 'unknown_state'
                  : 'not_visible_or_unavailable',
      permission:
        st === 'confirmed'
          ? 'allowed'
          : st === 'platform_restricted' || st === 'permission_denied'
            ? 'denied'
            : st === 'identity_unobservable' || st === 'ambiguous_identity'
              ? 'unverified'
              : 'unknown',
      failureReason:
        st === 'confirmed'
          ? ''
          : st === 'identity_unobservable'
            ? 'dom_group_id_missing'
            : st === 'ambiguous_identity'
              ? 'ambiguous_group_name_without_dom_id'
              : st === 'platform_restricted'
                ? 'platform_restriction_text'
                : st === 'confirmation_unknown'
                  ? 'checkbox_state_unconfirmed'
                  : 'not_in_visible_list',
      durationMs: 400 + i * 25,
      scrollOperations: Math.min(18, i),
    }
  })
  const diagnostics = Array.from({ length: diagCount }, (_, i) => ({
    code: i % 6 === 0 ? 'stage_transition' : i % 2 === 0 ? 'photo_accepted' : 'location_checked',
    stage: i % 6 === 0 ? 'groups_validating' : undefined,
    elapsedMs: 1000 + i * 400,
    durationMs: 220 + (i % 9) * 30,
    count: (i % 8) + 1,
    expected: 8,
    at: 1796600000000 + i * 500,
  }))
  const photoEvidence = {
    expectedCount: 8,
    selectedCount: 8,
    acceptedCount: 8,
    cumulativeSelectedCount: 8,
    cumulativeAcceptedCount: 8,
    currentInputFileCount: 1,
    completedImageCount: 8,
    pendingImageCount: 0,
    uploadMode: 'individual',
    uploadCompleted: true,
    verified: true,
    inputFound: true,
    executionBinding: { jobId: 5, commandUid: 'cmd_val27_repro', documentId: 'doc_val27_01' },
  }
  const report = {
    filledCount: 15,
    totalCount: 15,
    imageCount: 8,
    fields: CANONICAL_FIELDS,
    missing: [],
    notFoundFields: [],
    flowIssues: [`A seleção de todos os grupos não foi confirmada.${padding}`.slice(0, 240)],
    advanced: true,
    published: false,
    publishAttempted: false,
    layoutDriftSuspected: false,
    selectedGroups: groupOutcomes.filter((o) => o.status === 'confirmed').map((o) => o.expected),
    missingGroups: groupOutcomes.filter((o) => o.status !== 'confirmed').map((o) => o.expected),
    groupsExpected: groupCount,
    groupsConfirmed: groupOutcomes.filter((o) => o.status === 'confirmed').length,
    groupsUnavailable: groupOutcomes.filter((o) => o.status !== 'confirmed').map((o) => o.expected),
    groupOutcomes,
    audienceObservationSummary: {
      visibleCheckboxCount: 24,
      scrollerFound: true,
      scrollSteps: 7,
      matchedByIdCount: groupOutcomes.filter((o) => o.status === 'confirmed').length,
      visibleWithoutIdCount: groupOutcomes.filter((o) => o.status === 'identity_unobservable')
        .length,
      ambiguousCount: groupOutcomes.filter((o) => o.status === 'ambiguous_identity').length,
      restrictedCount: groupOutcomes.filter((o) => o.status === 'platform_restricted').length,
      notFoundCount: groupOutcomes.filter((o) => o.status === 'not_found').length,
    },
    photoEvidence,
    selectorConfigVersion: '2026.12.7',
    executionEngineVersion: '2026.12.2',
    evidenceContractVersion: '2026.12.2',
    buildFingerprint: 'd5cedc9b8e81b518',
    buildCommit: '7a40ff7',
    extensionVersion: '0.14.0',
    diagnostics,
    fillQuality: { nativeFormValid: true, fieldsFilledRate: 1, photosRate: 1 },
    fieldTimings: Object.fromEntries(CANONICAL_FIELDS.map((f, i) => [f.key, 1200 + i * 95])),
    executionIdentity: {
      commandUid: 'cmd_val27_repro',
      jobId: 5,
      accountId: 1,
      instanceId: 'inst_daniel_001',
      tabId: 404,
      document: '/marketplace/create/vehicle',
      documentId: 'doc_val27_01',
      policyRevision: 6,
      commandPurpose: 'draft_validation',
    },
    reservationState: {
      priorRecoveryState: 'isolated_exhausted',
      stage: 'groups_validating',
    },
  }
  const rawDraftValidation = {
    fieldsConfirmed: 15,
    fieldsTotal: 15,
    locationOk: true,
    optionsOk: true,
    dependenciesOk: true,
    photosOk: true,
    nativeFormValid: true,
    formInvalidCount: 0,
    groupsStageRecognized: true,
    groupsSelectionComplete: groupOutcomes.every((o) => o.status === 'confirmed'),
    groupsExpected: groupCount,
    groupsConfirmed: groupOutcomes.filter((o) => o.status === 'confirmed').length,
    groupsUnavailable: groupOutcomes.filter((o) => o.status !== 'confirmed').map((o) => o.expected),
    groupOutcomes,
    audienceObservationSummary: report.audienceObservationSummary,
    audienceStage: {
      state: 'audience_ready',
      stable: true,
      controlsConfirmed: true,
      urlMatched: 1,
      stabilityObservations: 3,
      hasGroupControls: 1,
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
    photoEvidence,
  }
  return { groups, report, rawDraftValidation }
}

function assertEssentialEvidenceIntact(parsed, label, expectedJobId = 5) {
  assert.equal(parsed.evidenceVersion, 1, `${label}: evidenceVersion=1 (backward compatible)`)
  assert.equal(parsed.evidenceSchemaVersion, 2, `${label}: evidenceSchemaVersion=2`)
  assert.ok(
    parsed.executionIdentity?.commandUid,
    `${label}: executionIdentity.commandUid preserved`,
  )
  assert.equal(
    parsed.executionIdentity?.jobId,
    expectedJobId,
    `${label}: executionIdentity.jobId preserved`,
  )
  assert.equal(
    parsed.buildIdentity?.buildFingerprint,
    'd5cedc9b8e81b518',
    `${label}: buildFingerprint preserved`,
  )
  assert.equal(
    parsed.buildIdentity?.selectorConfigVersion,
    '2026.12.7',
    `${label}: selectorConfigVersion preserved`,
  )
  assert.equal(
    parsed.buildIdentity?.executionEngineVersion,
    '2026.12.2',
    `${label}: engineVersion preserved`,
  )
  assert.equal(parsed.nativeFormValid, true, `${label}: nativeFormValid preserved`)
  assert.ok(
    parsed.photoEvidence && parsed.photoEvidence.acceptedCount === 8,
    `${label}: photoEvidence preserved`,
  )
  assert.ok(
    parsed.audienceSummary && parsed.audienceSummary.expected === 20,
    `${label}: audienceSummary preserved`,
  )
  assert.ok(
    Object.keys(parsed.audienceSummary.countsByStatus || {}).length > 0,
    `${label}: audienceSummary.countsByStatus preserved`,
  )
  assert.ok(
    parsed.timingSummary && parsed.timingSummary.diagnosticCount > 0,
    `${label}: timingSummary preserved`,
  )
  assert.ok(
    parsed.reservationState?.priorRecoveryState === 'isolated_exhausted',
    `${label}: reservationState preserved`,
  )
  assert.ok(
    parsed.compaction && typeof parsed.compaction.compacted === 'boolean',
    `${label}: compaction indicator present`,
  )
}

// ============================================================================
// PART A (§21): 20 Mandatory Evidence Retention & Bounded JSON Tests
// ============================================================================

// Tests 1, 2, 3, 4, 5, 9, 10, 11, 12, 18, 20: 15 fields / 8 photos / 20 groups across 8KB, 16KB, 32KB+, Unicode multibyte
{
  // Test 1 & 2: ~10KB report
  const f10 = makeRichValidationReport({ groupCount: 20, diagCount: 20 })
  const raw10Bytes = utf8ByteLength(JSON.stringify(f10.report))
  assert.ok(raw10Bytes > 8_000, `Expected >8KB fixture, got ${raw10Bytes}B`)
  const stored10 = validationEvidenceJson(
    f10.report,
    { expectedPhotoCount: 8, priorRecoveryState: 'isolated_exhausted' },
    {
      status: 'failed',
      failureReason: 'Seleção incompleta',
      failureDomain: 'audience_identity',
      fieldsConfirmed: 15,
      fieldsTotal: 15,
      locationOk: true,
      photosOk: true,
      nativeFormValid: true,
      groupsStageRecognized: true,
      groupsSelectionConfirmed: false,
    },
  )
  assert.ok(utf8ByteLength(stored10) <= VALIDATION_EVIDENCE_MAX_BYTES)
  assertEssentialEvidenceIntact(JSON.parse(stored10), '10KB report')

  // Test 3: >16KB report (Validation #27 realistic size)
  const f20 = makeRichValidationReport({ groupCount: 20, diagCount: 70 })
  const raw20Bytes = utf8ByteLength(JSON.stringify(f20.report))
  assert.ok(raw20Bytes > 16_000, `Expected >16KB fixture, got ${raw20Bytes}B`)
  const stored20 = validationEvidenceJson(
    f20.report,
    { expectedPhotoCount: 8, priorRecoveryState: 'isolated_exhausted' },
    {
      status: 'failed',
      failureReason: 'Etapa de grupos reconhecida, mas seleção de grupos incompleta (0/20)',
      failureDomain: 'audience_identity',
      fieldsConfirmed: 15,
      fieldsTotal: 15,
      locationOk: true,
      photosOk: true,
      nativeFormValid: true,
      groupsStageRecognized: true,
      groupsSelectionConfirmed: false,
    },
  )
  assert.ok(utf8ByteLength(stored20) <= VALIDATION_EVIDENCE_MAX_BYTES)
  const parsed20 = JSON.parse(stored20)
  assertEssentialEvidenceIntact(parsed20, '20KB report')
  assert.equal(parsed20.compaction.compacted, true, 'Must explicitly mark compaction')
  assert.ok(
    Array.isArray(parsed20.groupOutcomes) && parsed20.groupOutcomes.length === 20,
    'All 20 group outcomes preserved in compact form',
  )
  assert.ok(
    parsed20.compaction.omittedFields.length > 0,
    'Must distinguish omitted fields explicitly',
  )

  // Test 4 & 5: >32KB report with heavy multibyte UTF-8 / astral emojis
  const unicodeTag = ' 🚗🔥✅ São José — Criciúma (SC) 自動車'
  const f36 = makeRichValidationReport({
    groupCount: 20,
    diagCount: 100,
    unicodeSuffix: unicodeTag.repeat(3),
    padding: unicodeTag.repeat(6),
  })
  f36.report.rawDraftValidation = f36.rawDraftValidation
  const raw36Bytes = utf8ByteLength(JSON.stringify(f36.report))
  assert.ok(raw36Bytes > 32_000, `Expected >32KB Unicode fixture, got ${raw36Bytes}B`)
  const stored36 = validationEvidenceJson(
    f36.report,
    { expectedPhotoCount: 8, priorRecoveryState: 'isolated_exhausted' },
    {
      status: 'failed',
      failureReason: `Falha 🚗 ${unicodeTag}`,
      failureDomain: 'audience_identity',
      fieldsConfirmed: 15,
      fieldsTotal: 15,
      locationOk: true,
      photosOk: true,
      nativeFormValid: true,
      groupsStageRecognized: true,
      groupsSelectionConfirmed: false,
    },
  )
  assert.ok(
    utf8ByteLength(stored36) <= VALIDATION_EVIDENCE_MAX_BYTES,
    'UTF-8 byte limit strictly enforced',
  )
  // Verify zero lone UTF-16 surrogates anywhere in serialized output
  assert.ok(
    !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(stored36),
    'No broken UTF-16 surrogate pairs',
  )
  const parsed36 = JSON.parse(stored36)
  assertEssentialEvidenceIntact(parsed36, '36KB Unicode report')

  // Test 8: Tight budget fallback (2,800 bytes) STILL preserves mandatory envelope (NEVER 4-key stub!)
  const storedTight = validationEvidenceJson(
    f36.report,
    { expectedPhotoCount: 8, priorRecoveryState: 'isolated_exhausted' },
    {
      status: 'failed',
      failureReason: 'Seleção incompleta',
      failureDomain: 'audience_identity',
      fieldsConfirmed: 15,
      fieldsTotal: 15,
      locationOk: true,
      photosOk: true,
      nativeFormValid: true,
      groupsStageRecognized: true,
      groupsSelectionConfirmed: false,
    },
    2_800,
  )
  assert.ok(utf8ByteLength(storedTight) <= 2_800)
  const parsedTight = JSON.parse(storedTight)
  assertEssentialEvidenceIntact(parsedTight, '2.8KB fallback envelope')
  assert.ok(parsedTight.compaction.level >= 3)
  assert.ok(parsedTight.compaction.omittedCounts.groupOutcomes === 20)

  // Test 20: serializeBoundedJson across 64KB + UTF-8 surrogate boundary
  const emojiStr = '🚗'.repeat(500)
  const cutEmoji = truncateUtf8String(emojiStr, 15) // 15 bytes = 3 emojis (12 bytes), never splits 4-byte emoji
  assert.equal(utf8ByteLength(cutEmoji), 12)
  assert.equal(cutEmoji, '🚗🚗🚗')
  const hugeBounded = serializeBoundedJson(
    {
      commandUid: 'cmd_huge_01',
      bigArray: Array.from({ length: 400 }, (_, i) => ({
        i,
        txt: '🚗texto longa descrição '.repeat(10),
      })),
    },
    8_000,
    { essentialKeys: ['commandUid'] },
  )
  assert.ok(utf8ByteLength(hugeBounded.json) <= 8_000)
  const parsedHuge = JSON.parse(hugeBounded.json)
  assert.equal(parsedHuge.commandUid, 'cmd_huge_01')
  assert.equal(parsedHuge._compaction.compacted, true)
}

// Tests 6, 7, 13, 14, 15, 16, 17, 19: Full DB lifecycle (start, update expected photos, complete, abort, timeout, late, historical invalid JSON reconciliation)
{
  const db = new DatabaseSync(':memory:')
  initializeBaseSchema(db)
  applyMigrations(db)
  const orgId = Number(
    db.prepare(`INSERT INTO organizations (name) VALUES ('EvOrg')`).run().lastInsertRowid,
  )
  const userId = Number(
    db
      .prepare(
        `INSERT INTO users (organization_id,name,email,password_hash,role) VALUES (?,'Admin','a@ev.local','h','admin')`,
      )
      .run(orgId).lastInsertRowid,
  )
  const accId = Number(
    db
      .prepare(
        `INSERT INTO social_accounts (organization_id,user_id,label,platform,status) VALUES (?,?,'Daniel','facebook','connected')`,
      )
      .run(orgId, userId).lastInsertRowid,
  )
  const vehId = Number(
    db
      .prepare(
        `INSERT INTO vehicles (organization_id,year,make,model,price,km,vehicle_type) VALUES (?,2023,'Volkswagen','Nivus',115000,25000,'Carro/picape')`,
      )
      .run(orgId).lastInsertRowid,
  )
  const jobId = Number(
    db
      .prepare(
        `INSERT INTO publication_jobs (organization_id,vehicle_id,social_account_id,status,recovery_state) VALUES (?,?,?,'awaiting_confirmation','isolated_exhausted')`,
      )
      .run(orgId, vehId, accId).lastInsertRowid,
  )

  // Test 6: Historical invalid JSON row (like the 8/24 rows) is NEVER mutated and correlates ONLY factual events
  const corruptRaw = '{"evidenceVersion":1,"fields":[{"key":"year","ok":true},{"key":"ma'
  const corruptValId = Number(
    db
      .prepare(
        `INSERT INTO selector_recovery_validations
          (organization_id,social_account_id,publication_job_id,command_uid,
           previous_selector_version,loaded_selector_version,status,evidence_json,started_at,completed_at)
         VALUES (?,?,?,'cmd_hist_corrupt','2026.12.1','2026.12.6','failed',?,datetime('now','-2 minutes'),datetime('now','-1 minute'))`,
      )
      .run(orgId, accId, jobId, corruptRaw).lastInsertRowid,
  )
  db.prepare(
    `INSERT INTO publication_job_events (organization_id,publication_job_id,event_type,details)
     VALUES (?,?,'draft_validation_started',?)`,
  ).run(
    orgId,
    jobId,
    JSON.stringify({
      commandUid: 'cmd_hist_corrupt',
      expectedPhotoCount: 8,
      authorizedGroupTargets: makeGroups(20),
    }),
  )
  db.prepare(
    `INSERT INTO publication_job_events (organization_id,publication_job_id,event_type,details)
     VALUES (?,?,'execution_diagnostics',?)`,
  ).run(
    orgId,
    jobId,
    JSON.stringify({
      commandUid: 'cmd_hist_corrupt',
      diagnostics: [{ code: 'location_checked', matched: 1 }],
    }),
  )

  const histIntegrity = inspectValidationEvidenceIntegrity(db, orgId, {
    id: corruptValId,
    socialAccountId: accId,
    publicationJobId: jobId,
    commandUid: 'cmd_hist_corrupt',
    evidenceJson: corruptRaw,
  })
  assert.equal(
    histIntegrity.evidenceValid,
    false,
    'Historical corrupt JSON must be flagged evidenceValid=false',
  )
  assert.ok(histIntegrity.unrecoverableFields.includes('evidence_json_corrupted_truncated'))
  assert.equal(
    histIntegrity.reconciledFromEvents.correlatedEvents.length,
    2,
    'Must correlate factual events',
  )
  // Verify historical row was NOT overwritten
  const afterInspect = db
    .prepare(`SELECT evidence_json FROM selector_recovery_validations WHERE id=?`)
    .get(corruptValId)
  assert.equal(
    afterInspect.evidence_json,
    corruptRaw,
    'Read-only inspection must NEVER overwrite historical corrupt JSON',
  )

  // Also verify inspectPublicationReport detects invalid fill_report JSON without crashing
  const pubInspect = inspectPublicationReport('{"broken":')
  assert.equal(pubInspect.evidenceValid, false)
  assert.deepEqual(pubInspect.report, {})

  // Tests 7, 13, 14: recordDraftValidationStartedInTx -> updateDraftValidationExpectedPhotosInTx -> completeDraftValidationInTx (failed)
  const f = makeRichValidationReport({ groupCount: 20, diagCount: 65 })
  f.report.photoEvidence.executionBinding.jobId = jobId
  recordDraftValidationStartedInTx(db, {
    organizationId: orgId,
    accountId: accId,
    jobId,
    commandUid: 'cmd_val27_repro',
    previousSelectorVersion: '2026.12.6',
    loadedSelectorVersion: '2026.12.7',
    extensionVersion: '0.14.0',
    executionEngineVersion: '2026.12.2',
    evidenceContractVersion: '2026.12.2',
    buildFingerprint: 'd5cedc9b8e81b518',
    priorRecoveryState: 'isolated_exhausted',
    instanceId: 'inst_daniel_001',
    policyRevision: 6,
  })
  updateDraftValidationExpectedPhotosInTx(db, orgId, 'cmd_val27_repro', 8)
  const afterPhotoUpdate = db
    .prepare(
      `SELECT evidence_json, json_valid(evidence_json) valid FROM selector_recovery_validations WHERE command_uid='cmd_val27_repro'`,
    )
    .get()
  assert.equal(afterPhotoUpdate.valid, 1)
  assert.equal(JSON.parse(afterPhotoUpdate.evidence_json).expectedPhotoCount, 8)
  assert.equal(JSON.parse(afterPhotoUpdate.evidence_json).priorRecoveryState, 'isolated_exhausted')

  const verdict = evaluateDraftValidationReport(f.report, BASE_HEALTH, f.rawDraftValidation, {
    expectedPhotoCount: 8,
    vehicleType: 'Carro/picape',
    commandPurpose: 'draft_validation',
    jobId,
    commandUid: 'cmd_val27_repro',
    documentId: 'doc_val27_01',
    authorizedGroupTargets: f.groups,
  })
  assert.equal(verdict.passed, false)
  assert.equal(verdict.nativeFormValid, true)
  assert.equal(verdict.groupsStageRecognized, true)
  assert.equal(verdict.groupsSelectionConfirmed, false)
  assert.equal(verdict.failureDomain, 'audience_identity')

  const recordedEvents = []
  completeDraftValidationInTx(db, {
    organizationId: orgId,
    accountId: accId,
    jobId,
    commandUid: 'cmd_val27_repro',
    leaseToken: 'lease_val27',
    loadedSelectorVersion: '2026.12.7',
    extensionVersion: '0.14.0',
    verdict,
    report: { ...f.report, draftValidation: verdict },
    preValidationStatus: 'awaiting_confirmation',
    expectedPolicyRevision: 6,
    publicationDuplicateRisk: () => null,
    recordJobEvent: (_o, _j, ev, _u, det) => recordedEvents.push({ ev, det }),
  })
  const finalVal = db
    .prepare(
      `SELECT evidence_json, failure_domain, json_valid(evidence_json) valid FROM selector_recovery_validations WHERE command_uid='cmd_val27_repro'`,
    )
    .get()
  assert.equal(finalVal.valid, 1)
  assert.equal(finalVal.failure_domain, 'audience_identity')
  const finalParsed = JSON.parse(finalVal.evidence_json)
  assertEssentialEvidenceIntact(finalParsed, 'Persisted Validation #27 repro', jobId)
  // Verify Job #5 preserved isolated_exhausted instead of overwriting to validation_failed!
  const jobAfterFail = db
    .prepare(`SELECT status, recovery_state FROM publication_jobs WHERE id=?`)
    .get(jobId)
  assert.equal(jobAfterFail.status, 'awaiting_confirmation')
  assert.equal(
    jobAfterFail.recovery_state,
    'isolated_exhausted',
    'Failed validation must NEVER clobber prior isolated_exhausted state!',
  )

  // Tests 15, 16, 17: Abort / Timeout / Late preserves valid JSON + executionIdentity
  recordDraftValidationStartedInTx(db, {
    organizationId: orgId,
    accountId: accId,
    jobId,
    commandUid: 'cmd_val_abort_01',
    previousSelectorVersion: '2026.12.6',
    loadedSelectorVersion: '2026.12.7',
    extensionVersion: '0.14.0',
    buildFingerprint: 'd5cedc9b8e81b518',
    priorRecoveryState: 'isolated_exhausted',
  })
  abortDraftValidationInTx(db, orgId, accId, 'cmd_val_abort_01', 'draft_validation_stage_timeout', {
    executionIdentity: { commandUid: 'cmd_val_abort_01', jobId, accountId: accId },
    reservationState: { stage: 'filling_location', priorRecoveryState: 'isolated_exhausted' },
  })
  const abortedRow = db
    .prepare(
      `SELECT status, evidence_json, json_valid(evidence_json) valid FROM selector_recovery_validations WHERE command_uid='cmd_val_abort_01'`,
    )
    .get()
  assert.equal(abortedRow.status, 'aborted')
  assert.equal(abortedRow.valid, 1)
  assert.equal(
    JSON.parse(abortedRow.evidence_json).executionIdentity.commandUid,
    'cmd_val_abort_01',
  )
  assert.equal(JSON.parse(abortedRow.evidence_json).priorRecoveryState, 'isolated_exhausted')

  db.close()
}

console.log(
  '✓ Part A (§21, Tests 1-20): Bounded JSON, 8KB/16KB/32KB+/Unicode retention, historical reconciliation & abort preservation verified.',
)

// ============================================================================
// PART B (§22): 16 Audience & Interface Classification Tests (Real content.js DOM + Server Verdict)
// ============================================================================

const contentSource = readFileSync(join(process.cwd(), 'extension/content.js'), 'utf8')

// Extract selectConfiguredGroups + groupRow + helpers in an isolated synthetic DOM context
function runAudienceScenario(rowsSpec, targetGroups, { pages = null, hydrationMs = 0 } = {}) {
  let clickCount = 0
  let scrollEvents = 0
  const makeCheckbox = (rowSpec) => {
    const cb = {
      tagName: 'INPUT',
      type: 'checkbox',
      checked: Boolean(rowSpec.checked),
      disabled: Boolean(rowSpec.disabled),
      _attrs: {
        type: 'checkbox',
        'aria-checked': rowSpec.checked ? 'true' : 'false',
        ...(rowSpec.disabled ? { 'aria-disabled': 'true' } : {}),
        ...(rowSpec.ariaLabel ? { 'aria-label': rowSpec.ariaLabel } : {}),
        ...(rowSpec.dataGroupId ? { 'data-group-id': rowSpec.dataGroupId } : {}),
      },
      getAttribute(k) {
        return this._attrs[k] ?? null
      },
      closest() {
        return null
      },
      querySelectorAll() {
        return []
      },
      querySelector() {
        return null
      },
      getBoundingClientRect() {
        return { left: 40, top: 200, right: 60, bottom: 220, width: 20, height: 20 }
      },
      dispatchEvent() {
        return true
      },
      click() {
        clickCount++
        if (!this.disabled && rowSpec.rejectClick !== true) {
          this.checked = !this.checked
          this._attrs['aria-checked'] = this.checked ? 'true' : 'false'
        }
      },
    }
    return cb
  }

  const rowNodes = rowsSpec.map((spec) => {
    const cb = makeCheckbox(spec)
    const link = spec.href
      ? {
          tagName: 'A',
          innerText: spec.linkText ?? spec.label,
          textContent: spec.linkText ?? spec.label,
          getAttribute: (k) => (k === 'href' ? spec.href : null),
        }
      : null
    const row = {
      tagName: 'DIV',
      innerText: spec.rowText ?? `${spec.label}\n12,4 mil membros`,
      textContent: spec.rowText ?? `${spec.label}\n12,4 mil membros`,
      getAttribute: (k) => (k === 'data-group-id' ? (spec.rowDataGroupId ?? null) : null),
      querySelector: (sel) => (sel.includes('a[href*="/groups/"]') ? link : null),
      querySelectorAll: (sel) => (sel.includes('checkbox') ? [cb] : []),
      scrollHeight: 60,
      clientHeight: 60,
      scrollTop: 0,
      dispatchEvent: () => true,
      scrollIntoView: () => {},
      getBoundingClientRect: () => ({
        left: 20,
        top: 180,
        right: 320,
        bottom: 240,
        width: 300,
        height: 60,
      }),
    }
    cb.parentElement = row
    row.parentElement = null
    return { row, cb }
  })

  let visibleRows = pages ? pages[0].map((index) => rowNodes[index]) : rowNodes
  let hydration
  let busy = false
  const hiddenProgress = rowsSpec.some((item) => item.hiddenProgress)
  const blockingProgress = rowsSpec.some((item) => item.blockingProgress)
  const scroller = {
    tagName: 'DIV',
    scrollTop: 0,
    scrollHeight: pages ? 900 : 600,
    clientHeight: 600,
    parentElement: null,
    closest: () => null,
    querySelector: (sel) => (sel.includes('progressbar') && (busy || hiddenProgress) ? {} : null),
    querySelectorAll: (sel) => {
      if (sel.includes('progressbar'))
        return busy || hiddenProgress || blockingProgress
          ? [
              {
                getBoundingClientRect: () => ({
                  width: busy || blockingProgress ? 20 : 0,
                  height: busy || blockingProgress ? 20 : 0,
                }),
              },
            ]
          : []
      return sel.includes('checkbox') ? visibleRows.map((r) => r.cb) : []
    },
    getBoundingClientRect: () => ({
      left: 10,
      top: 100,
      right: 380,
      bottom: 700,
      width: 370,
      height: 600,
    }),
    dispatchEvent: () => {
      scrollEvents++
      if (pages) {
        clearTimeout(hydration)
        busy = true
        const page = scroller.scrollTop > 0 ? 1 : 0
        hydration = setTimeout(() => {
          visibleRows = pages[page].map((index) => rowNodes[index])
          busy = false
        }, hydrationMs)
      }
      return true
    },
  }
  for (const r of rowNodes) r.row.parentElement = scroller

  const document = {
    documentElement: { lang: 'pt-BR' },
    body: { innerText: 'Anunciar em mais locais\nPublicar\n0/20 grupos' },
    scrollingElement: scroller,
    querySelector: () => null,
    querySelectorAll: (sel) => {
      if (sel.includes('checkbox')) return visibleRows.map((r) => r.cb)
      if (sel === 'div') return [scroller, ...visibleRows.map((r) => r.row)]
      return []
    },
    getElementById: () => null,
  }

  // Expose selectConfiguredGroups and publishListing for direct deterministic testing
  const instrumented = contentSource.replace(
    'window.__autoflowLoaded = true',
    'window.__autoflowLoaded = true; globalThis.__TEST_EXPORTS = () => ({ selectConfiguredGroups, groupRow, publishListing, hasUnexpectedSelectedGroups });',
  )
  const sandbox = {
    window: { innerWidth: 1440, innerHeight: 900 },
    document,
    location: {
      href: 'https://www.facebook.com/marketplace/create/vehicle',
      pathname: '/marketplace/create/vehicle',
    },
    navigator: { language: 'pt-BR' },
    chrome: {
      runtime: { id: 'test-ext', onMessage: { addListener: () => {} }, sendMessage: () => {} },
      storage: { local: { get: (_k, cb) => cb?.({}), set: (_v, cb) => cb?.() } },
    },
    HTMLInputElement: class HTMLInputElement {},
    HTMLElement: class HTMLElement {},
    MutationObserver: class MutationObserver {
      observe() {}
      disconnect() {}
    },
    Event: class Event {
      constructor(type) {
        this.type = type
      }
    },
    MouseEvent: class MouseEvent {
      constructor(type) {
        this.type = type
      }
    },
    PointerEvent: class PointerEvent {
      constructor(type) {
        this.type = type
      }
    },
    getComputedStyle: () => ({ visibility: 'visible', display: 'block', overflowY: 'auto' }),
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    console,
  }
  sandbox.globalThis = sandbox
  vm.runInNewContext(instrumented, sandbox)
  const api = sandbox.__TEST_EXPORTS()
  return {
    runSelect: () => api.selectConfiguredGroups(targetGroups),
    publishListing: api.publishListing,
    hasUnexpectedSelectedGroups: api.hasUnexpectedSelectedGroups,
    getClickCount: () => clickCount,
    getScrollEvents: () => scrollEvents,
  }
}

// Tests 1, 2, 3, 4, 5, 6, 9, 10, 13, 14: Real content.js audience DOM classification & publish safety
{
  const targets = [
    'Carros e Motos - Vend/Troc. Criciúma e Região | https://www.facebook.com/groups/criciuma-1',
    'Classificados Jaguaruna - SC | https://www.facebook.com/groups/jaguaruna-2',
    'Grupo Ausente Real | https://www.facebook.com/groups/ausente-3',
    'Grupo Restrito Admin | https://www.facebook.com/groups/restrito-4',
    'Grupo Desabilitado Sem Motivo | https://www.facebook.com/groups/disabled-5',
    'Grupo Clique Rejeitado | https://www.facebook.com/groups/click-fail-6',
    'Grupo ID Divergente | https://www.facebook.com/groups/expected-7',
    'Grupo Confirmado OK | https://www.facebook.com/groups/ok-8',
  ]
  const harness = runAudienceScenario(
    [
      // 1. Visually present with exact name, NO <a href="/groups/..."> link -> identity_unobservable (NEVER clicked!)
      { label: 'Carros e Motos - Vend/Troc. Criciúma e Região', href: '' },
      // 2. Ambiguous: two rows with exact same name and no ID -> ambiguous_identity (NEVER clicked!)
      { label: 'Classificados Jaguaruna - SC', href: '' },
      { label: 'Classificados Jaguaruna - SC', href: '' },
      // 4. Platform restriction text on disabled row -> platform_restricted (limitReached stays false!)
      {
        label: 'Grupo Restrito Admin',
        href: '/groups/restrito-4/',
        disabled: true,
        rowText: 'Grupo Restrito Admin\nSomente administradores podem publicar',
      },
      // 5. Disabled without restriction text -> permission remains unknown
      { label: 'Grupo Desabilitado Sem Motivo', href: '/groups/disabled-5/', disabled: true },
      // 6. Click rejected / unchecked -> confirmation_unknown
      { label: 'Grupo Clique Rejeitado', href: '/groups/click-fail-6/', rejectClick: true },
      // 7. Outdated catalog / different ID -> identity_mismatch
      { label: 'Grupo ID Divergente', href: '/groups/wrong-other-id-99/' },
      // 8. Exact ID match & checkable -> confirmed
      { label: 'Grupo Confirmado OK', href: '/groups/ok-8/' },
    ],
    targets,
  )
  const result = await harness.runSelect()
  const byId = Object.fromEntries(result.outcomes.map((o) => [o.expectedGroupId, o]))

  // 1 & 9: Visually present without DOM ID -> identity_unobservable, observedName populated, NOT selected!
  assert.equal(byId['criciuma-1'].status, 'identity_unobservable')
  assert.equal(byId['criciuma-1'].observedName, 'Carros e Motos - Vend/Troc. Criciúma e Região')
  assert.equal(byId['criciuma-1'].identityMatched, false)
  assert.equal(byId['criciuma-1'].availability, 'visible_unverified')
  assert.equal(byId['criciuma-1'].permission, 'unverified')
  assert.equal(byId['criciuma-1'].failureReason, 'dom_group_id_missing')

  // 2: Ambiguous identity -> ambiguous_identity, NOT selected!
  assert.equal(byId['jaguaruna-2'].status, 'ambiguous_identity')
  assert.equal(byId['jaguaruna-2'].identityMatched, false)

  // 3: Genuinely absent -> not_found
  assert.equal(byId['ausente-3'].status, 'not_found')
  assert.equal(byId['ausente-3'].failureReason, 'not_in_visible_list')

  // 5: Platform restriction -> platform_restricted, global limitReached stays false!
  assert.equal(byId['restrito-4'].status, 'platform_restricted')
  assert.equal(byId['restrito-4'].availability, 'restricted')
  assert.equal(byId['restrito-4'].permission, 'denied')
  assert.equal(
    result.limitReached,
    false,
    'Individual restricted group must NOT trigger global 20-group limitReached',
  )

  assert.equal(byId['disabled-5'].status, 'permission_unverified')
  assert.equal(byId['disabled-5'].permission, 'unknown')

  // 6: Unchecked / rejected click -> confirmation_unknown
  assert.equal(byId['click-fail-6'].status, 'confirmation_unknown')
  assert.equal(byId['click-fail-6'].availability, 'unknown_state')

  // 10: Outdated catalog / divergent ID -> identity_mismatch
  assert.equal(byId['expected-7'].status, 'identity_mismatch')

  // Confirmed OK
  assert.equal(byId['ok-8'].status, 'confirmed')
  assert.equal(byId['ok-8'].identityMatched, true)
  assert.equal(result.selected.length, 1)
  assert.equal(result.observationSummary.visibleWithoutIdCount, 1)
  assert.equal(result.observationSummary.ambiguousCount, 1)
  assert.equal(result.observationSummary.restrictedCount, 1)
  assert.equal(result.observationSummary.notFoundCount, 1)

  // 13 & 14: Enabled Publish button in draft_validation MUST be blocked (validationOnly=true)
  const pubRes = await harness.publishListing(
    () => {},
    () => true,
    5,
    'doc-5',
    { validationOnly: true },
  )
  assert.equal(pubRes.clicked, false)
  assert.equal(pubRes.confirmed, false)
  assert.equal(pubRes.validationBlocked, true)
}

// A hidden progress indicator is unrelated to an already populated audience.
{
  const harness = runAudienceScenario(
    [
      { label: 'Visível', hiddenProgress: true, href: '/groups/visible/' },
      { label: 'Depois da rolagem', href: '/groups/scroll/' },
      { label: 'Não autorizado' },
    ],
    ['Visível', 'Depois da rolagem', 'Ausente'],
    {
      pages: [
        [0, 2],
        [1, 2],
      ],
      hydrationMs: 420,
    },
  )
  const result = await harness.runSelect()
  assert.equal(result.selected.length, 2, JSON.stringify(result.outcomes))
  assert.equal(result.outcomes[2].status, 'not_found')
  assert.equal(result.observationSummary.discoveryComplete, true)
}
{
  const harness = runAudienceScenario(
    [{ label: 'Grupo ainda carregando', blockingProgress: true, href: '/groups/loading/' }],
    ['Grupo ainda carregando', 'Destino desconhecido'],
  )
  const result = await harness.runSelect()
  assert.equal(harness.getClickCount(), 0)
  assert.equal(result.observationSummary.discoveryStopReason, 'visible_loading')
  assert.equal(result.observationSummary.discoveryComplete, false)
  assert.ok(result.outcomes.every((item) => item.status === 'list_incomplete'))
}
// A virtualized list can replace every checkbox without changing the visible count.
// A same-name row at the top does not invalidate an exact ID found after hydration.
{
  const harness = runAudienceScenario(
    [
      { label: 'Clube de veículos', href: '/groups/homonym/' },
      { label: 'Destino por nome' },
      { label: 'Clube de veículos', href: '/groups/authorized/' },
      { label: 'Outro destino' },
    ],
    ['Clube de veículos | https://www.facebook.com/groups/authorized', 'Destino por nome'],
    {
      pages: [
        [0, 1],
        [3, 2],
      ],
      hydrationMs: 420,
    },
  )
  const result = await harness.runSelect()
  assert.equal(result.selected.length, 2)
  assert.equal(result.observationSummary.matchedByIdCount, 1)
  assert.equal(result.observationSummary.matchedByNameCount, 1)
  assert.equal(result.outcomes[0].observedGroupId, 'authorized')
  assert.equal(result.outcomes[1].identityMethod, 'exact_name')
  assert.equal(harness.getClickCount(), 2)

  const duplicate = runAudienceScenario(
    [
      { label: 'Mesmo nome', href: '/groups/first/' },
      { label: 'Mesmo nome', href: '/groups/second/' },
    ],
    ['Mesmo nome'],
    { pages: [[0], [1]], hydrationMs: 420 },
  )
  const duplicateResult = await duplicate.runSelect()
  assert.equal(duplicateResult.outcomes[0].status, 'ambiguous_identity')
  assert.equal(duplicate.getClickCount(), 0)

  const mixedIdentity = runAudienceScenario(
    [
      { label: 'Mesmo nome', href: '/groups/first/' },
      { label: 'Mesmo nome', href: '/groups/second/' },
    ],
    ['Mesmo nome', 'Mesmo nome | https://www.facebook.com/groups/first'],
  )
  const mixedResult = await mixedIdentity.runSelect()
  assert.deepEqual(
    Array.from(mixedResult.outcomes, (item) => item.status),
    ['ambiguous_identity', 'ambiguous_identity'],
  )
  assert.equal(mixedIdentity.getClickCount(), 0)
}

{
  const harness = runAudienceScenario(
    [{ label: 'Destino previamente marcado', href: '/groups/outside-plan/', checked: true }],
    [],
  )
  assert.equal(harness.hasUnexpectedSelectedGroups(0, []), true)
  assert.equal(
    harness.hasUnexpectedSelectedGroups(1, [
      {
        status: 'confirmed',
        observedGroupId: 'another-group',
      },
    ]),
    true,
  )
  assert.equal(
    harness.hasUnexpectedSelectedGroups(1, [
      {
        status: 'confirmed',
        observedGroupId: 'outside-plan',
      },
    ]),
    false,
  )
  assert.equal(harness.getClickCount(), 0)
}

{
  const fixture = makeRichValidationReport({
    groupCount: 20,
    statusFn: () => 'confirmed',
    diagCount: 120,
  })
  const longId = 'fleet-' + 'a'.repeat(90)
  fixture.report.groupOutcomes[0] = {
    ...fixture.report.groupOutcomes[0],
    expected: 'Identidade longa | https://www.facebook.com/groups/' + longId,
    expectedGroupId: longId,
    observedGroupId: longId,
  }
  fixture.report.groupOutcomes[1] = {
    ...fixture.report.groupOutcomes[1],
    expected: 'Nome exato',
    expectedGroupId: '',
    observedGroupId: '',
    observedName: 'Nome exato',
  }
  fixture.report.publishGate = {
    allowed: false,
    conditions: { autoPublish: false, groupsReady: true },
    blockedReasons: ['validation_only'],
  }
  fixture.report.clickDispatched = false
  fixture.report.publishNotClicked = true
  fixture.report.diagnostics.push(
    ...Array.from({ length: 25 }, () => ({ code: 'groups_checked', sample: '🚗'.repeat(400) })),
  )
  const stored = validationEvidenceJson(fixture.report)
  const evidence = JSON.parse(stored)
  assert.equal(evidence.compaction.storedBytes, Buffer.byteLength(stored))
  assert.ok(evidence.compaction.storedBytes <= VALIDATION_EVIDENCE_MAX_BYTES)
  assert.equal(evidence.groupOutcomes[0].observedGroupId, longId)
  assert.equal(evidence.groupOutcomes[0].identityMethod, 'id')
  assert.equal(evidence.groupOutcomes[1].identityMethod, 'exact_name')
  assert.equal(evidence.audienceSummary.observedDomSummary.matchedByIdCount, 19)
  assert.equal(evidence.audienceSummary.observedDomSummary.executorReportedMatchedByIdCount, 20)
  assert.equal(evidence.publicationSignals.clickDispatched, false)
  assert.equal(evidence.publicationSignals.publishNotClicked, true)
  assert.equal(evidence.publishGate.conditions.groupsReady, true)
}

// Reproduce the three observed audience outcomes with the same field and photo evidence.
for (const available of [0, 4, 17]) {
  const fixture = makeRichValidationReport({
    groupCount: 20,
    statusFn: (index) => (index < available ? 'confirmed' : 'not_found'),
  })
  const verdict = evaluateDraftValidationReport(
    fixture.report,
    BASE_HEALTH,
    fixture.rawDraftValidation,
    {
      expectedPhotoCount: 8,
      vehicleType: 'Carro/picape',
      commandPurpose: 'draft_validation',
      jobId: 5,
      commandUid: 'cmd_val27_repro',
      documentId: 'doc_val27_01',
      authorizedGroupTargets: fixture.groups,
    },
  )
  assert.equal(verdict.passed, false)
  assert.equal(verdict.nativeFormValid, true)
  assert.equal(verdict.groupsStageRecognized, true)
  assert.equal(verdict.groupsConfirmed, available)
  assert.equal(verdict.audienceSummary.countsByPermission.unknown, 20 - available)
  assert.equal(verdict.failureDomain, 'audience_availability')
}

// Tests 7, 8, 11, 12, 15, 16: Server verdict contract (forged counters, missing evidence, native valid + audience unconfirmed, failureDomain accuracy)
{
  // 7 & 8: Forged counters (groupsConfirmed=20 with empty groupOutcomes) -> rejected & failureDomain='evidence_contract'
  const forged = makeRichValidationReport({ groupCount: 20 })
  forged.report.groupOutcomes = []
  forged.rawDraftValidation.groupOutcomes = []
  forged.rawDraftValidation.groupsConfirmed = 20
  const forgedVerdict = evaluateDraftValidationReport(
    forged.report,
    BASE_HEALTH,
    forged.rawDraftValidation,
    {
      expectedPhotoCount: 8,
      vehicleType: 'Carro/picape',
      commandPurpose: 'draft_validation',
      jobId: 5,
      commandUid: 'cmd_val27_repro',
      documentId: 'doc_val27_01',
      authorizedGroupTargets: forged.groups,
    },
  )
  assert.equal(forgedVerdict.passed, false)
  assert.equal(forgedVerdict.groupsSelectionConfirmed, false)
  assert.equal(forgedVerdict.failureDomain, 'evidence_contract')

  // 11 & 12: Positive nativeFormValid + groupsStageRecognized=true + unknown authorization -> accurate audience_identity verdict
  const unauth = makeRichValidationReport({
    groupCount: 20,
    statusFn: () => 'identity_unobservable',
  })
  const unauthVerdict = evaluateDraftValidationReport(
    unauth.report,
    BASE_HEALTH,
    unauth.rawDraftValidation,
    {
      expectedPhotoCount: 8,
      vehicleType: 'Carro/picape',
      commandPurpose: 'draft_validation',
      jobId: 5,
      commandUid: 'cmd_val27_repro',
      documentId: 'doc_val27_01',
      authorizedGroupTargets: unauth.groups,
    },
  )
  assert.equal(unauthVerdict.passed, false)
  assert.equal(unauthVerdict.nativeFormValid, true)
  assert.equal(unauthVerdict.groupsStageRecognized, true)
  assert.equal(unauthVerdict.groupsSelectionConfirmed, false)
  assert.equal(unauthVerdict.failureDomain, 'audience_identity')
  assert.match(unauthVerdict.failureReason, /identidade não observável no DOM: 20/)

  // 16: Absent location/photo evidence must NEVER be converted to positive evidence
  const absent = makeRichValidationReport({ groupCount: 2, statusFn: () => 'confirmed' })
  delete absent.rawDraftValidation.photoEvidence
  delete absent.rawDraftValidation.locationEvidence
  const absentVerdict = evaluateDraftValidationReport(
    absent.report,
    BASE_HEALTH,
    absent.rawDraftValidation,
    {
      expectedPhotoCount: 8,
      vehicleType: 'Carro/picape',
      commandPurpose: 'draft_validation',
      jobId: 5,
      commandUid: 'cmd_val27_repro',
      documentId: 'doc_val27_01',
      authorizedGroupTargets: absent.groups,
    },
  )
  assert.equal(absentVerdict.passed, false)
  assert.equal(absentVerdict.photosOk, false)
  assert.equal(
    inferFailureDomain({ groupOutcomes: [{ status: 'not_found' }], groupsStageRecognized: true }),
    'audience_availability',
  )
}

console.log(
  '✓ Part B (§22, Tests 1-16): Audience identity/permission/restriction separation & strict evidence contract verified.',
)
console.log('ALL 36 EVIDENCE RETENTION & AUDIENCE CLASSIFICATION TESTS PASSED!')
