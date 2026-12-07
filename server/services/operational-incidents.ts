import type { DatabaseSync } from 'node:sqlite'

type IncidentKind =
  | 'publication_uncertain'
  | 'execution_error'
  | 'selector_drift'
  | 'duplicate_risk'
  | 'slow_execution'

const incidentMetadataCache = new WeakMap<DatabaseSync, boolean>()
function hasIncidentMetadataColumns(db: DatabaseSync): boolean {
  const cached = incidentMetadataCache.get(db)
  if (cached !== undefined) return cached
  try {
    const cols = db.prepare('PRAGMA table_info(operational_incidents)').all() as Array<{
      name: string
    }>
    const ok =
      cols.some((c) => c.name === 'category') &&
      cols.some((c) => c.name === 'resolution_reason') &&
      cols.some((c) => c.name === 'recoverable')
    if (ok) incidentMetadataCache.set(db, true)
    return ok
  } catch {
    return false
  }
}

const incidentTypes: Record<
  string,
  {
    kind: IncidentKind
    severity: 'warning' | 'critical'
    summary: string
    category: string
    component: string
    recoverable: boolean
  }
> = {
  publish_result_unknown: {
    kind: 'publication_uncertain',
    severity: 'critical',
    summary: 'Resultado da publicação incerto. Confira Seus classificados antes de repetir.',
    category: 'publication_uncertainty',
    component: 'marketplace_publish',
    recoverable: false,
  },
  stalled_publish_ambiguous: {
    kind: 'publication_uncertain',
    severity: 'critical',
    summary: 'Execução interrompida após possível publicação. Confirmação humana obrigatória.',
    category: 'publication_uncertainty',
    component: 'marketplace_publish',
    recoverable: false,
  },
  stalled_exhausted: {
    kind: 'execution_error',
    severity: 'critical',
    summary: 'Limite de recuperação de travamento esgotado. Revisão necessária.',
    category: 'stalled_execution',
    component: 'orchestrator',
    recoverable: false,
  },
  job_isolated_exhausted: {
    kind: 'execution_error',
    severity: 'warning',
    summary:
      'Trabalho falhou antes da publicação e esgotou tentativas; isolado sem bloquear outros veículos.',
    category: 'exhausted_pre_publish',
    component: 'orchestrator',
    recoverable: false,
  },
  selector_circuit_breaker_opened: {
    kind: 'selector_drift',
    severity: 'critical',
    summary: 'Alteração no formulário do Facebook bloqueou a automação deste perfil.',
    category: 'selector_drift',
    component: 'marketplace_selectors',
    recoverable: true,
  },
  duplicate_blocked: {
    kind: 'duplicate_risk',
    severity: 'warning',
    summary: 'Bloqueio preventivo de uma possível publicação duplicada.',
    category: 'duplicate_guard',
    component: 'deduplication',
    recoverable: false,
  },
  job_nearly_stuck: {
    kind: 'slow_execution',
    severity: 'warning',
    summary: 'Execução próxima do limite de tempo configurado.',
    category: 'slow_execution',
    component: 'extension_worker',
    recoverable: true,
  },
}

export function inferIncidentTaxonomy(kind: string): {
  category: string
  component: string
  recoverable: boolean
} {
  switch (kind) {
    case 'selector_drift':
      return { category: 'selector_drift', component: 'marketplace_selectors', recoverable: true }
    case 'publication_uncertain':
      return {
        category: 'publication_uncertainty',
        component: 'marketplace_publish',
        recoverable: false,
      }
    case 'duplicate_risk':
      return { category: 'duplicate_guard', component: 'deduplication', recoverable: false }
    case 'slow_execution':
      return { category: 'slow_execution', component: 'extension_worker', recoverable: true }
    case 'execution_error':
      return { category: 'stalled_execution', component: 'orchestrator', recoverable: false }
    default:
      return { category: 'operational_issue', component: 'orchestrator', recoverable: false }
  }
}

const completionEvents = new Set([
  'auto_published',
  'late_publish_confirmed',
  'confirmed_published',
  'marked_removed',
  'canceled',
])

// Called after the matching publication event was recorded, in the caller's
// existing transaction when present. This does not modify a publication's status.
export function recordOperationalSignal(
  db: DatabaseSync,
  organizationId: number,
  jobId: number,
  eventType: string,
  details: Record<string, unknown> = {},
  actorId: number | null = null,
): void {
  const job = db
    .prepare(
      'SELECT status, social_account_id accountId FROM publication_jobs WHERE organization_id=? AND id=?',
    )
    .get(organizationId, jobId) as { status: string; accountId: number } | undefined
  if (!job) return

  if (completionEvents.has(eventType)) {
    resolveJobIncidents(db, organizationId, jobId, eventType)
    return
  }
  if (
    eventType === 'selector_circuit_breaker_closed' ||
    eventType === 'selector_recovery_validated'
  ) {
    resolveJobIncidents(db, organizationId, jobId, eventType, ['selector_drift', 'execution_error'])
    const targetAccountId =
      typeof details.accountId === 'number' && Number.isSafeInteger(details.accountId)
        ? details.accountId
        : job.accountId
    if (targetAccountId) {
      resolveAccountIncidents(db, organizationId, targetAccountId, eventType, ['selector_drift'])
    }
    return
  }
  if (
    eventType === 'auto_retry_scheduled' ||
    eventType === 'retry_requested' ||
    eventType === 'stalled_recovered' ||
    eventType === 'selector_recovery_requeued'
  ) {
    const kinds: IncidentKind[] = ['execution_error', 'slow_execution']
    if (eventType === 'selector_recovery_requeued') kinds.push('selector_drift')
    // Manual reset to pending is only allowed after the operator confirms that
    // Facebook did NOT publish; in that case the uncertain-result alert is resolved.
    if (eventType === 'retry_requested' && job.status === 'pending')
      kinds.push('publication_uncertain')
    resolveJobIncidents(db, organizationId, jobId, eventType, kinds)
    return
  }
  if (eventType === 'filled_waiting_confirmation' || eventType === 'filling_started') {
    resolveJobIncidents(db, organizationId, jobId, eventType, ['slow_execution'])
  }

  let signal = incidentTypes[eventType]
  if (eventType === 'fill_error') {
    // Do not create an incident for an error which was already auto-retried.
    // A possible publish attempt always requires manual confirmation.
    if (job.status === 'awaiting_confirmation') signal = incidentTypes.publish_result_unknown
    else if (job.status === 'error')
      signal = {
        kind: 'execution_error',
        severity: 'warning',
        summary: 'Preenchimento falhou. Revise o trabalho antes de tentar novamente.',
        category: 'fill_failure',
        component: 'extension_content',
        recoverable: true,
      }
  }
  if (!signal) return
  // Never trust external error text as a notification title or HTML.
  const message =
    typeof details.error === 'string'
      ? details.error.slice(0, 200)
      : typeof details.reason === 'string'
        ? details.reason.slice(0, 200)
        : ''
  const summary = message ? `${signal.summary} Detalhe: ${message}` : signal.summary
  const buildFingerprint =
    typeof details.buildFingerprint === 'string' ? details.buildFingerprint.slice(0, 64) : ''
  const correlationKey = `${signal.kind}:acc:${job.accountId}:job:${jobId}`
  const withMeta = hasIncidentMetadataColumns(db)

  const existing = db
    .prepare(
      'SELECT id,status FROM operational_incidents WHERE organization_id=? AND publication_job_id=? AND kind=?',
    )
    .get(organizationId, jobId, signal.kind) as { id: number; status: string } | undefined
  if (existing) {
    if (withMeta) {
      db.prepare(
        `UPDATE operational_incidents
         SET status=CASE WHEN status='resolved' THEN 'open' ELSE status END,
           severity=?,summary=?,category=?,component=?,
           build_fingerprint=CASE WHEN ?!='' THEN ? ELSE build_fingerprint END,
           recoverable=?,correlation_key=?,resolution_reason='',
           occurrence_count=occurrence_count+1,
           last_seen_at=CURRENT_TIMESTAMP,
           acknowledged_at=CASE WHEN status='resolved' THEN NULL ELSE acknowledged_at END,
           acknowledged_by=CASE WHEN status='resolved' THEN NULL ELSE acknowledged_by END,
           resolved_at=NULL,resolved_by=NULL
         WHERE id=? AND organization_id=?`,
      ).run(
        signal.severity,
        summary,
        signal.category,
        signal.component,
        buildFingerprint,
        buildFingerprint,
        signal.recoverable ? 1 : 0,
        correlationKey,
        existing.id,
        organizationId,
      )
    } else {
      db.prepare(
        `UPDATE operational_incidents
         SET status=CASE WHEN status='resolved' THEN 'open' ELSE status END,
           severity=?,summary=?,occurrence_count=occurrence_count+1,
           last_seen_at=CURRENT_TIMESTAMP,
           acknowledged_at=CASE WHEN status='resolved' THEN NULL ELSE acknowledged_at END,
           acknowledged_by=CASE WHEN status='resolved' THEN NULL ELSE acknowledged_by END,
           resolved_at=NULL,resolved_by=NULL
         WHERE id=? AND organization_id=?`,
      ).run(signal.severity, summary, existing.id, organizationId)
    }
    db.prepare(
      `INSERT INTO operational_incident_actions(organization_id,incident_id,action,actor_user_id,note)
       VALUES (?,?,?,?,?)`,
    ).run(
      organizationId,
      existing.id,
      existing.status === 'resolved' ? 'reopened' : 'occurred',
      actorId,
      eventType,
    )
    return
  }
  const id = Number(
    (withMeta
      ? db
          .prepare(
            `INSERT INTO operational_incidents
              (organization_id,publication_job_id,kind,severity,summary,category,component,build_fingerprint,recoverable,correlation_key)
              VALUES (?,?,?,?,?,?,?,?,?,?)`,
          )
          .run(
            organizationId,
            jobId,
            signal.kind,
            signal.severity,
            summary,
            signal.category,
            signal.component,
            buildFingerprint,
            signal.recoverable ? 1 : 0,
            correlationKey,
          )
      : db
          .prepare(
            `INSERT INTO operational_incidents
              (organization_id,publication_job_id,kind,severity,summary)
              VALUES (?,?,?,?,?)`,
          )
          .run(organizationId, jobId, signal.kind, signal.severity, summary)
    ).lastInsertRowid,
  )
  db.prepare(
    `INSERT INTO operational_incident_actions(organization_id,incident_id,action,actor_user_id,note)
     VALUES (?,?,'opened',?,?)`,
  ).run(organizationId, id, actorId, eventType)
}

export function resolveJobIncidents(
  db: DatabaseSync,
  organizationId: number,
  jobId: number,
  reason: string,
  kinds?: IncidentKind[],
) {
  const withMeta = hasIncidentMetadataColumns(db)
  const rows = db
    .prepare(
      `SELECT id FROM operational_incidents WHERE organization_id=? AND publication_job_id=?
      AND status!='resolved' ${kinds?.length ? `AND kind IN (${kinds.map(() => '?').join(',')})` : ''}`,
    )
    .all(organizationId, jobId, ...(kinds || [])) as Array<{ id: number }>
  for (const row of rows) {
    if (withMeta) {
      db.prepare(
        `UPDATE operational_incidents SET status='resolved',resolved_at=CURRENT_TIMESTAMP,
          resolved_by=NULL,resolution_reason=? WHERE organization_id=? AND id=? AND status!='resolved'`,
      ).run(reason.slice(0, 120), organizationId, row.id)
    } else {
      db.prepare(
        `UPDATE operational_incidents SET status='resolved',resolved_at=CURRENT_TIMESTAMP,
          resolved_by=NULL WHERE organization_id=? AND id=? AND status!='resolved'`,
      ).run(organizationId, row.id)
    }
    db.prepare(
      `INSERT INTO operational_incident_actions (organization_id,incident_id,action,note)
       VALUES (?,?,'auto_resolved',?)`,
    ).run(organizationId, row.id, reason)
  }
}

export function resolveAccountIncidents(
  db: DatabaseSync,
  organizationId: number,
  accountId: number,
  reason: string,
  kinds: IncidentKind[],
) {
  if (!kinds.length) return
  const withMeta = hasIncidentMetadataColumns(db)
  const rows = db
    .prepare(
      `SELECT i.id
       FROM operational_incidents i
       JOIN publication_jobs j ON j.id=i.publication_job_id AND j.organization_id=i.organization_id
       WHERE i.organization_id=? AND j.social_account_id=? AND i.status!='resolved'
         AND i.kind IN (${kinds.map(() => '?').join(',')})`,
    )
    .all(organizationId, accountId, ...kinds) as Array<{ id: number }>
  for (const row of rows) {
    if (withMeta) {
      db.prepare(
        `UPDATE operational_incidents SET status='resolved',resolved_at=CURRENT_TIMESTAMP,
          resolved_by=NULL,resolution_reason=? WHERE organization_id=? AND id=? AND status!='resolved'`,
      ).run(reason.slice(0, 120), organizationId, row.id)
    } else {
      db.prepare(
        `UPDATE operational_incidents SET status='resolved',resolved_at=CURRENT_TIMESTAMP,
          resolved_by=NULL WHERE organization_id=? AND id=? AND status!='resolved'`,
      ).run(organizationId, row.id)
    }
    db.prepare(
      `INSERT INTO operational_incident_actions (organization_id,incident_id,action,note)
       VALUES (?,?,'auto_resolved',?)`,
    ).run(organizationId, row.id, reason)
  }
}
