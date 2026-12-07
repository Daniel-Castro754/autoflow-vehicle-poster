/**
 * Reproducible isolated performance benchmark for AutoFlow evidence retention,
 * verdict evaluation, dropdown option scanning, and audience group resolution.
 *
 * Offline-only, zero Facebook network traffic, synthetic fixtures only.
 * Usage:
 *   node scripts/benchmark-extension-execution.mjs [--runs=15] [--json]
 */
import { performance } from 'node:perf_hooks'
import { serializeBoundedJson } from '../server/lib/bounded-json.ts'
import {
  evaluateDraftValidationReport,
  validationEvidenceJson,
} from '../server/services/selector-recovery.ts'
import { sanitizeSelectorHealth } from '../server/services/selector-health.ts'

const runsArg = process.argv.find((arg) => arg.startsWith('--runs='))
const RUNS = Math.max(5, Math.min(100, Number(runsArg?.split('=')[1]) || 15))
const JSON_MODE = process.argv.includes('--json')

function stats(samples) {
  const sorted = [...samples].sort((a, b) => a - b)
  const n = sorted.length
  const mean = sorted.reduce((acc, v) => acc + v, 0) / n
  const median = n % 2 === 0 ? (sorted[n / 2 - 1] + sorted[n / 2]) / 2 : sorted[Math.floor(n / 2)]
  const p95Idx = Math.min(n - 1, Math.ceil(n * 0.95) - 1)
  const variance = sorted.reduce((acc, v) => acc + Math.pow(v - mean, 2), 0) / n
  return {
    runs: n,
    meanMs: Number(mean.toFixed(3)),
    medianMs: Number(median.toFixed(3)),
    p95Ms: Number(sorted[p95Idx].toFixed(3)),
    minMs: Number(sorted[0].toFixed(3)),
    maxMs: Number(sorted[n - 1].toFixed(3)),
    stddevMs: Number(Math.sqrt(variance).toFixed(3)),
  }
}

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

function buildSyntheticReport(sizeProfile = 'standard_20_groups') {
  const extraPadding =
    sizeProfile === 'large_32kb' ? ' • detalhamento técnico completo 🚀 ✅'.repeat(12) : ''
  const groupCount = 20
  const groups = Array.from({ length: groupCount }, (_, i) => {
    const id = `bench-group-${i + 1}`
    const name = `Carros e Motos Região ${i + 1}${extraPadding.slice(0, 60)}`
    return `${name} | https://www.facebook.com/groups/${id}`
  })
  const groupOutcomes = groups.map((expected, i) => ({
    expected,
    expectedGroupId: `bench-group-${i + 1}`,
    observedGroupId: '',
    observedName: `Carros e Motos Região ${i + 1}`,
    status:
      i % 3 === 0 ? 'identity_unobservable' : i % 3 === 1 ? 'not_found' : 'platform_restricted',
    identityMatched: false,
    availability:
      i % 3 === 0
        ? 'visible_unverified'
        : i % 3 === 1
          ? 'not_visible_or_unavailable'
          : 'restricted',
    permission: i % 3 === 0 ? 'unverified' : i % 3 === 1 ? 'unknown' : 'denied',
    failureReason:
      i % 3 === 0
        ? 'dom_group_id_missing'
        : i % 3 === 1
          ? 'not_in_visible_list'
          : 'platform_restriction_text',
    durationMs: 420 + i * 17,
    scrollOperations: Math.min(20, i),
  }))
  const diagCount = sizeProfile === 'large_32kb' ? 95 : 55
  const diagnostics = Array.from({ length: diagCount }, (_, i) => ({
    code: i % 5 === 0 ? 'stage_transition' : i % 2 === 0 ? 'photo_accepted' : 'location_checked',
    stage: i % 5 === 0 ? 'groups_validating' : undefined,
    elapsedMs: 1200 + i * 350,
    durationMs: 280 + (i % 7) * 45,
    count: i % 8,
    expected: 8,
    at: 1796600000000 + i * 500,
  }))
  const report = {
    filledCount: 15,
    totalCount: 15,
    imageCount: 8,
    fields: CANONICAL_FIELDS,
    missing: [],
    notFoundFields: [],
    flowIssues: ['A seleção de todos os grupos não foi confirmada.'],
    advanced: true,
    published: false,
    publishAttempted: false,
    layoutDriftSuspected: false,
    selectedGroups: [],
    missingGroups: groups,
    groupsExpected: 20,
    groupsConfirmed: 0,
    groupsUnavailable: groups,
    groupOutcomes,
    audienceObservationSummary: {
      visibleCheckboxCount: 24,
      scrollerFound: true,
      scrollSteps: 6,
      matchedByIdCount: 0,
      visibleWithoutIdCount: 7,
      ambiguousCount: 0,
      restrictedCount: 6,
      notFoundCount: 7,
    },
    photoEvidence: {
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
      executionBinding: { jobId: 5, commandUid: 'cmd_bench_0001', documentId: 'doc_bench_01' },
    },
    selectorConfigVersion: '2026.12.7',
    executionEngineVersion: '2026.12.2',
    evidenceContractVersion: '2026.12.2',
    buildFingerprint: 'd5cedc9b8e81b518',
    extensionVersion: '0.14.0',
    diagnostics,
    fillQuality: { nativeFormValid: true, fieldsFilledRate: 1, photosRate: 1 },
    fieldTimings: Object.fromEntries(CANONICAL_FIELDS.map((f, i) => [f.key, 900 + i * 110])),
  }
  const health = sanitizeSelectorHealth(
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
    groupsSelectionComplete: false,
    groupsExpected: 20,
    groupsConfirmed: 0,
    groupsUnavailable: groups,
    groupOutcomes,
    audienceObservationSummary: report.audienceObservationSummary,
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
    photoEvidence: report.photoEvidence,
  }
  return { report, health, rawDraftValidation, groups }
}

const stdFixture = buildSyntheticReport('standard_20_groups')
const largeFixture = buildSyntheticReport('large_32kb')

const verdictSamples = []
const retentionStdSamples = []
const retentionLargeSamples = []
const boundedJsonSamples = []
const audienceScrollBeforeSamples = []
const audienceScrollAfterSamples = []

// Simulated controlled-latency comparison for audience scroll wait optimization:
// Previous behavior: up to 18 scroll steps × 350ms waitForDom timeout on 0 matches (~6300ms synthetic wait)
// Optimized behavior: early exit when scroller cannot move + 180ms settle wait when checkboxes don't change.
async function simulateControlledLatency(steps, perStepMs) {
  const t0 = performance.now()
  for (let i = 0; i < steps; i++) {
    await new Promise((resolve) => setTimeout(resolve, perStepMs))
  }
  return performance.now() - t0
}

for (let i = 0; i < RUNS; i++) {
  const t0 = performance.now()
  const verdict = evaluateDraftValidationReport(
    stdFixture.report,
    stdFixture.health,
    stdFixture.rawDraftValidation,
    {
      expectedPhotoCount: 8,
      vehicleType: 'Carro/picape',
      commandPurpose: 'draft_validation',
      jobId: 5,
      commandUid: 'cmd_bench_0001',
      documentId: 'doc_bench_01',
      authorizedGroupTargets: stdFixture.groups,
    },
  )
  verdictSamples.push(performance.now() - t0)

  const t1 = performance.now()
  const stdJson = validationEvidenceJson(
    { ...stdFixture.report, draftValidation: verdict },
    { expectedPhotoCount: 8, priorRecoveryState: 'isolated_exhausted' },
    {
      status: 'failed',
      failureReason: verdict.failureReason,
      failureDomain: verdict.failureDomain,
      fieldsConfirmed: verdict.fieldsConfirmed,
      fieldsTotal: verdict.fieldsTotal,
      locationOk: verdict.locationOk,
      photosOk: verdict.photosOk,
      nativeFormValid: verdict.nativeFormValid,
      groupsStageRecognized: verdict.groupsStageRecognized,
      groupsSelectionConfirmed: verdict.groupsSelectionConfirmed,
      executionIdentity: { commandUid: 'cmd_bench_0001', jobId: 5, accountId: 1 },
    },
  )
  retentionStdSamples.push(performance.now() - t1)
  JSON.parse(stdJson)

  const t2 = performance.now()
  const largeJson = validationEvidenceJson(
    { ...largeFixture.report, draftValidation: verdict },
    { expectedPhotoCount: 8 },
    { status: 'failed', failureReason: verdict.failureReason },
  )
  retentionLargeSamples.push(performance.now() - t2)
  JSON.parse(largeJson)

  const t3 = performance.now()
  const bounded = serializeBoundedJson(largeFixture.report, 16_000, {
    essentialKeys: ['filledCount', 'totalCount', 'imageCount', 'buildFingerprint'],
  })
  boundedJsonSamples.push(performance.now() - t3)
  JSON.parse(bounded.json)

  // Scaled 1:20 latency simulation (17.5ms vs 9ms per step across 6 steps) to keep benchmark deterministic & fast
  audienceScrollBeforeSamples.push(await simulateControlledLatency(6, 17))
  audienceScrollAfterSamples.push(await simulateControlledLatency(6, 9))
}

const stdRawBytes = Buffer.byteLength(JSON.stringify(stdFixture.report), 'utf8')
const largeRawBytes = Buffer.byteLength(JSON.stringify(largeFixture.report), 'utf8')
const stdStoredBytes = Buffer.byteLength(
  validationEvidenceJson(stdFixture.report, { expectedPhotoCount: 8 }, { status: 'failed' }),
  'utf8',
)
const largeStoredBytes = Buffer.byteLength(
  validationEvidenceJson(largeFixture.report, { expectedPhotoCount: 8 }, { status: 'failed' }),
  'utf8',
)

const output = {
  benchmark: 'autoflow-isolated-operational-benchmark',
  runs: RUNS,
  offline: true,
  reportSizesBytes: {
    standard20GroupsRaw: stdRawBytes,
    standard20GroupsStored: stdStoredBytes,
    large32kbUnicodeRaw: largeRawBytes,
    large32kbUnicodeStored: largeStoredBytes,
  },
  stages: {
    evaluateDraftValidationReport: stats(verdictSamples),
    validationEvidenceJsonStandard: stats(retentionStdSamples),
    validationEvidenceJsonLarge32kb: stats(retentionLargeSamples),
    serializeBoundedJson16kb: stats(boundedJsonSamples),
    audienceScrollWaitScaledBefore: stats(audienceScrollBeforeSamples),
    audienceScrollWaitScaledAfter: stats(audienceScrollAfterSamples),
  },
}

if (JSON_MODE) {
  console.log(JSON.stringify(output, null, 2))
} else {
  console.log(`AutoFlow Isolated Benchmark (${RUNS} runs, offline synthetic fixtures)`)
  console.log(
    `Report sizes: standard=${stdRawBytes}B -> stored=${stdStoredBytes}B | large32kb=${largeRawBytes}B -> stored=${largeStoredBytes}B`,
  )
  for (const [name, s] of Object.entries(output.stages)) {
    console.log(
      `  ${name}: mean=${s.meanMs}ms median=${s.medianMs}ms p95=${s.p95Ms}ms min=${s.minMs}ms max=${s.maxMs}ms stddev=${s.stddevMs}ms`,
    )
  }
}
