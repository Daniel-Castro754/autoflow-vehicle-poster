import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { jpegBase64 } from './helpers/images.mjs'
import { startTestServer, createApiClient } from './helpers/server.mjs'
import { registerSqliteFunctions } from '../server/database/schema.ts'
import { expireStaleExecutionCommands } from '../server/services/central-orchestrator.ts'
import { runHealthCheck } from '../server/services/health-monitor.ts'
import {
  classifyJobReconciliation,
  isPublicationResultUrl,
} from '../server/services/execution-reconciliation.ts'
import { publicationReviewKind } from '../server/services/publication-evidence.ts'
import {
  compareSelectorVersions,
  isNewerSelectorVersion,
  getCompiledSelectorConfigVersion,
  isSelectorCircuitBreakerPause,
  sanitizeSelectorHealth,
} from '../server/services/selector-health.ts'
import {
  AUTOMOBILE_REQUIRED_FIELDS,
  evaluateDraftValidationReport,
  MAX_VALIDATION_ATTEMPTS_PER_VERSION,
} from '../server/services/selector-recovery.ts'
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
  'AutoFlow Validação 1 | https://www.facebook.com/groups/autoflow-validation-1',
  'AutoFlow Validação 2 | https://www.facebook.com/groups/autoflow-validation-2',
]

function buildValidAutomobileDraftPayload({
  photoCount = 1,
  selectorConfigVersion = '2026.12.7',
  overrides = {},
} = {}) {
  const fields = CANONICAL_AUTOMOBILE_FIELDS.map((item) => ({ ...item }))
  const base = {
    extensionVersion: '0.14.0',
    selectorConfigVersion,
    workerSelectorConfigVersion: selectorConfigVersion,
    pageLocale: 'pt-BR',
    filledCount: fields.length,
    totalCount: fields.length,
    imageCount: photoCount,
    fields,
    selectedGroups: VALIDATION_GROUPS,
    missing: [],
    notFoundFields: [],
    flowIssues: [],
    advanced: true,
    published: false,
    publishAttempted: false,
    layoutDriftSuspected: false,
    selectorHealth: {
      configVersion: selectorConfigVersion,
      pageLocale: 'pt-BR',
      criticalTotal: fields.length,
      missingCount: 0,
      successRate: 1,
      missingFields: [],
      severe: false,
    },
    fieldDiagnostics: {
      make: {
        registered: 'Caoa Chery',
        expected: ['Caoa Chery', 'Chery'],
        observed: 'Chery',
        confirmed: true,
        equivalence: 'equivalent',
        chosen: 'Chery',
        selectionResult: 'confirmed',
        controlFound: true,
        controlKind: 'label_combobox',
        optionCount: 69,
        approximateCount: 0,
        listOpen: false,
        failureReason: '',
        durationMs: 12,
      },
      dependencies: { invalidated: [], unmet: [] },
    },
    fillQuality: {
      controlsLocated: fields.length,
      controlsTotal: fields.length,
      filledConfirmed: fields.length,
      filledTotal: fields.length,
      selectionsConfirmed: 7,
      selectionsTotal: 7,
      revalidatedConfirmed: fields.length,
      revalidatedTotal: fields.length,
      revalidationPasses: 1,
      nativeFormValid: true,
      formInvalidCount: 0,
      nextStageRecognized: true,
    },
    draftValidation: {
      fieldsConfirmed: fields.length,
      fieldsTotal: fields.length,
      locationOk: true,
      optionsOk: true,
      dependenciesOk: true,
      photosOk: true,
      nativeFormValid: true,
      groupsStageRecognized: true,
      validationOnly: true,
      groupsExpected: VALIDATION_GROUPS.length,
      groupsConfirmed: VALIDATION_GROUPS.length,
      groupsUnavailable: [],
      groupOutcomes: VALIDATION_GROUPS.map((expected, index) => ({
        expected,
        expectedGroupId: `autoflow-validation-${index + 1}`,
        observedGroupId: `autoflow-validation-${index + 1}`,
        status: 'confirmed',
        identityMatched: true,
        availability: 'selected',
        permission: 'allowed',
      })),
      audienceStage: {
        state: 'audience_ready',
        stable: true,
        controlsConfirmed: true,
        stabilityObservations: 2,
        hasGroupControls: 1,
      },
      formInvalidCount: 0,
      unexpectedPublishSignal: false,
      locationEvidence: {
        controlFound: true,
        matched: true,
        invalid: false,
        listOpen: false,
        listBusy: false,
        nativeValid: 2,
        proofState: 2,
        geoKind: 3,
        matchMode: 2,
      },
      photoEvidence: {
        inputFound: true,
        expectedCount: photoCount,
        currentInputFileCount: photoCount > 0 ? 1 : 0,
        cumulativeSelectedCount: photoCount,
        cumulativeAcceptedCount: photoCount,
        completedImageCount: photoCount,
        pendingImageCount: 0,
        selectedCount: photoCount,
        acceptedCount: photoCount,
        verified: true,
        uploadCompleted: true,
      },
      missingFields: [],
    },
  }
  return {
    ...base,
    ...overrides,
    draftValidation: {
      ...base.draftValidation,
      ...(overrides.draftValidation || {}),
    },
  }
}

function bindDraftPhotoEvidence(payload, jobId, commandUid, documentId) {
  return {
    ...payload,
    draftValidation: {
      ...payload.draftValidation,
      photoEvidence: {
        ...payload.draftValidation.photoEvidence,
        executionBinding: { jobId, commandUid, documentId },
      },
    },
  }
}

function evalUnitDraft(payload, ctx = {}) {
  const health = sanitizeSelectorHealth(payload.selectorHealth, payload.notFoundFields || [])
  return evaluateDraftValidationReport(payload, health, payload.draftValidation, {
    expectedPhotoCount: payload.imageCount,
    vehicleType: 'Carro/picape',
    expectedSelectorVersion: '2026.12.7',
    previousSelectorVersion: '2026.12.1',
    workerSelectorConfigVersion:
      payload.workerSelectorConfigVersion ?? payload.selectorConfigVersion,
    resultUrl: payload.resultUrl || '',
    unexpectedPublishSignal: payload.unexpectedPublishSignal === true,
    ...ctx,
  })
}

// =========================================================================
// PURE HARDENING UNIT CHECKS (Contract, Fields, Photos, Location, Evidence, URLs)
// =========================================================================
assert.equal(AUTOMOBILE_REQUIRED_FIELDS.length, 15)
assert.equal(compareSelectorVersions('2026.12.7', '2026.12.1'), 1)
assert.equal(compareSelectorVersions('2026.12.1', '2026.12.7'), -1)
assert.equal(compareSelectorVersions('2026.12.7', '2026.12.7'), 0)
assert.equal(compareSelectorVersions('unknown', '2026.12.1'), null)
assert.equal(isNewerSelectorVersion('2026.12.7', '2026.12.1'), true)
assert.equal(isNewerSelectorVersion('2026.12.1', '2026.12.1'), false)
assert.equal(isNewerSelectorVersion('', '2026.12.1'), false)
assert.equal(getCompiledSelectorConfigVersion(), '2026.12.7')
assert.equal(
  isSelectorCircuitBreakerPause({
    paused: 1,
    pauseSource: '',
    pauseReason: 'Falha na identificação de 7 campos do formulário.',
  }),
  true,
)
assert.equal(
  isSelectorCircuitBreakerPause({
    paused: 1,
    pauseSource: 'manual',
    pauseReason: 'Falha na identificação de 7 campos do formulário.',
  }),
  false,
)
assert.equal(
  publicationReviewKind({
    status: 'awaiting_confirmation',
    publishAttemptAt: null,
    fillReport: JSON.stringify({
      filledCount: 15,
      totalCount: 15,
      published: false,
      publishAttempted: false,
      groupsExpected: 20,
      groupsConfirmed: 17,
      missingGroups: ['Grupo A', 'Grupo B', 'Grupo C'],
    }),
  }),
  'fill_incomplete',
)
assert.equal(
  publicationReviewKind({
    status: 'awaiting_confirmation',
    publishAttemptAt: null,
    fillReport: JSON.stringify({
      filledCount: 15,
      totalCount: 15,
      published: false,
      publishAttempted: false,
      selectedGroups: Array.from({ length: 17 }, (_, index) => `Grupo ${index + 1}`),
      groupOutcomes: [],
      groupOutcomesMissing: true,
    }),
  }),
  'fill_incomplete',
)
assert.equal(isPublicationResultUrl('https://www.facebook.com/marketplace/item/123456789'), true)
assert.equal(isPublicationResultUrl('https://www.facebook.com/marketplace/you/selling'), true)
assert.equal(isPublicationResultUrl('https://www.facebook.com/marketplace/create/vehicle'), false)
assert.equal(isPublicationResultUrl(''), false)

// Baseline valid 15/15 automobile draft report passes strictly.
assert.equal(evalUnitDraft(buildValidAutomobileDraftPayload({ photoCount: 8 })).passed, true)

// Draft validation requires independently observed, authorized group identities.
{
  const ctx = {
    commandPurpose: 'draft_validation',
    authorizedGroupTargets: VALIDATION_GROUPS,
  }
  const valid = buildValidAutomobileDraftPayload()
  assert.equal(evalUnitDraft(valid, ctx).passed, true)
  for (const invalid of [
    { observedGroupId: 'different-group' },
    { observedGroupId: '' },
    { identityMatched: false },
    { availability: 'disabled' },
    { status: 'selection_unverified' },
  ]) {
    const report = buildValidAutomobileDraftPayload()
    Object.assign(report.draftValidation.groupOutcomes[0], invalid)
    assert.equal(evalUnitDraft(report, ctx).passed, false)
  }
  const duplicate = buildValidAutomobileDraftPayload()
  duplicate.draftValidation.groupOutcomes.push(duplicate.draftValidation.groupOutcomes[0])
  assert.equal(evalUnitDraft(duplicate, ctx).passed, false)
  assert.equal(evalUnitDraft(valid, { ...ctx, authorizedGroupTargets: [] }).passed, false)
}

// H1: Truncated 1/1 field report MUST be rejected even when fieldsConfirmed >= fieldsTotal.
{
  const truncated = buildValidAutomobileDraftPayload({
    overrides: {
      filledCount: 1,
      totalCount: 1,
      fields: [{ key: 'vehicleType', name: 'Tipo de veículo', ok: true }],
      draftValidation: { fieldsConfirmed: 1, fieldsTotal: 1 },
    },
  })
  const v = evalUnitDraft(truncated)
  assert.equal(v.passed, false)
  assert.equal(v.fieldsConfirmed, 1)
  assert.equal(v.fieldsTotal, 15)
}

// H2: Duplicate fields MUST be rejected (even if entry count == 15).
{
  const dupFields = CANONICAL_AUTOMOBILE_FIELDS.filter((f) => f.key !== 'location')
  dupFields.push({ key: 'year', name: 'Ano', ok: true })
  const dupReport = buildValidAutomobileDraftPayload({
    overrides: { fields: dupFields },
  })
  const v = evalUnitDraft(dupReport)
  assert.equal(v.passed, false)
  assert.match(v.failureReason, /duplicad/i)
}

// H3: Inconsistent totals, missing field array, contradictory flags, silence != proof.
{
  // Missing fields array
  assert.equal(
    evalUnitDraft(buildValidAutomobileDraftPayload({ overrides: { fields: [] } })).passed,
    false,
  )
  // Inconsistent totalCount
  assert.equal(
    evalUnitDraft(buildValidAutomobileDraftPayload({ overrides: { totalCount: 14 } })).passed,
    false,
  )
  // Inconsistent draftValidation.fieldsTotal
  assert.equal(
    evalUnitDraft(
      buildValidAutomobileDraftPayload({ overrides: { draftValidation: { fieldsTotal: 14 } } }),
    ).passed,
    false,
  )
  // Contradictory ok: true + notFound: true
  const contraFields = CANONICAL_AUTOMOBILE_FIELDS.map((f) =>
    f.key === 'make' ? { ...f, ok: true, notFound: true } : { ...f },
  )
  assert.equal(
    evalUnitDraft(buildValidAutomobileDraftPayload({ overrides: { fields: contraFields } })).passed,
    false,
  )
  // Contradictory ok: true + listed in missing
  assert.equal(
    evalUnitDraft(buildValidAutomobileDraftPayload({ overrides: { missing: ['Modelo'] } })).passed,
    false,
  )
  // Silence on nativeFormValid (undefined) is NOT positive confirmation
  assert.equal(
    evalUnitDraft(
      buildValidAutomobileDraftPayload({
        overrides: { draftValidation: { nativeFormValid: undefined } },
      }),
    ).passed,
    false,
  )
  // Non-zero formInvalidCount fails native validation even with flowIssues: []
  assert.equal(
    evalUnitDraft(
      buildValidAutomobileDraftPayload({
        overrides: { draftValidation: { formInvalidCount: 1 } },
      }),
    ).passed,
    false,
  )
  // Contradictory advanced vs groupsStageRecognized
  assert.equal(
    evalUnitDraft(
      buildValidAutomobileDraftPayload({
        overrides: { advanced: false, draftValidation: { groupsStageRecognized: true } },
      }),
    ).passed,
    false,
  )
}

// H4 & H5: Strict photo count & upload evidence validation (NEVER Math.min(expected, 1)!).
{
  // 1 photo accepted when 8 expected -> REJECTED!
  const oneOfEight = buildValidAutomobileDraftPayload({
    photoCount: 1,
    overrides: {
      draftValidation: {
        photosOk: true,
        photoEvidence: {
          inputFound: true,
          expectedCount: 1,
          selectedCount: 1,
          acceptedCount: 1,
          verified: true,
          uploadCompleted: true,
        },
      },
    },
  })
  const vOne = evalUnitDraft(oneOfEight, { expectedPhotoCount: 8 })
  assert.equal(vOne.passed, false)
  assert.equal(vOne.photosOk, false)

  // Missing photoEvidence -> REJECTED!
  assert.equal(
    evalUnitDraft(
      buildValidAutomobileDraftPayload({
        photoCount: 8,
        overrides: { draftValidation: { photoEvidence: undefined } },
      }),
      { expectedPhotoCount: 8 },
    ).passed,
    false,
  )
  // Incomplete upload (uploadCompleted: false) -> REJECTED!
  assert.equal(
    evalUnitDraft(
      buildValidAutomobileDraftPayload({
        photoCount: 8,
        overrides: {
          draftValidation: {
            photoEvidence: {
              inputFound: true,
              expectedCount: 8,
              selectedCount: 8,
              acceptedCount: 8,
              verified: true,
              uploadCompleted: false,
            },
          },
        },
      }),
      { expectedPhotoCount: 8 },
    ).passed,
    false,
  )
  // Partial acceptance (acceptedCount: 5 of 8) -> REJECTED!
  assert.equal(
    evalUnitDraft(
      buildValidAutomobileDraftPayload({
        photoCount: 8,
        overrides: {
          draftValidation: {
            photoEvidence: {
              inputFound: true,
              expectedCount: 8,
              selectedCount: 8,
              acceptedCount: 5,
              verified: true,
              uploadCompleted: true,
            },
          },
        },
      }),
      { expectedPhotoCount: 8 },
    ).passed,
    false,
  )
  // Unverified upload (verified: false) -> REJECTED!
  assert.equal(
    evalUnitDraft(
      buildValidAutomobileDraftPayload({
        photoCount: 8,
        overrides: {
          draftValidation: {
            photoEvidence: {
              inputFound: true,
              expectedCount: 8,
              selectedCount: 8,
              acceptedCount: 8,
              verified: false,
              uploadCompleted: true,
            },
          },
        },
      }),
      { expectedPhotoCount: 8 },
    ).passed,
    false,
  )
  // Fail closed when expectedPhotoCount == 0
  assert.equal(
    evalUnitDraft(buildValidAutomobileDraftPayload({ photoCount: 0 }), { expectedPhotoCount: 0 })
      .passed,
    false,
  )
}

// H6: Location without geographical proof MUST be rejected even when 15/15 fields are ok & no errors!
{
  // Missing locationEvidence completely
  const noLocProof = evalUnitDraft(
    buildValidAutomobileDraftPayload({
      overrides: { draftValidation: { locationEvidence: undefined } },
    }),
  )
  assert.equal(noLocProof.passed, false)
  assert.equal(noLocProof.locationOk, false)

  // proofState == 0 (unproven typed text)
  const noProofState = evalUnitDraft(
    buildValidAutomobileDraftPayload({
      overrides: {
        draftValidation: {
          locationEvidence: {
            controlFound: true,
            matched: true,
            invalid: false,
            nativeValid: 2,
            proofState: 0,
            geoKind: 1,
            matchMode: 2,
          },
        },
      },
    }),
  )
  assert.equal(noProofState.passed, false)
  assert.equal(noProofState.locationOk, false)

  // geoKind == 2 (street address instead of city)
  const streetAddress = evalUnitDraft(
    buildValidAutomobileDraftPayload({
      overrides: {
        draftValidation: {
          locationEvidence: {
            controlFound: true,
            matched: true,
            invalid: false,
            nativeValid: 2,
            proofState: 2,
            geoKind: 2,
            matchMode: 2,
          },
        },
      },
    }),
  )
  assert.equal(streetAddress.passed, false)
  assert.equal(streetAddress.locationOk, false)

  // Native invalid == true or listOpen == true
  assert.equal(
    evalUnitDraft(
      buildValidAutomobileDraftPayload({
        overrides: {
          draftValidation: {
            locationEvidence: {
              controlFound: true,
              matched: true,
              invalid: true,
              nativeValid: 2,
              proofState: 2,
              geoKind: 1,
              matchMode: 2,
            },
          },
        },
      }),
    ).passed,
    false,
  )
  assert.equal(
    evalUnitDraft(
      buildValidAutomobileDraftPayload({
        overrides: {
          draftValidation: {
            locationEvidence: {
              controlFound: true,
              matched: true,
              invalid: false,
              listOpen: true,
              nativeValid: 2,
              proofState: 2,
              geoKind: 1,
              matchMode: 2,
            },
          },
        },
      }),
    ).passed,
    false,
  )
}

// H7 (static source guard): extension/content.js & extension/background.js MUST NOT mask real publish signals.
{
  const contentSrc = readFileSync(join(process.cwd(), 'extension', 'content.js'), 'utf8')
  const bgSrc = readFileSync(join(process.cwd(), 'extension', 'background.js'), 'utf8')
  assert.doesNotMatch(contentSrc, /published:\s*validationOnly\s*\?\s*false/)
  assert.doesNotMatch(contentSrc, /publishAttempted:\s*validationOnly\s*\?\s*false/)
  assert.match(contentSrc, /validationOnly\s*\)\s*\{[\s\S]{0,300}draft_validation_publish_blocked/)
  assert.match(bgSrc, /draftValidationBlocked/)
}

// H10 (unit): wrong, missing, or skewed selector version rejected.
{
  assert.equal(
    evalUnitDraft(buildValidAutomobileDraftPayload({ selectorConfigVersion: '2026.12.1' })).passed,
    false,
  )
  assert.equal(
    evalUnitDraft(buildValidAutomobileDraftPayload({ selectorConfigVersion: '' })).passed,
    false,
  )
  assert.equal(
    evalUnitDraft(
      buildValidAutomobileDraftPayload({
        selectorConfigVersion: '2026.12.7',
        overrides: { workerSelectorConfigVersion: '2026.12.1' },
      }),
    ).passed,
    false,
  )
  assert.equal(
    evalUnitDraft(
      buildValidAutomobileDraftPayload({
        selectorConfigVersion: '2026.12.7',
        overrides: {
          selectorHealth: {
            configVersion: '2026.12.1',
            pageLocale: 'pt-BR',
            criticalTotal: 15,
            missingCount: 0,
            successRate: 1,
            missingFields: [],
            severe: false,
          },
        },
      }),
    ).passed,
    false,
  )
}
console.log(
  '✓ Hardening unit checks (H1-H7, H10): 15-field contract, duplicates, totals, 8-photo upload, geo location proof, non-masking & version binding verified',
)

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
    'UPDATE organization_settings SET autopilot_enabled=0,auto_publish=0,auto_advance=1,fill_groups=1,execution_interval_minutes=0,daily_limit=20,stuck_timeout_minutes=15 WHERE organization_id=?',
  ).run(owner.org)
  db.prepare(
    'INSERT INTO marketplace_groups (organization_id,name,url,group_key,active,priority) VALUES (?,?,?,?,1,?)',
  ).run(
    owner.org,
    'AutoFlow Validação 1',
    'https://www.facebook.com/groups/autoflow-validation-1',
    'autoflow-validation-1',
    1,
  )
  db.prepare(
    'INSERT INTO marketplace_groups (organization_id,name,url,group_key,active,priority) VALUES (?,?,?,?,1,?)',
  ).run(
    owner.org,
    'AutoFlow Validação 2',
    'https://www.facebook.com/groups/autoflow-validation-2',
    'autoflow-validation-2',
    2,
  )

  let seedCounter = 1
  async function createReadyVehicle(model, { totalPhotos = 1, selectedPhotos = totalPhotos } = {}) {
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
    const uploadedIds = []
    for (let i = 0; i < totalPhotos; i++) {
      const img = await api(`/vehicles/${v.id}/images`, {
        method: 'POST',
        body: JSON.stringify({
          name: `foto-${seed}-${i + 1}.jpg`,
          mimeType: 'image/jpeg',
          dataBase64: jpegBase64(`selector-recovery-photo-${seed}-${i + 1}`),
        }),
      })
      if (img?.id) uploadedIds.push(img.id)
    }
    const curation = await api(`/vehicles/${v.id}/photos/curation`)
    const chosenIds =
      selectedPhotos < totalPhotos && uploadedIds.length >= selectedPhotos
        ? uploadedIds.slice(0, selectedPhotos)
        : curation.recommendation.slice(0, selectedPhotos)
    await api(`/vehicles/${v.id}/photos/selection`, {
      method: 'POST',
      body: JSON.stringify({
        photoIds: chosenIds,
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
  async function startBoundCommand(
    cmd,
    instanceId,
    tabId,
    documentId,
    { selectorConfigVersion = '2026.12.7', client = api } = {},
  ) {
    await client(`/extension/commands/${cmd.commandUid}/ack`, {
      method: 'POST',
      body: JSON.stringify({
        accountId: cmd.accountId,
        instanceId,
        status: 'accepted',
        policyRevision: cmd.policyRevision,
        selectorConfigVersion,
      }),
    })
    const started = await client(`/extension/commands/${cmd.commandUid}/start`, {
      method: 'POST',
      body: JSON.stringify({
        accountId: cmd.accountId,
        instanceId,
        tabId,
        document: '/marketplace/create/vehicle',
        reservationToken: cmd.reservationToken,
        policyRevision: cmd.policyRevision,
        selectorConfigVersion,
      }),
    })
    await client(`/extension/jobs/${cmd.jobId}/bind-document`, {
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

  // Propagation regression: a report arriving in the extension's nested shape must
  // preserve group outcomes and classify an incomplete pre-publish selection without
  // creating publication evidence.
  {
    const propagationVehicle = await createReadyVehicle('Corolla Group Telemetry')
    const propagationJobId = enqueueJob(propagationVehicle, fenceAcc.id, 1)
    const propagationPoll = await poll(fenceAcc.id, 'executor_group_telemetry', policy.revision, {
      selectorConfigVersion: '2026.12.1',
    })
    assert.equal(propagationPoll.decision, 'dispatched')
    const propagationStarted = await startBoundCommand(
      propagationPoll.command,
      'executor_group_telemetry',
      111,
      'doc_group_telemetry',
      { selectorConfigVersion: '2026.12.1' },
    )
    const nestedReport = {
      filledCount: 15,
      totalCount: 15,
      imageCount: 1,
      fields: [],
      advanced: true,
      selectedGroups: ['Grupo 1', 'Grupo 2'],
      missingGroups: ['Grupo 18', 'Grupo 19', 'Grupo 20'],
      groupsExpected: 20,
      groupsConfirmed: 17,
      groupsUnavailable: ['Grupo 18', 'Grupo 19', 'Grupo 20'],
      groupOutcomes: [
        {
          expected: 'Grupo 1',
          expectedGroupId: 'grupo-1',
          observedGroupId: 'grupo-1',
          status: 'confirmed',
          identityMatched: true,
          availability: 'selected',
        },
      ],
      published: false,
      publishAttempted: false,
      selectorConfigVersion: '2026.12.1',
    }
    const propagationResult = await api(`/extension/jobs/${propagationJobId}/fill-result`, {
      method: 'PATCH',
      body: JSON.stringify({
        leaseToken: propagationStarted.leaseToken,
        tabId: 111,
        document: '/marketplace/create/vehicle',
        documentId: 'doc_group_telemetry',
        report: nestedReport,
      }),
    })
    assert.equal(propagationResult.status, 'awaiting_confirmation')
    assert.equal(propagationResult.reviewKind, 'fill_incomplete')
    const propagationStored = db
      .prepare(
        'SELECT publish_attempt_at publishAttemptAt,fill_report fillReport FROM publication_jobs WHERE id=?',
      )
      .get(propagationJobId)
    assert.equal(propagationStored.publishAttemptAt, null)
    const storedReport = JSON.parse(propagationStored.fillReport)
    assert.equal(storedReport.groupOutcomes.length, 1)
    assert.equal(storedReport.groupsExpected, 20)
    assert.equal(storedReport.groupsConfirmed, 17)
    const propagationCommand = db
      .prepare(
        'SELECT delivery_state deliveryState,decision_reason decisionReason FROM central_execution_commands WHERE publication_job_id=? ORDER BY id DESC LIMIT 1',
      )
      .get(propagationJobId)
    assert.equal(propagationCommand.deliveryState, 'completed')
    assert.equal(propagationCommand.decisionReason, 'fill_incomplete')
    db.prepare(
      "UPDATE publication_jobs SET status='canceled',paused=0,extension_visible=1,lease_token=NULL,lease_owner=NULL,lease_expires_at=NULL WHERE id=?",
    ).run(propagationJobId)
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

  // 1a. Compiled repo has 2026.12.7, but Daniel's executor still reports 2026.12.1 -> MUST stay blocked!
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
  assert.equal(danielOutdatedProfile.executor.compiledSelectorVersion, '2026.12.7')
  assert.equal(danielOutdatedProfile.executor.selectorVersionOutdated, true)
  assert.equal(danielOutdatedProfile.executor.recovery.state, 'outdated_extension')
  assert.equal(danielOutdatedProfile.executor.exactBlockCode, 'blocked_extension_outdated')
  const outdatedCard = summarizeProfileCard(danielOutdatedProfile, reportWhileOutdated)
  assert.equal(outdatedCard.selectorOutdated, true)
  assert.match(outdatedCard.loadedVersionLabel, /2026\.12\.1/)
  assert.match(outdatedCard.loadedVersionLabel, /2026\.12\.7/)
  assert.match(outdatedCard.evidenceSummaryLabel || '', /Falha pré-publicação/)

  // 1b. Daniel reloads extension -> executor effectively reports 2026.12.7 -> dispatches draft_validation!
  const danielNewPoll = await poll(danielAcc.id, 'executor_daniel_001', policy.revision, {
    selectorConfigVersion: '2026.12.7',
  })
  assert.equal(danielNewPoll.decision, 'selector_recovery_dispatched')
  assert(danielNewPoll.command)
  assert.equal(danielNewPoll.command.jobId, danielJobId)
  assert.equal(danielNewPoll.command.commandPurpose, 'draft_validation')
  assert.equal(danielNewPoll.command.validationOnly, true)
  assert.equal(danielNewPoll.command.autoPublish, false)

  // Concurrent poll from another instance cannot duplicate the validation command!
  const danielConcurrent = await poll(danielAcc.id, 'executor_daniel_other', policy.revision, {
    selectorConfigVersion: '2026.12.7',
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
  assert.equal(danielStarted.automation.fillGroups, true)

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
      ...bindDraftPhotoEvidence(
        buildValidAutomobileDraftPayload({ photoCount: 1, selectorConfigVersion: '2026.12.7' }),
        danielJobId,
        danielNewPoll.command.commandUid,
        'doc_daniel_val_01',
      ),
    }),
  })
  assert.equal(danielValResult.ok, true)
  assert.equal(danielValResult.status, 'pending')
  assert.equal(danielValResult.draftValidation.passed, true)
  assert.deepEqual(danielValResult.draftValidation.recoveredJobIds, [danielJobId])
  const persistedDanielEvidence = db
    .prepare(
      'SELECT evidence_json evidenceJson FROM selector_recovery_validations WHERE command_uid=? ORDER BY id DESC LIMIT 1',
    )
    .get(danielNewPoll.command.commandUid)
  const danielEvidence = JSON.parse(persistedDanielEvidence.evidenceJson)
  assert.equal(danielEvidence.evidenceVersion, 1)
  assert.ok(danielEvidence.draftValidation, 'draft validation proof persisted as valid JSON')
  assert.ok(danielEvidence.fieldDiagnostics, 'field diagnostics persisted')
  assert.ok(danielEvidence.fillQuality, 'quality indicators persisted')

  // Verify Daniel's Job #7 is now automatically dispatched in normal Full autonomy mode!
  const danielResumePoll = await poll(danielAcc.id, 'executor_daniel_001', policy.revision, {
    selectorConfigVersion: '2026.12.7',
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
    '✓ Scenario 1 (Daniel): outdated 2026.12.1 blocked -> 2026.12.7 draft validation -> automatic Full recovery',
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
    selectorConfigVersion: '2026.12.7',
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
      ...bindDraftPhotoEvidence(
        buildValidAutomobileDraftPayload({ photoCount: 1, selectorConfigVersion: '2026.12.7' }),
        paiJobId,
        paiNewPoll.command.commandUid,
        'doc_pai_val_01',
      ),
    }),
  })
  assert.equal(paiValResult.draftValidation.passed, true)
  assert.equal(paiValResult.draftValidation.circuitBreakerClosed, true)

  const paiAccountRow = db
    .prepare('SELECT automation_paused paused FROM social_accounts WHERE id=?')
    .get(paiAcc.id)
  assert.equal(paiAccountRow.paused, 0)
  const paiResumePoll = await poll(paiAcc.id, 'executor_pai_001', policy.revision, {
    selectorConfigVersion: '2026.12.7',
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
  // Simulate legacy schema 43 state: automation_pause_source/version are empty,
  // while the reason and selector history are the only recovery evidence.
  db.prepare(
    `UPDATE social_accounts
     SET automation_paused=1,
         automation_pause_reason='Falha na identificação de 7 campos do formulário.',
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
    selectorConfigVersion: '2026.12.7',
  })
  const maePauseMetadata = db
    .prepare(
      'SELECT automation_pause_source source, automation_pause_selector_version version FROM social_accounts WHERE id=?',
    )
    .get(maeAcc.id)
  assert.equal(maePauseMetadata.source, 'selector_circuit_breaker')
  assert.equal(maePauseMetadata.version, '2026.12.1')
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
      ...bindDraftPhotoEvidence(
        buildValidAutomobileDraftPayload({ photoCount: 1, selectorConfigVersion: '2026.12.7' }),
        maeJobId,
        maePoll.command.commandUid,
        'doc_mae_val_01',
      ),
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
    selectorConfigVersion: '2026.12.7',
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
    selectorConfigVersion: '2026.12.7',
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
    selectorConfigVersion: '2026.12.7',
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

  // Lease expiry is classified separately and includes the command/stage evidence needed to
  // reconcile recurring execution_pending records.
  db.prepare(
    `UPDATE publication_jobs SET lease_expires_at=datetime('now','-1 second') WHERE id=?`,
  ).run(stallJobId)
  await assert.rejects(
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
    (error) =>
      error.status === 409 &&
      error.body?.code === 'lease_expired' &&
      error.body?.jobId === stallJobId &&
      error.body?.executionStage === 'filling_fields',
  )
  db.prepare(
    `UPDATE publication_jobs SET lease_expires_at=datetime('now','+2 minutes') WHERE id=?`,
  ).run(stallJobId)

  // 6b. Stage stagnated > 5 min without advancing -> heartbeat REJECTED (409 stage_timeout_exceeded)!
  db.prepare(
    `UPDATE publication_jobs SET execution_stage_updated_at=datetime('now','-6 minutes') WHERE id=?`,
  ).run(stallJobId)
  await assert.rejects(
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
    (error) =>
      error.status === 409 &&
      error.body?.code === 'stage_timeout_exceeded' &&
      error.body?.jobId === stallJobId &&
      error.body?.executionStage === 'filling_fields' &&
      Boolean(error.body?.stageUpdatedAt),
  )

  // 6c. Hard maximum execution deadline exceeded (> 15 min) EVEN WITH LIVE lease_expires_at (zombie heartbeat)!
  db.prepare(
    `UPDATE publication_jobs
     SET started_at=datetime('now','-20 minutes'),
         execution_stage_updated_at=CURRENT_TIMESTAMP,
         lease_expires_at=datetime('now','+2 minutes')
     WHERE id=?`,
  ).run(stallJobId)
  await assert.rejects(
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
    (error) =>
      error.status === 409 &&
      error.body?.code === 'execution_deadline_exceeded' &&
      error.body?.jobId === stallJobId &&
      Boolean(error.body?.timeoutMinutes),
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
    selectorConfigVersion: '2026.12.7',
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

  // Attempt 1 on 2026.12.7 fails location validation -> job remains awaiting_confirmation, backoff starts!
  const failPoll1 = await poll(failAcc.id, 'executor_fail_001', policy.revision, {
    selectorConfigVersion: '2026.12.7',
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
      selectorConfigVersion: '2026.12.7',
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
    selectorConfigVersion: '2026.12.7',
  })
  assert.equal(failBackoffPoll.command, null)
  assert.equal(failBackoffPoll.decision, 'blocked_unresolved_work')

  // Expire backoff window, trigger Attempt 2, and simulate server restart mid-validation!
  db.prepare(
    `UPDATE selector_recovery_validations SET completed_at=datetime('now','-10 minutes') WHERE social_account_id=?`,
  ).run(failAcc.id)
  const failPoll2 = await poll(failAcc.id, 'executor_fail_001', policy.revision, {
    selectorConfigVersion: '2026.12.7',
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

  // Now attempts == MAX_VALIDATION_ATTEMPTS_PER_VERSION (2) on 2026.12.7 -> stopped until 2026.12.8!
  assert.equal(MAX_VALIDATION_ATTEMPTS_PER_VERSION, 2)
  const failExhaustedPoll = await poll(failAcc.id, 'executor_fail_001', policy.revision, {
    selectorConfigVersion: '2026.12.7',
  })
  assert.equal(failExhaustedPoll.command, null)
  assert.equal(failExhaustedPoll.decision, 'blocked_unresolved_work')

  // Loading an even newer selector version (2026.12.8) grants a fresh validation budget!
  const failNextVersionPoll = await poll(failAcc.id, 'executor_fail_001', policy.revision, {
    selectorConfigVersion: '2026.12.8',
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
    selectorConfigVersion: '2026.12.7',
  })
  assert.equal(maeCapacityPoll.command, null)
  assert.equal(maeCapacityPoll.decision, 'blocked_capacity')

  // Raise daily limit to 5 -> operational interval still blocks!
  db.prepare('UPDATE organization_settings SET daily_limit=5 WHERE organization_id=?').run(
    owner.org,
  )
  const maeIntervalPoll = await poll(maeAcc.id, 'executor_mae_001', policy.revision, {
    selectorConfigVersion: '2026.12.7',
  })
  assert.equal(maeIntervalPoll.command, null)
  assert.equal(maeIntervalPoll.decision, 'blocked_interval')

  // Final observability verification on /api/operations/autonomy.
  const finalReport = await api('/operations/autonomy')
  const danielFinal = finalReport.profiles.find((p) => p.accountId === danielAcc.id)
  assert.equal(danielFinal.executor.loadedSelectorVersion, '2026.12.7')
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
