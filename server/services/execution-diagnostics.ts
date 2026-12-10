// Closed vocabulary and bounded numeric metadata only. Never persist URLs, tokens,
// image bytes, arbitrary external text or page content in these diagnostics.
const executionCodes = new Set([
  'form_started',
  'form_hydrated',
  'fields_checked',
  'fields_revalidated',
  'field_recovery_attempted',
  'field_false_positive_detected',
  'field_preflight_blocked',
  'duplicate_option_resolved',
  'location_suggestions_inspected',
  'location_recovery_attempted',
  'photos_started',
  'photos_empty',
  'photo_identity_unverified',
  'photo_previous_pending',
  'photo_input_missing',
  'photo_address_rejected',
  'photo_download_failed',
  'photo_downloaded',
  'photo_count_unverified',
  'photo_accepted',
  'photo_accept_timeout',
  'photos_retry',
  'stage_checked',
  'advance_button_checked',
  'advanced',
  'advance_failed',
  'groups_checked',
  'publish_gate_evaluated',
  'publish_gate_blocked',
  'publish_button_checked',
  'publish_button_detected',
  'publish_button_unavailable',
  'publish_authorization_requested',
  'publish_authorization_granted',
  'publish_authorization_rejected',
  'publish_intent_persisted',
  'publish_click_dispatched',
  'publish_duplicate_prevented',
  'publication_confirmed',
  'transmission_checked',
  'location_checked',
  'publication_uncertain',
  'publication_not_clicked',
  'publication_result_persisted',
  'execution_tab_close_requested',
  'execution_tab_closed',
  'execution_tab_close_failed',
  'form_finished',
  'field_selection_checked',
  'field_focus_diagnosis',
  'dependency_invalidated',
  'stage_timing',
  'stage_transition',
  'stage_transition_timeout',
])
const consumerCodes = new Set([
  'consumer_paused',
  'execution_pending',
  'unresolved_work_blocked',
  'selector_recovery_pending',
  'executor_busy',
  'other_instance_active',
  'session_missing',
  'api_unauthorized',
  'queue_http_error',
  'daily_limit',
  'operational_interval',
  'scheduled_wait',
  'no_eligible_job',
  'queue_empty',
  'job_selected',
  'facebook_not_ready',
  'prepare_rejected',
  'dispatch_confirmed',
  'dispatch_failed',
  'dispatch_failed_auto_recovered',
  'navigation_loop_detected',
  'init_attempts_exhausted',
  'command_init_aborted',
  'content_script_unavailable',
  'content_script_build_mismatch',
  'page_load_timeout',
  'execution_tab_close_requested',
  'execution_tab_closed',
  'execution_tab_close_failed',
  'premature_tab_closed_during_publish',
  'consumer_check_failed',
])
function sanitizeEntry(
  value: unknown,
  codes: Set<string>,
  limits: Record<string, number>,
  stringLimits: Record<string, number> = {},
) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const input = value as Record<string, unknown>
  if (typeof input.code !== 'string' || !codes.has(input.code)) return null
  const result: Record<string, string | number> = { code: input.code }
  for (const [key, limit] of Object.entries(limits)) {
    const n = input[key]
    if (typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 && n <= limit) result[key] = n
  }
  for (const [key, limit] of Object.entries(stringLimits)) {
    const text = input[key]
    if (typeof text === 'string' && text.trim()) result[key] = text.trim().slice(0, limit)
  }
  return result
}
export function sanitizeExecutionDiagnostics(value: unknown) {
  if (!Array.isArray(value)) return []
  return value
    .slice(0, 100)
    .map((entry) =>
      sanitizeEntry(
        entry,
        executionCodes,
        {
          elapsedMs: 86400000,
          index: 20,
          count: 100,
          expected: 100,
          httpStatus: 599,
          expectedKind: 2,
          observedKind: 3,
          controlFound: 1,
          matched: 1,
          locationMatchMode: 3,
          locationProofState: 2,
          locationInvalid: 1,
          locationFailureCode: 10,
          locationGeoKind: 4,
          locationNativeValid: 2,
          listFound: 1,
          listBusy: 1,
          suggestionCount: 50,
          cityOptionCount: 50,
          addressOptionCount: 50,
          duplicateOptionCount: 20,
          selectedCount: 20,
          fieldCode: 15,
          falsePositiveCode: 6,
          stageCode: 3,
          urlMatched: 1,
          headingMatched: 1,
          buttonState: 2,
          formInvalidCount: 20,
          limitReached: 1,
          existingSelected: 20,
          confirmationKind: 3,
          selectionCode: 10,
          equivalenceKind: 2,
          optionCount: 500,
          approximateCount: 50,
          scrollCount: 200,
          listOpen: 1,
          durationMs: 3600000,
          dependentFieldCode: 15,
          retryable: 1,
          stageKind: 4,
          stageStateCode: 6,
          controlsConfirmed: 1,
          stabilityObservations: 5,
          groupsExpected: 20,
          groupsConfirmed: 20,
          groupsUnavailable: 20,
          visibleCheckboxCount: 500,
          visibleWithoutIdCount: 20,
          ambiguousCount: 20,
          restrictedCount: 20,
          allowed: 1,
          validationOnly: 1,
          autoPublish: 1,
          advanced: 1,
          fieldsReady: 1,
          nativeFormValid: 1,
          groupsRequired: 1,
          groupsReady: 1,
          blockedReasonsCount: 20,
          candidateCount: 20,
          clickDispatched: 1,
          closed: 1,
          tabId: Number.MAX_SAFE_INTEGER,
        },
        {
          stage: 40,
          reason: 80,
          reasons: 240,
          buttonCondition: 32,
          commandPurpose: 32,
          reservationState: 40,
          confirmationStatus: 40,
          documentId: 120,
          commandUid: 120,
          buildFingerprint: 64,
        },
      ),
    )
    .filter((entry) => entry !== null)
}
export function sanitizeConsumerDiagnostic(value: unknown) {
  return sanitizeEntry(
    value,
    consumerCodes,
    {
      at: 9999999999999,
      jobId: Number.MAX_SAFE_INTEGER,
      queueSize: 100000,
      retryAfterSeconds: 86400000,
      httpStatus: 599,
      pendingResultCount: 100,
      leaseRemainingSeconds: 86400000,
      stageCode: 20,
      transitionPending: 1,
      tabId: Number.MAX_SAFE_INTEGER,
      attempts: 100,
      elapsedMs: 86400000,
    },
    {
      commandUid: 120,
      executionStage: 40,
      previousStage: 40,
      leaseState: 30,
      documentId: 120,
      navReason: 60,
      component: 40,
      buildFingerprint: 64,
      abortReason: 80,
    },
  )
}

// Latest sanitized consumer decision is ephemeral and scoped to this database.
const consumerDecisions = new WeakMap<
  object,
  Map<
    string,
    { diagnostic: NonNullable<ReturnType<typeof sanitizeConsumerDiagnostic>>; receivedAt: number }
  >
>()
export function recordConsumerDecision(
  db: object,
  org: number,
  accountId: number,
  value: unknown,
  now = Date.now(),
) {
  let entries = consumerDecisions.get(db)
  if (!entries) {
    entries = new Map()
    consumerDecisions.set(db, entries)
  }
  for (const [key, entry] of entries) if (now - entry.receivedAt > 300000) entries.delete(key)
  const key = org + ':' + accountId
  const diagnostic = sanitizeConsumerDiagnostic(value)
  if (diagnostic) entries.set(key, { diagnostic, receivedAt: now })
  else entries.delete(key)
}
export function latestConsumerDecision(
  db: object,
  org: number,
  accountId: number,
  now = Date.now(),
) {
  const entry = consumerDecisions.get(db)?.get(org + ':' + accountId)
  return entry && now - entry.receivedAt <= 300000
    ? { ...entry.diagnostic, receivedAt: new Date(entry.receivedAt).toISOString() }
    : null
}

// Presence means connectivity to AutoFlow, not operational readiness. A
// current explicit failure is a reason to defer automatic planning to this
// profile, without modifying its pause state or transferring existing work.
// The local consumer keeps checking and can report a normal decision again.
const consumerOperationalBlocks = new Set([
  'consumer_paused',
  'session_missing',
  'api_unauthorized',
  'queue_http_error',
  'facebook_not_ready',
  'dispatch_failed',
  'consumer_check_failed',
])
export function consumerOperationalBlock(
  db: object,
  org: number,
  accountId: number,
  now = Date.now(),
) {
  const decision = consumerDecisions.get(db)?.get(org + ':' + accountId)
  const code = decision && now - decision.receivedAt <= 300000 ? decision.diagnostic.code : null
  return typeof code === 'string' && consumerOperationalBlocks.has(code) ? code : null
}

// Last observed consumer state is advisory, scoped to this server/database.
// A restart or stale heartbeat means unknown, never permission to publish.
const consumerStates = new WeakMap<object, Map<string, { enabled: boolean; reportedAt: number }>>()
type ConsumerRunSource = 'presence' | 'commands_poll'
const consumerRunSamples = new WeakMap<
  object,
  Map<
    string,
    Partial<
      Record<
        ConsumerRunSource,
        {
          autoRun: boolean
          receivedAt: number
          diagnosticAt: number | null
          policyRevision: number | null
        }
      >
    >
  >
>()
export function recordConsumerState(
  db: object,
  org: number,
  accountId: number,
  value: unknown,
  now = Date.now(),
  observation?: { source: ConsumerRunSource; diagnostic: unknown; policyRevision: unknown },
) {
  let states = consumerStates.get(db)
  if (!states) {
    states = new Map()
    consumerStates.set(db, states)
  }
  const key = org + ':' + accountId
  for (const [id, state] of states) if (now - state.reportedAt > 300000) states.delete(id)
  if (typeof value !== 'boolean') {
    states.delete(key)
    return
  }
  states.set(key, { enabled: value, reportedAt: now })
  if (observation) {
    let samples = consumerRunSamples.get(db)
    if (!samples) {
      samples = new Map()
      consumerRunSamples.set(db, samples)
    }
    for (const [id, records] of samples) {
      if (Object.values(records).every((sample) => now - sample.receivedAt > 300000))
        samples.delete(id)
    }
    const records = samples.get(key) || {}
    const at = sanitizeConsumerDiagnostic(observation.diagnostic)?.at
    records[observation.source] = {
      autoRun: value,
      receivedAt: now,
      diagnosticAt: typeof at === 'number' ? at : null,
      policyRevision:
        typeof observation.policyRevision === 'number' &&
        Number.isSafeInteger(observation.policyRevision)
          ? observation.policyRevision
          : null,
    }
    samples.set(key, records)
  }
}

export function advisoryConsumerRunSamples(
  db: object,
  org: number,
  accountId: number,
  now = Date.now(),
) {
  const records = consumerRunSamples.get(db)?.get(org + ':' + accountId) || {}
  return Object.entries(records)
    .filter(([, sample]) => now - sample.receivedAt <= 300000)
    .map(([source, sample]) => ({ source, ...sample }))
}
export function consumerState(db: object, org: number, accountId: number, now = Date.now()) {
  const state = consumerStates.get(db)?.get(org + ':' + accountId)
  return state && now - state.reportedAt <= 300000
    ? {
        state: state.enabled ? 'enabled' : 'paused',
        reportedAt: new Date(state.reportedAt).toISOString(),
      }
    : { state: 'unknown', reportedAt: null }
}
