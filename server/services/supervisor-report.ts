import { autonomyPolicyReport } from './autonomy-policy.ts'
import type { DatabaseSync } from 'node:sqlite'
import { operationalRecommendations } from './operational-recommendations.ts'
import { profileSupervisionReport } from './profile-supervision.ts'
import { readInfrastructureReport } from './infrastructure-report.ts'

const labels: Record<string, string> = {
  open_result_conflict: 'Conflitos de resultado',
  publication_uncertain: 'Publicação incerta',
  manual_review: 'Revisão manual',
  execution_error: 'Erro de execução',
  missing_photos: 'Fotos ausentes',
  incomplete_vehicle: 'Cadastro incompleto',
  shared_photo: 'Fotos coincidentes',
  no_eligible_profile: 'Veículos sem perfil elegível',
  profile_disconnected: 'Perfis desconectados',
  profile_stale: 'Perfis sem presença recente',
  consumer_unknown: 'Consumo não confirmado',
  consumer_operational_block: 'Falha operacional do consumidor',
  profile_paused: 'Perfis pausados',
  consumer_paused: 'Consumidores pausados',
  queue_daily_limit: 'Limite diário atingido',
  existing_pending_or_active: 'Trabalho pendente ou em andamento',
  existing_confirmed_work: 'Trabalho concluído registrado',
  existing_listing_guard: 'Proteção de anúncio existente',
  recurrence_disabled: 'Piloto recorrente desativado',
}
const units = {
  jobs: 'trabalho(s)',
  vehicles: 'veículo(s)',
  profiles: 'perfil(is)',
  configuration: 'configuração',
}
const priorities = { review: 'Revisão', attention: 'Atenção', waiting: 'Espera' }

// Fixed guidance and identifiers only; no model call, secret or arbitrary
// description. The daily report and on-demand command share the same logic.
const profileLabels: Record<string, string> = {
  execution_or_review: 'Execução/revisão',
  server_paused: 'Pausa no servidor',
  presence_unconfirmed: 'Presença não confirmada',
  session_check: 'Verificar sessão AutoFlow',
  facebook_check: 'Verificar Facebook',
  consumer_paused: 'Pausa local',
  consumer_unknown: 'Consumo não confirmado',
  operational_check: 'Verificar operação',
  waiting: 'Aguardando fila/regras',
  presence_confirmed: 'Presença recente',
}
export function supervisorProfileLines(
  db: DatabaseSync,
  org: number,
  compact = false,
  now = Date.now(),
) {
  const report = profileSupervisionReport(db, org, now)
  const counts = new Map<string, number>()
  for (const p of report.profiles) counts.set(p.state, (counts.get(p.state) || 0) + 1)
  const lines = [
    'Perfis supervisionados: ' +
      report.profiles.length +
      (report.truncated ? ' (limite da consulta)' : '') +
      '.',
  ]
  for (const [state, label] of Object.entries(profileLabels)) {
    const n = counts.get(state) || 0
    if (n) lines.push(label + ': ' + n)
  }
  if (!compact) {
    const relevant = report.profiles.filter(
      (p) => !['waiting', 'presence_confirmed'].includes(p.state),
    )
    for (const p of relevant.slice(0, 5))
      lines.push(
        'Perfil #' + p.id + ': ' + (profileLabels[p.state] || 'Verificar') + '. ' + p.guidance,
      )
    if (relevant.length > 5) lines.push('Outros perfis a verificar: ' + (relevant.length - 5) + '.')
  }
  lines.push('Presença não confirma login Facebook.')
  return lines
}
export function centralAutonomyLines(
  db: DatabaseSync,
  org: number,
  compact = false,
  now = Date.now(),
) {
  const policy = db
    .prepare(
      'SELECT central_managed managed,enabled,revision FROM autonomy_policies WHERE organization_id=?',
    )
    .get(org) as { managed: number; enabled: number; revision: number } | undefined
  if (!policy) return ['Controle central: indisponível.']
  if (policy.managed !== 1) return ['Controle central: migração não ativada.']
  const report = autonomyPolicyReport(db, org)
  const wanted = report.profiles.filter((p) => p.desiredAutomaticConsumption)
  const applied = report.profiles.filter(
    (p) =>
      p.application?.running &&
      Date.parse(p.application.reportedAt) <= now &&
      now - Date.parse(p.application.reportedAt) <= 90000,
  )
  const summary = report.summary
  const hasFull = (summary?.modesCount.full ?? 0) > 0
  const lines = [
    'Controle central: ' +
      (policy.enabled === 1 ? 'autorizado' : 'pausado') +
      ' · revisão ' +
      policy.revision +
      ' · protocolo ' +
      report.protocolVersion +
      '.',
    'Modos: full ' +
      (summary?.modesCount.full ?? 0) +
      ' · supervisionado ' +
      (summary?.modesCount.supervised ?? 0) +
      ' · manual ' +
      (summary?.modesCount.manual ?? 0) +
      ' · desativado ' +
      (summary?.modesCount.disabled ?? 0) +
      '.',
    'Consumo desejado: ' +
      wanted.length +
      ' · aplicação ativa reportada: ' +
      applied.length +
      (report.truncated ? ' (lista parcial)' : '') +
      '.',
    'Perfis online: ' +
      (summary?.onlineProfiles ?? 0) +
      ' · offline: ' +
      (summary?.offlineProfiles ?? 0) +
      ' · Protocolo 3: ' +
      (summary?.compatibleProfiles ?? 0) +
      '.',
  ]
  if (summary) {
    lines.push(
      'Fila: ' +
        summary.pendingJobsCount +
        ' pendente(s) · ' +
        summary.activeJobsCount +
        ' em execução · ' +
        summary.reviewJobsCount +
        ' revisão · ' +
        summary.errorJobsCount +
        ' erro(s) · recuperações 24h: ' +
        summary.recoveries24h +
        '.',
    )
  }
  if (!compact) {
    for (const p of report.profiles.slice(0, 12)) {
      const conn = p.executor?.extensionConnected ? 'online' : 'offline'
      const state =
        p.observed?.state === 'execution_or_review'
          ? 'execução/revisão'
          : p.observed?.state === 'server_paused'
            ? 'pausa no servidor'
            : p.synchronization.localPause && p.synchronization.localPause !== 'none'
              ? 'pausa local (' + p.synchronization.localPause + ')'
              : p.activeCommand
                ? 'comando ' + p.activeCommand.deliveryState + ' (#' + p.activeCommand.jobId + ')'
                : applied.some((x) => x.accountId === p.accountId)
                  ? 'consumo autorizado reportado'
                  : p.application
                    ? 'consumo parado reportado'
                    : p.synchronization.state === 'not_reported'
                      ? 'sem sinal recente'
                      : 'aplicação não confirmada'
      const block = p.executor?.blockReason ? ' · ' + p.executor.blockReason.slice(0, 80) : ''
      lines.push(
        'Perfil #' + p.accountId + ' [' + p.desiredMode + '/' + conn + ']: ' + state + block + '.',
      )
    }
    if (report.profiles.length > 12)
      lines.push('Outros perfis: ' + (report.profiles.length - 12) + '. Consulte o painel.')
  }
  lines.push(
    hasFull
      ? 'Modos centrais ativos (inclui full com revalidação); presença não comprova login ou publicação.'
      : 'Controle central ativo (sem modo full); presença não comprova login ou publicação.',
  )
  return lines
}

export function queueStatusLines(db: DatabaseSync, org: number, now = Date.now()) {
  const counts = db
    .prepare(
      'SELECT status,COUNT(*) n FROM publication_jobs WHERE organization_id=? GROUP BY status',
    )
    .all(org) as Array<{ status: string; n: number }>
  const count = (s: string) => counts.find((r) => r.status === s)?.n ?? 0
  let activeCommands: number
  try {
    activeCommands = (
      db
        .prepare(
          "SELECT COUNT(*) n FROM central_execution_commands WHERE organization_id=? AND delivery_state IN ('issued','delivered','acknowledged','started')",
        )
        .get(org) as { n: number }
    ).n
  } catch {
    activeCommands = 0
  }
  const recoveries24h = (
    db
      .prepare(
        `SELECT COUNT(*) n FROM publication_job_events
         WHERE organization_id=? AND datetime(created_at)>=datetime('now','-24 hours')
           AND event_type IN ('stalled_recovered','auto_retry_scheduled','late_publish_confirmed','central_command_expired','reassigned')`,
      )
      .get(org) as { n: number }
  ).n
  const upcoming = db
    .prepare(
      `SELECT j.id,j.scheduled_at scheduledAt,COALESCE(a.label,'Perfil') label
       FROM publication_jobs j
       LEFT JOIN social_accounts a ON a.id=j.social_account_id AND a.organization_id=j.organization_id
       WHERE j.organization_id=? AND j.status='pending' AND j.paused=0
       ORDER BY COALESCE(j.scheduled_at,j.created_at) ASC,j.id ASC LIMIT 5`,
    )
    .all(org) as Array<{ id: number; scheduledAt: string | null; label: string }>
  const failures = db
    .prepare(
      `SELECT j.id,j.error_code errorCode,COALESCE(a.label,'Perfil') label
       FROM publication_jobs j
       LEFT JOIN social_accounts a ON a.id=j.social_account_id AND a.organization_id=j.organization_id
       WHERE j.organization_id=? AND j.status='error'
       ORDER BY j.updated_at DESC,j.id DESC LIMIT 3`,
    )
    .all(org) as Array<{ id: number; errorCode: string | null; label: string }>

  const lines = [
    '📋 AutoFlow — fila e execuções',
    'Pendentes: ' +
      count('pending') +
      ' · Em execução: ' +
      count('filling') +
      ' (comandos ativos: ' +
      activeCommands +
      ')',
    'Aguardando revisão: ' +
      count('awaiting_confirmation') +
      ' · Com erro: ' +
      count('error') +
      ' · Recuperações (24h): ' +
      recoveries24h,
    ...centralAutonomyLines(db, org, true, now),
  ]
  if (upcoming.length) {
    lines.push('Próximos agendamentos:')
    for (const item of upcoming) {
      const label = String(item.label).replace(/\s+/g, ' ').slice(0, 32)
      lines.push(
        '• #' +
          item.id +
          ' (' +
          label +
          ') · ' +
          (item.scheduledAt ? item.scheduledAt : 'imediato'),
      )
    }
  } else {
    lines.push('Nenhum trabalho pendente na fila.')
  }
  if (failures.length) {
    lines.push('Falhas recentes:')
    for (const fail of failures) {
      const label = String(fail.label).replace(/\s+/g, ' ').slice(0, 32)
      const reason = String(fail.errorCode || 'erro não detalhado')
        .replace(/\s+/g, ' ')
        .slice(0, 70)
      lines.push('• #' + fail.id + ' (' + label + '): ' + reason)
    }
  }
  lines.push('Consulta somente leitura. Nenhuma ação foi executada.')
  return lines.join('\n').slice(0, 3900)
}
export function supervisorReport(db: DatabaseSync, org: number, compact = false, now = Date.now()) {
  const snapshot = operationalRecommendations(db, org, 3)
  const maximum = compact ? 3 : 6
  const findings = snapshot.recommendations.slice(0, maximum)
  const lines = [
    '🔎 AutoFlow — supervisão operacional',
    readInfrastructureReport(org, now),
    'Piloto recorrente: ' + (snapshot.recurringEnabled ? 'ativado' : 'desativado'),
    'Perfis elegíveis: ' + snapshot.eligibleProfiles,
    'Veículos prontos: ' +
      snapshot.readyVehicles +
      ' · passam nas verificações iniciais: ' +
      snapshot.passingInitialChecks,
    ...centralAutonomyLines(db, org, true, now),
    ...supervisorProfileLines(db, org, compact, now),
    ...(findings.length
      ? []
      : ['Nenhum dos gargalos monitorados foi identificado nesta consulta.']),
  ]
  for (const finding of findings) {
    const examples = finding.exampleIds.length ? ' (#' + finding.exampleIds.join(', #') + ')' : ''
    lines.push(
      priorities[finding.severity] +
        ': ' +
        (labels[finding.code] || 'Verificação operacional') +
        ' — ' +
        finding.count +
        ' ' +
        units[finding.unit] +
        examples,
    )
    if (!compact) lines.push('Orientação: ' + finding.instruction)
  }
  if (snapshot.recommendations.length > maximum)
    lines.push(
      'Outros tipos de ocorrência: ' +
        (snapshot.recommendations.length - maximum) +
        '. Consulte o painel' +
        (compact ? ' ou /supervisao' : '') +
        '.',
    )
  lines.push('Dados locais; contagens podem se sobrepor. Nenhuma ação foi executada.')
  return lines.join('\n')
}
