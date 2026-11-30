import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  infrastructureReportLine,
  readInfrastructureReport,
} from '../server/services/infrastructure-report.ts'
const now = Date.parse('2026-11-27T00:31:00Z')
const observation = {
  version: 1,
  state: 'ready',
  checkedAt: new Date(now - 60000).toISOString(),
  intervalMinutes: 2,
  recovery: 'observe',
}
assert.match(infrastructureReportLine(observation, now), /saudável · observado há 1 min/)
assert.match(
  infrastructureReportLine(
    { ...observation, checkedAt: new Date(now - 360000).toISOString() },
    now,
  ),
  /observação vencida/,
)
assert.match(
  infrastructureReportLine({ ...observation, checkedAt: new Date(now + 1000).toISOString() }, now),
  /sem observação válida/,
)
assert.match(
  infrastructureReportLine({ ...observation, state: 'secret-token' }, now),
  /sem observação válida/,
)
assert.match(
  infrastructureReportLine({ ...observation, recovery: 'secret-token' }, now),
  /sem observação válida/,
)
assert.match(
  infrastructureReportLine({ ...observation, intervalMinutes: 61 }, now),
  /sem observação válida/,
)
const dir = mkdtempSync(join(tmpdir(), 'autoflow-host-report-'))
try {
  const env = { DATA_DIR: dir, AUTOFLOW_INFRA_REPORT_ORG_ID: '1' }
  const path = join(dir, 'docker-monitor-report.json')
  assert.match(readInfrastructureReport(1, now, env), /sem observação válida/)
  writeFileSync(path, JSON.stringify({ ...observation, raw: 'secret-token' }))
  assert.match(readInfrastructureReport(1, now, env), /saudável/)
  assert(!readInfrastructureReport(1, now, env).includes('secret-token'))
  assert.match(readInfrastructureReport(2, now, env), /não configurado/)
  assert.match(readInfrastructureReport(1, now, { DATA_DIR: dir }), /não configurado/)
  writeFileSync(path, 'x'.repeat(4097))
  assert.match(readInfrastructureReport(1, now, env), /sem observação válida/)
  writeFileSync(path, '{bad')
  assert.match(readInfrastructureReport(1, now, env), /sem observação válida/)
} finally {
  rmSync(dir, { recursive: true, force: true })
}
console.log(
  '✓ Host monitor report: explicit organization, freshness, bounded read and fixed metadata only',
)
