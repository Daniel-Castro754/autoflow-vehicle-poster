import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs'
import { join, resolve } from 'node:path'

const states: Record<string, string> = {
  ready: 'saudável',
  waiting: 'inicializando',
  stopped: 'parado ou pausado',
  unhealthy: 'healthcheck com falha',
  unexpected_container: 'container inesperado',
  engine_unavailable: 'Docker indisponível',
  container_unavailable: 'container indisponível',
  api_unavailable: 'API local indisponível',
}
const recovery: Record<string, string> = {
  disabled: 'desativada',
  maintenance: 'manutenção',
  manual_review: 'revisão manual',
  observe: 'observação',
  journal_invalid: 'histórico inválido',
  desktop_already_running: 'Desktop já aberto',
  desktop_missing: 'Desktop não localizado',
  awaiting_evidence: 'aguardando evidência',
  daily_budget: 'limite diário',
  cooldown: 'intervalo entre tentativas',
  state_changed: 'estado mudou',
  desktop_launch_requested: 'início do Desktop solicitado',
  launch_failed_or_unconfirmed: 'início não confirmado',
}
export function infrastructureReportLine(raw: unknown, now = Date.now()) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    return 'Monitor Windows: sem observação válida.'
  const data = raw as Record<string, unknown>
  if (
    data.version !== 1 ||
    typeof data.state !== 'string' ||
    !Object.hasOwn(states, data.state) ||
    typeof data.checkedAt !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}T/.test(data.checkedAt) ||
    typeof data.intervalMinutes !== 'number' ||
    !Number.isInteger(data.intervalMinutes) ||
    data.intervalMinutes < 2 ||
    data.intervalMinutes > 60 ||
    typeof data.recovery !== 'string' ||
    !Object.hasOwn(recovery, data.recovery)
  )
    return 'Monitor Windows: sem observação válida.'
  const stamp = Date.parse(data.checkedAt)
  if (!Number.isFinite(stamp) || stamp > now) return 'Monitor Windows: sem observação válida.'
  const age = now - stamp
  if (age > (2 * data.intervalMinutes + 1) * 60000)
    return 'Monitor Windows: observação vencida; estado atual desconhecido.'
  return (
    'Monitor Windows: ' +
    states[data.state] +
    ' · observado há ' +
    Math.floor(age / 60000) +
    ' min · recuperação: ' +
    recovery[data.recovery] +
    '.'
  )
}
// Host-wide information is explicitly authorized for one organization only.
// Read a small local snapshot, never call Docker, disclose paths or raw values.
export function readInfrastructureReport(
  org: number,
  now = Date.now(),
  env: NodeJS.ProcessEnv = process.env,
) {
  if (
    !/^[1-9]\d*$/.test(env.AUTOFLOW_INFRA_REPORT_ORG_ID || '') ||
    Number(env.AUTOFLOW_INFRA_REPORT_ORG_ID) !== org
  )
    return 'Monitor Windows: compartilhamento não configurado para esta organização.'
  const path = join(resolve(env.DATA_DIR || 'data'), 'docker-monitor-report.json')
  let fd: number | undefined
  try {
    fd = openSync(
      path,
      constants.O_RDONLY | (constants.O_NONBLOCK || 0) | (constants.O_NOFOLLOW || 0),
    )
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size > 4096) return infrastructureReportLine(null, now)
    const bytes = Buffer.alloc(4097)
    const length = readSync(fd, bytes, 0, bytes.length, 0)
    if (length > 4096 || length !== stat.size) return infrastructureReportLine(null, now)
    return infrastructureReportLine(JSON.parse(bytes.subarray(0, length).toString('utf8')), now)
  } catch {
    return infrastructureReportLine(null, now)
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}
