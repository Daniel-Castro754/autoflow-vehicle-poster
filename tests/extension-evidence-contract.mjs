import assert from 'node:assert/strict'
import { evaluateFixtureEvidence } from './helpers/extension-evidence-contract.mjs'

function fixture() {
  const controls = Array.from({ length: 20 }, (_, index) => ({
    id: 'control-' + index,
    value: true,
  }))
  const contract = { fixtureId: 'synthetic-review', revision: 2, controls }
  const snapshot = {
    fixtureId: contract.fixtureId,
    revision: 2,
    complete: true,
    busy: false,
    stable: true,
    controls: controls.map(({ id, value }) => ({
      id,
      observedId: id,
      value,
      revision: 2,
      connected: true,
      visible: true,
      enabled: true,
      stable: true,
    })),
  }
  return { contract, snapshot }
}

function rejects(reason, mutate) {
  const { contract, snapshot } = fixture()
  mutate(contract, snapshot)
  const result = evaluateFixtureEvidence(contract, snapshot)
  assert.equal(result.passed, false, reason)
  assert.ok(result.reasons.includes(reason), reason)
}

const { contract, snapshot } = fixture()
assert.deepEqual(evaluateFixtureEvidence(contract, snapshot), { passed: true, reasons: [] })
assert.equal(evaluateFixtureEvidence(null, snapshot).passed, false)
assert.equal(evaluateFixtureEvidence(contract, null).passed, false)

rejects('snapshot_binding_mismatch', (_, report) => {
  report.fixtureId = 'other-fixture'
})
rejects('snapshot_binding_mismatch', (_, report) => {
  report.revision = 1
})
rejects('snapshot_incomplete', (_, report) => {
  report.busy = true
})
rejects('snapshot_incomplete', (_, report) => {
  delete report.stable
})
rejects('missing_observation', (_, report) => {
  report.controls.splice(17)
})
rejects('duplicate_observation', (_, report) => {
  report.controls.push({ ...report.controls[0] })
})
rejects('duplicate_expectation', (expected) => {
  expected.controls.push({ ...expected.controls[0] })
})
rejects('unexpected_observation', (_, report) => {
  report.controls.push({ id: 'extra' })
})
rejects('identity_mismatch', (_, report) => {
  report.controls[0].observedId = 'different-id'
})
rejects('identity_mismatch', (_, report) => {
  delete report.controls[0].observedId
})
rejects('stale_observation', (_, report) => {
  report.controls[0].revision = 1
})
rejects('value_mismatch', (_, report) => {
  report.controls[0].value = false
})
rejects('value_mismatch', (_, report) => {
  report.controls[0].value = 'true'
})
for (const property of ['connected', 'visible', 'enabled', 'stable']) {
  rejects('control_state_unverified', (_, report) => {
    report.controls[0][property] = false
  })
  rejects('control_state_unverified', (_, report) => {
    delete report.controls[0][property]
  })
}
rejects('invalid_observation', (_, report) => {
  report.controls[0] = null
})
rejects('invalid_contract', (expected) => {
  expected.controls[0].value = null
})

console.log('Fixture evidence contract: positive case and negative regressions OK')
