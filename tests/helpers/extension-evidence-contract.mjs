// Laboratory-only evidence contract. It does not authorize external actions.
function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function token(value) {
  return typeof value === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(value)
}

function validValue(value) {
  return typeof value === 'boolean' || (typeof value === 'string' && value.length <= 256)
}

function indexControls(rows, evidence, reasons) {
  const indexed = new Map()
  for (const row of rows) {
    if (!record(row) || !token(row.id)) {
      reasons.add(evidence ? 'invalid_observation' : 'invalid_contract')
      continue
    }
    if (indexed.has(row.id)) {
      reasons.add(evidence ? 'duplicate_observation' : 'duplicate_expectation')
      continue
    }
    indexed.set(row.id, row)
  }
  return indexed
}

export function evaluateFixtureEvidence(contract, snapshot) {
  const reasons = new Set()
  const result = () => ({
    passed: reasons.size === 0,
    reasons: [...reasons].sort(),
  })

  if (
    !record(contract) ||
    !token(contract.fixtureId) ||
    !Number.isSafeInteger(contract.revision) ||
    contract.revision < 1 ||
    !Array.isArray(contract.controls) ||
    contract.controls.length === 0 ||
    contract.controls.length > 100
  ) {
    reasons.add('invalid_contract')
    return result()
  }

  if (
    !record(snapshot) ||
    !Array.isArray(snapshot.controls) ||
    snapshot.controls.length > 100
  ) {
    reasons.add('invalid_snapshot')
    return result()
  }

  if (snapshot.fixtureId !== contract.fixtureId || snapshot.revision !== contract.revision) {
    reasons.add('snapshot_binding_mismatch')
  }
  if (snapshot.complete !== true || snapshot.busy !== false || snapshot.stable !== true) {
    reasons.add('snapshot_incomplete')
  }

  const expected = indexControls(contract.controls, false, reasons)
  const observed = indexControls(snapshot.controls, true, reasons)

  for (const [id, requirement] of expected) {
    if (!validValue(requirement.value)) reasons.add('invalid_contract')
    const item = observed.get(id)
    if (!item) {
      reasons.add('missing_observation')
      continue
    }
    if (
      item.connected !== true ||
      item.visible !== true ||
      item.enabled !== true ||
      item.stable !== true
    ) {
      reasons.add('control_state_unverified')
    }
    if (item.revision !== contract.revision) reasons.add('stale_observation')
    if (item.observedId !== id) reasons.add('identity_mismatch')
    if (!validValue(item.value) || item.value !== requirement.value) {
      reasons.add('value_mismatch')
    }
  }

  for (const id of observed.keys()) {
    if (!expected.has(id)) reasons.add('unexpected_observation')
  }
  return result()
}
