import type { DatabaseSync } from 'node:sqlite'
import {
  consumerState,
  latestConsumerDecision,
  sanitizeConsumerDiagnostic,
} from './execution-diagnostics.ts'

type Account = { id: number; status: string; lastSeenAt: string | null; paused: number }
const recentMs = 300000
function timestamp(value: unknown) {
  if (typeof value !== 'string' || !value) return NaN
  return Date.parse(/(?:Z|[+-]\d\d:\d\d)$/.test(value) ? value : value.replace(' ', 'T') + 'Z')
}

// Advisory only. Presence cannot establish whether a Brave process or a
// Facebook session actually exists. Never launch, unpause or renew a lease.
export function profileSupervision(
  db: DatabaseSync,
  org: number,
  account: Account,
  now = Date.now(),
) {
  const id = account.id
  const seen = timestamp(account.lastSeenAt)
  const recent = Number.isFinite(seen) && seen <= now && now - seen <= recentMs
  const consumer = consumerState(db, org, id, now)
  const decision = latestConsumerDecision(db, org, id, now)
  const received = timestamp(decision?.receivedAt)
  // A cached diagnostic can be retransmitted on each heartbeat. Do not
  // treat a diagnostic with an old client timestamp as fresh evidence.
  const diagnostic = sanitizeConsumerDiagnostic(decision)
  const observed = diagnostic?.at
  const fresh =
    recent &&
    Number.isFinite(received) &&
    received <= now &&
    now - received <= recentMs &&
    typeof observed === 'number' &&
    observed <= now &&
    now - observed <= recentMs
  const code = fresh && typeof diagnostic?.code === 'string' ? diagnostic.code : null
  const work = db
    .prepare(
      `SELECT COALESCE(SUM(status='filling'),0) active,
    COALESCE(SUM(status='awaiting_confirmation'),0) review
    FROM publication_jobs WHERE organization_id=? AND social_account_id=?`,
    )
    .get(org, id) as { active: number; review: number }
  let state: string
  let guidance: string
  if (work.active || work.review || code === 'execution_pending' || code === 'dispatch_confirmed') {
    state = 'execution_or_review'
    guidance =
      'Preserve a aba e as evidências. Confira trabalhos ativos ou em revisão; não reinicie o perfil nem repita publicação.'
  } else if (account.paused) {
    state = 'server_paused'
    guidance = 'Respeite a pausa configurada no servidor.'
  } else if (!recent || account.status !== 'connected') {
    state = 'presence_unconfirmed'
    guidance =
      'Confira se o perfil correto do Brave está aberto, extensão ativa e conectada à API. Sem sinal não identifica a causa.'
  } else if (code === 'session_missing' || code === 'api_unauthorized') {
    state = 'session_check'
    guidance =
      'Verifique a sessão AutoFlow na extensão. A renovação válida é automática; se a sessão foi revogada, autentique manualmente.'
  } else if (code === 'facebook_not_ready') {
    state = 'facebook_check'
    guidance = 'Confira a sessão e a página do Facebook manualmente, inclusive eventuais desafios.'
  } else if (consumer.state === 'paused') {
    state = 'consumer_paused'
    guidance = 'Respeite a pausa local. Confira a extensão antes de retomar manualmente.'
  } else if (consumer.state !== 'enabled') {
    state = 'consumer_unknown'
    guidance = 'Aguarde uma nova comunicação da extensão; o sinal anterior não autoriza retomada.'
  } else if (
    code &&
    ['queue_http_error', 'dispatch_failed', 'consumer_check_failed', 'prepare_rejected'].includes(
      code,
    )
  ) {
    state = 'operational_check'
    guidance = 'Confira os diagnósticos e aguarde a próxima verificação; não force novo trabalho.'
  } else if (
    code &&
    [
      'daily_limit',
      'operational_interval',
      'scheduled_wait',
      'no_eligible_job',
      'queue_empty',
    ].includes(code)
  ) {
    state = 'waiting'
    guidance = 'Aguarde a fila e as regras operacionais existentes.'
  } else {
    state = 'presence_confirmed'
    guidance =
      'Comunicação local recente. Isso não confirma login Facebook, elegibilidade ou publicação.'
  }
  return {
    state,
    guidance,
    recentPresence: recent,
    diagnosticCode: code,
    consumerState: consumer.state,
    activeJobs: work.active,
    reviewJobs: work.review,
    executed: false,
  }
}
export function profileSupervisionReport(db: DatabaseSync, org: number, now = Date.now()) {
  const rows = db
    .prepare(
      `SELECT id,substr(label,1,120) label,status,last_seen_at lastSeenAt,
    COALESCE(automation_paused,0) paused FROM social_accounts WHERE organization_id=? ORDER BY id LIMIT 251`,
    )
    .all(org) as (Account & { label: string })[]
  return {
    readOnly: true,
    timestamp: new Date(now).toISOString(),
    truncated: rows.length > 250,
    profiles: rows.slice(0, 250).map((row) => ({
      id: row.id,
      label: row.label,
      lastSeenAt: row.lastSeenAt,
      ...profileSupervision(db, org, row, now),
    })),
    note: 'Sinais locais; não identifica processo Brave, login Facebook ou autorização de publicação. Nenhuma ação executada.',
  }
}
