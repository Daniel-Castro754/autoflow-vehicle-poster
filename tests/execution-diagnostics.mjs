import assert from 'node:assert/strict'
import {
  sanitizeExecutionDiagnostics,
  sanitizeConsumerDiagnostic,
} from '../server/services/execution-diagnostics.ts'
assert.deepEqual(
  sanitizeExecutionDiagnostics([
    { code: 'photo_download_failed', index: 2, httpStatus: 403, url: 'secret', token: 'secret' },
    { code: 'invalid', elapsedMs: 20 },
    { code: 'photo_accepted', index: 21, count: 3, elapsedMs: -1 },
  ]),
  [
    { code: 'photo_download_failed', index: 2, httpStatus: 403 },
    { code: 'photo_accepted', count: 3 },
  ],
)
assert.equal(sanitizeExecutionDiagnostics(Array(101).fill({ code: 'form_started' })).length, 100)
assert.deepEqual(
  sanitizeConsumerDiagnostic({
    code: 'operational_interval',
    retryAfterSeconds: 60,
    accountId: 42,
    password: 'secret',
  }),
  { code: 'operational_interval', retryAfterSeconds: 60 },
)
assert.equal(sanitizeConsumerDiagnostic({ code: 'arbitrary text' }), null)
console.log('Execution diagnostics: bounded codes, numeric metadata and sensitive field exclusion.')

import { publicationReviewKind } from '../server/services/publication-evidence.ts'
import {
  recordConsumerState,
  consumerState,
  recordConsumerDecision,
  consumerOperationalBlock,
} from '../server/services/execution-diagnostics.ts'
assert.equal(
  publicationReviewKind({
    status: 'awaiting_confirmation',
    fillReport: { published: false, publishAttempted: false, filledCount: 15, totalCount: 15 },
  }),
  'manual_review',
)
assert.equal(
  publicationReviewKind({
    status: 'awaiting_confirmation',
    fillReport: { published: false, publishAttempted: false, filledCount: 14, totalCount: 15 },
  }),
  'fill_incomplete',
)
assert.equal(
  publicationReviewKind({
    status: 'awaiting_confirmation',
    publishAttemptAt: '2026-11-25',
    fillReport: { published: false, publishAttempted: false },
  }),
  'publication_uncertain',
)
assert.equal(
  publicationReviewKind({ status: 'awaiting_confirmation', fillReport: '{}' }),
  'review_unknown',
)
const stateDb = {}
recordConsumerState(stateDb, 1, 2, false, 1000)
assert.equal(consumerState(stateDb, 1, 2, 1001).state, 'paused')
assert.equal(consumerState(stateDb, 2, 2, 1001).state, 'unknown')
assert.equal(consumerState(stateDb, 1, 2, 301001).state, 'unknown')
recordConsumerState(stateDb, 1, 2, true, 2000)
assert.equal(consumerState(stateDb, 1, 2, 2001).state, 'enabled')
recordConsumerState(stateDb, 1, 2, undefined, 2002)
assert.equal(consumerState(stateDb, 1, 2, 2003).state, 'unknown')

assert.deepEqual(
  sanitizeExecutionDiagnostics([
    {
      code: 'transmission_checked',
      expectedKind: 2,
      observedKind: 3,
      controlFound: 1,
      matched: 0,
      rawText: 'private',
    },
  ]),
  [{ code: 'transmission_checked', expectedKind: 2, observedKind: 3, controlFound: 1, matched: 0 }],
)
assert.deepEqual(
  sanitizeExecutionDiagnostics([
    {
      code: 'transmission_checked',
      expectedKind: 3,
      observedKind: 4,
      controlFound: 2,
      matched: -1,
    },
  ]),
  [{ code: 'transmission_checked' }],
)
assert.deepEqual(
  sanitizeExecutionDiagnostics([
    {
      code: 'stage_checked',
      stageCode: 2,
      urlMatched: 1,
      headingMatched: 1,
      buttonState: 2,
      pageUrl: 'https://www.facebook.com/private',
    },
    {
      code: 'advance_button_checked',
      buttonState: 1,
      formInvalidCount: 3,
    },
    {
      code: 'groups_checked',
      count: 18,
      expected: 20,
      existingSelected: 2,
      limitReached: 1,
    },
    {
      code: 'publish_button_checked',
      buttonState: 2,
      stageCode: 2,
    },
    {
      code: 'publish_duplicate_prevented',
    },
    {
      code: 'publication_confirmed',
      confirmationKind: 2,
    },
    {
      code: 'location_checked',
      controlFound: 1,
      matched: 1,
      locationMatchMode: 2,
      locationProofState: 2,
      locationInvalid: 0,
      rawCity: 'should-be-stripped',
    },
    {
      code: 'location_checked',
      controlFound: 1,
      matched: 0,
      locationMatchMode: 4,
      locationProofState: 3,
      locationInvalid: 2,
      locationFailureCode: 11,
      locationGeoKind: 5,
      locationNativeValid: 3,
    },
    {
      code: 'location_suggestions_inspected',
      controlFound: 1,
      listFound: 1,
      listBusy: 0,
      suggestionCount: 3,
      cityOptionCount: 1,
      addressOptionCount: 2,
      locationGeoKind: 3,
      locationNativeValid: 2,
      locationFailureCode: 0,
      rawTitles: 'strip-me',
    },
    {
      code: 'duplicate_option_resolved',
      duplicateOptionCount: 2,
      matched: 1,
      optionLabel: 'strip-me',
    },
    {
      code: 'field_preflight_blocked',
      count: 11,
      expected: 12,
      selectedCount: 2,
      formInvalidCount: 0,
    },
    {
      code: 'field_false_positive_detected',
      fieldCode: 3,
      falsePositiveCode: 1,
      rawField: 'strip-me',
    },
    {
      code: 'field_false_positive_detected',
      fieldCode: 16,
      falsePositiveCode: 7,
    },
    {
      code: 'photo_accept_timeout',
      index: 1,
      count: 0,
      selectedCount: 3,
    },
    {
      code: 'form_hydrated',
      count: 6,
      expected: 6,
      matched: 1,
      rawDom: 'strip-me',
    },
    {
      code: 'fields_revalidated',
      count: 14,
      expected: 14,
      formInvalidCount: 0,
    },
    {
      code: 'field_recovery_attempted',
      index: 1,
      count: 14,
      expected: 14,
      formInvalidCount: 1,
    },
    {
      code: 'location_recovery_attempted',
      index: 1,
      matched: 1,
      locationMatchMode: 2,
      locationProofState: 2,
      locationInvalid: 0,
      locationFailureCode: 8,
      secretText: 'strip-me',
    },
    {
      code: 'stage_checked',
      stageCode: 9,
      buttonState: 5,
      formInvalidCount: 99,
      confirmationKind: 7,
    },
  ]),
  [
    { code: 'stage_checked', stageCode: 2, urlMatched: 1, headingMatched: 1, buttonState: 2 },
    { code: 'advance_button_checked', buttonState: 1, formInvalidCount: 3 },
    { code: 'groups_checked', count: 18, expected: 20, existingSelected: 2, limitReached: 1 },
    { code: 'publish_button_checked', buttonState: 2, stageCode: 2 },
    { code: 'publish_duplicate_prevented' },
    { code: 'publication_confirmed', confirmationKind: 2 },
    {
      code: 'location_checked',
      controlFound: 1,
      matched: 1,
      locationMatchMode: 2,
      locationProofState: 2,
      locationInvalid: 0,
    },
    { code: 'location_checked', controlFound: 1, matched: 0 },
    {
      code: 'location_suggestions_inspected',
      controlFound: 1,
      listFound: 1,
      listBusy: 0,
      suggestionCount: 3,
      cityOptionCount: 1,
      addressOptionCount: 2,
      locationGeoKind: 3,
      locationNativeValid: 2,
      locationFailureCode: 0,
    },
    {
      code: 'duplicate_option_resolved',
      duplicateOptionCount: 2,
      matched: 1,
    },
    {
      code: 'field_preflight_blocked',
      count: 11,
      expected: 12,
      selectedCount: 2,
      formInvalidCount: 0,
    },
    {
      code: 'field_false_positive_detected',
      fieldCode: 3,
      falsePositiveCode: 1,
    },
    {
      code: 'field_false_positive_detected',
    },
    {
      code: 'photo_accept_timeout',
      index: 1,
      count: 0,
      selectedCount: 3,
    },
    { code: 'form_hydrated', count: 6, expected: 6, matched: 1 },
    { code: 'fields_revalidated', count: 14, expected: 14, formInvalidCount: 0 },
    {
      code: 'field_recovery_attempted',
      index: 1,
      count: 14,
      expected: 14,
      formInvalidCount: 1,
    },
    {
      code: 'location_recovery_attempted',
      index: 1,
      matched: 1,
      locationMatchMode: 2,
      locationProofState: 2,
      locationInvalid: 0,
      locationFailureCode: 8,
    },
    { code: 'stage_checked' },
  ],
)

// Operational isolation is advisory, time-bounded and scoped by tenant/profile.
const decisionDb = {}
for (const code of [
  'consumer_paused',
  'session_missing',
  'api_unauthorized',
  'queue_http_error',
  'facebook_not_ready',
  'dispatch_failed',
  'consumer_check_failed',
]) {
  recordConsumerDecision(decisionDb, 1, 2, { code, at: 1000 }, 1000)
  assert.equal(consumerOperationalBlock(decisionDb, 1, 2, 1001), code)
  assert.equal(consumerOperationalBlock(decisionDb, 1, 3, 1001), null)
  assert.equal(consumerOperationalBlock(decisionDb, 2, 2, 1001), null)
  assert.equal(consumerOperationalBlock(decisionDb, 1, 2, 301001), null)
}
for (const code of [
  'queue_empty',
  'scheduled_wait',
  'daily_limit',
  'operational_interval',
  'execution_pending',
  'dispatch_confirmed',
  'prepare_rejected',
]) {
  recordConsumerDecision(decisionDb, 1, 2, { code, at: 2000 }, 2000)
  assert.equal(consumerOperationalBlock(decisionDb, 1, 2, 2001), null)
}
console.log('Operational routing blocks: isolated, time-bounded, and cleared by normal decisions.')
