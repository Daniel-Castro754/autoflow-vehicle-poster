import type { IncomingMessage, ServerResponse } from 'node:http'
import type { DatabaseSync } from 'node:sqlite'
import { operationalHealth, prometheusMetrics } from '../services/operational-health.ts'
import { organizationScheduleHistory } from '../services/schedule-history.ts'
import { profileSupervisionReport } from '../services/profile-supervision.ts'
import { systemReadiness } from '../services/system-readiness.ts'
import { monitorFilters, operationalMonitor } from '../services/operational-monitor.ts'
import { workflowSnapshot } from '../services/publication-workflow.ts'
import { consolidatedOperationalDiagnostics } from '../services/operational-diagnostics.ts'

export function handleOperationsRoute(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  auth: { organizationId: number },
  db: DatabaseSync,
  send: (res: ServerResponse, status: number, data: unknown) => void,
  isAdmin = false,
): boolean {
  if (req.method === 'GET' && url.pathname === '/api/operations/workflows') {
    res.setHeader('Cache-Control', 'no-store')
    if (!isAdmin) send(res, 403, { error: 'Acesso restrito à administração.' })
    else send(res, 200, { workflows: workflowSnapshot(db, auth.organizationId) })
    return true
  }
  if (req.method === 'GET' && url.pathname === '/api/operations/diagnostics') {
    res.setHeader('Cache-Control', 'no-store')
    if (!isAdmin) {
      send(res, 403, {
        error: 'Somente administradores podem consultar o diagnóstico consolidado.',
      })
      return true
    }
    if (url.searchParams.get('download') === '1' || url.searchParams.get('format') === 'export') {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="autoflow-diagnostics-${stamp}.json"`,
      )
    }
    send(res, 200, consolidatedOperationalDiagnostics(db, auth.organizationId))
    return true
  }
  if (req.method === 'GET' && url.pathname === '/api/operations/profile-supervision') {
    res.setHeader('Cache-Control', 'no-store')
    if (!isAdmin) {
      send(res, 403, { error: 'Somente administradores podem consultar a supervisão dos perfis.' })
      return true
    }
    send(res, 200, profileSupervisionReport(db, auth.organizationId))
    return true
  }
  if (req.method === 'GET' && url.pathname === '/api/operations/monitor') {
    res.setHeader('Cache-Control', 'no-store')
    if (!isAdmin) {
      send(res, 403, { error: 'Somente administradores podem consultar o monitor.' })
      return true
    }
    let filters: ReturnType<typeof monitorFilters>
    try {
      filters = monitorFilters(url.searchParams)
    } catch {
      send(res, 400, { error: 'Filtros do monitor inválidos.' })
      return true
    }
    send(res, 200, operationalMonitor(db, auth.organizationId, filters))
    return true
  }
  if (req.method === 'GET' && url.pathname === '/api/health/readiness') {
    res.setHeader('Cache-Control', 'no-store')
    if (!isAdmin) {
      send(res, 403, { error: 'Somente administradores podem consultar o diagnóstico.' })
      return true
    }
    send(res, 200, systemReadiness(db, auth.organizationId))
    return true
  }
  if (req.method === 'GET' && url.pathname === '/api/operations/scheduling-insights') {
    const history = organizationScheduleHistory(db, auth.organizationId)
    const totalSamples = history.reduce((sum, hour) => sum + (hour.attemptCount || 0), 0)
    const successes = history.reduce((sum, hour) => sum + hour.successCount, 0)
    const ranked = history
      .filter((hour) => (hour.attemptCount || 0) >= 4)
      .map((hour) => ({
        dayOfWeek: hour.dayOfWeek,
        hour: hour.hour,
        samples: hour.attemptCount || 0,
        completions: hour.successCount,
        observedRate: Math.round((100 * hour.successCount) / (hour.attemptCount || 1)),
        score: (hour.successCount + 2) / ((hour.attemptCount || 0) + 4),
      }))
      .sort((a, b) => b.score - a.score || b.samples - a.samples)
      .slice(0, 5)
      .map((hour) => ({
        dayOfWeek: hour.dayOfWeek,
        hour: hour.hour,
        samples: hour.samples,
        completions: hour.completions,
        observedRate: hour.observedRate,
      }))
    res.setHeader('Cache-Control', 'no-store')
    send(res, 200, {
      eligible: totalSamples >= 20 && ranked.length > 0,
      totalSamples,
      totalCompletions: successes,
      completionRate: totalSamples ? Math.round((100 * successes) / totalSamples) : null,
      topSlots: totalSamples >= 20 ? ranked : [],
      metric: 'Conclusão operacional por tentativa terminal, não visualizações, leads ou vendas.',
      source: 'Registros locais dos últimos 180 dias; exclui publicações de resultado incerto.',
    })
    return true
  }
  if (req.method !== 'GET' || !['/api/health/detailed', '/api/metrics'].includes(url.pathname))
    return false
  const report = operationalHealth(db, auth.organizationId)
  res.setHeader('Cache-Control', 'no-store')
  if (url.pathname === '/api/metrics') {
    res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8' })
    res.end(prometheusMetrics(report))
  } else send(res, 200, { ok: true, ...report })
  return true
}
