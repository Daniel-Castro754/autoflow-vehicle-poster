import assert from 'node:assert/strict'
import { compareBenchmarkSamples } from '../scripts/extension-benchmark-summary.mjs'

// These values are synthetic measurements for the statistics contract, not
// timings of an extension or real browser session.
const baseline = Array.from({ length: 30 }, (_, index) => ({
  scenario: 'local-fixture',
  sampleId: String(index),
  result: 'correct',
  durationMs: index + 1,
  domQueries: 2,
}))
const candidate = baseline.map((row) => ({ ...row, durationMs: row.durationMs / 2 }))

const comparison = compareBenchmarkSamples({ baseline, candidate })
assert.equal(comparison.correctnessGatePassed, true)
const before = comparison.scenarios[0].before.measurements
const after = comparison.scenarios[0].after.measurements
assert.deepEqual(before.durationMs, { median: 15.5, p95: 29 })
assert.deepEqual(after.durationMs, { median: 7.75, p95: 14.5 })
assert.equal(comparison.scenarios[0].after.measurements.cpuMs, null)

for (const result of ['false_positive', 'false_negative', 'error']) {
  const bad = candidate.map((row, index) => (index === 0 ? { ...row, result } : row))
  const report = compareBenchmarkSamples({ baseline, candidate: bad })
  assert.equal(report.correctnessGatePassed, false)
  assert.equal(report.scenarios[0].regressions, 1)
}

assert.throws(() => compareBenchmarkSamples({ baseline, candidate: candidate.slice(1) }))
assert.throws(() =>
  compareBenchmarkSamples({ baseline, candidate: [...candidate.slice(1), candidate[1]] }),
)
const negative = candidate.map((row, index) => {
  return index === 0 ? { ...row, durationMs: -1 } : row
})
assert.throws(() => compareBenchmarkSamples({ baseline, candidate: negative }))
assert.throws(() =>
  compareBenchmarkSamples({ baseline: baseline.slice(1), candidate: candidate.slice(1) }),
)
console.log('Benchmark summary: synthetic statistics and conservative correctness gate OK')
