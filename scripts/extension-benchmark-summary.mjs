import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const outcomes = new Set(['correct', 'false_positive', 'false_negative', 'error'])
const metrics = ['durationMs', 'cpuMs', 'heapDeltaBytes', 'domQueries', 'longTasks']

function indexSamples(samples) {
  if (!Array.isArray(samples)) throw new TypeError('Expected sample array')
  const scenarios = new Map()
  for (const row of samples) {
    if (
      !row ||
      typeof row.scenario !== 'string' ||
      !row.scenario.trim() ||
      typeof row.sampleId !== 'string' ||
      !row.sampleId.trim() ||
      !outcomes.has(row.result) ||
      !Number.isFinite(row.durationMs)
    ) {
      throw new TypeError('Invalid benchmark sample')
    }

    for (const key of metrics) {
      const value = row[key]
      if (value === undefined && key !== 'durationMs') continue
      if (!Number.isFinite(value) || (key !== 'heapDeltaBytes' && value < 0)) {
        throw new TypeError('Invalid numeric metric')
      }
      if (['domQueries', 'longTasks'].includes(key) && !Number.isSafeInteger(value)) {
        throw new TypeError('Invalid count')
      }
    }

    if (!scenarios.has(row.scenario)) scenarios.set(row.scenario, new Map())
    const entries = scenarios.get(row.scenario)
    if (entries.has(row.sampleId)) throw new Error('Duplicate sample ID')
    entries.set(row.sampleId, row)
  }
  if (!scenarios.size) throw new Error('No benchmark scenarios')
  return scenarios
}

function describe(values) {
  const sorted = [...values].sort((a, b) => a - b)
  const n = sorted.length
  const middle = Math.floor(n / 2)
  return {
    median: n % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2,
    p95: sorted[Math.ceil(n * 0.95) - 1],
  }
}

function summarize(rows) {
  const counts = Object.fromEntries([...outcomes].map((result) => [result, 0]))
  for (const row of rows) counts[row.result]++
  const measurements = {}
  for (const key of metrics) {
    const values = rows.map((row) => row[key])
    measurements[key] = values.every(Number.isFinite) ? describe(values) : null
  }
  return { samples: rows.length, counts, measurements }
}

export function compareBenchmarkSamples({ baseline, candidate }) {
  const oldScenarios = indexSamples(baseline)
  const newScenarios = indexSamples(candidate)
  if (oldScenarios.size !== newScenarios.size) throw new Error('Scenario sets differ')

  const scenarios = []
  for (const [scenario, oldRows] of oldScenarios) {
    const newRows = newScenarios.get(scenario)
    if (
      !newRows ||
      oldRows.size < 30 ||
      oldRows.size !== newRows.size ||
      [...oldRows.keys()].some((id) => !newRows.has(id))
    ) {
      throw new Error('Expected at least 30 matching pairs per scenario')
    }

    const before = summarize([...oldRows.values()])
    const after = summarize([...newRows.values()])
    const regressions = [...oldRows].filter(
      ([id, row]) => row.result === 'correct' && newRows.get(id).result !== 'correct',
    ).length
    const correctnessGatePassed = after.counts.correct === newRows.size && regressions === 0
    scenarios.push({ scenario, before, after, regressions, correctnessGatePassed })
  }
  return {
    correctnessGatePassed: scenarios.every((row) => row.correctnessGatePassed),
    scenarios,
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.length !== 3) throw new Error('Provide one local JSON measurement file')
  const input = JSON.parse(readFileSync(process.argv[2], 'utf8'))
  const result = compareBenchmarkSamples(input)
  console.log(JSON.stringify(result, null, 2))
  if (!result.correctnessGatePassed) process.exitCode = 1
}
