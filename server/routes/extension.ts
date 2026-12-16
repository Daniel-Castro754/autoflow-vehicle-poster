import type { IncomingMessage, ServerResponse } from 'node:http'
import type { DatabaseSync } from 'node:sqlite'
import {
  WORKFLOW_VERSION,
  executionVersion,
  stageLimitSeconds,
} from '../services/publication-workflow.ts'
import { randomBytes } from 'node:crypto'
import { logger } from '../lib/logger.ts'
import { setRequestCorrelation } from '../lib/request-context.ts'
import { autonomyProfilePolicy } from '../services/autonomy-policy.ts'
import {
  centralExecutionStepGuard,
  centralManaged,
  centralPublishGuard,
  centralReservationGuard,
} from '../services/autonomy-guard.ts'
import {
  acknowledgeExecutionCommand,
  bindCommandDocument,
  CentralCommandError,
  completeExecutionCommand,
  pollExecutionCommand,
  recordOrchestratorDecision,
  recordPresenceSupervisionDecision,
  STAGE_TIMEOUT_MAX_SECONDS,
  startExecutionCommand,
} from '../services/central-orchestrator.ts'
import { sanitizeBuildIdentity } from '../services/build-identity.ts'
import {
  audienceTargetKey,
  canonicalGroupTarget,
  groupOutcomeIdentityMethod,
  matchesAuthorizedAudience,
  readCampaignReservationTargets,
  readCommandAudienceSnapshot,
  readJobAudiencePlan,
  recordProfileAudienceOutcomes,
} from '../services/audience-plan.ts'
import {
  abortDraftValidationInTx,
  completeDraftValidationInTx,
  evaluateDraftValidationReport,
  readPendingValidationRecord,
  readPriorRecoveryStateForCommand,
  resolveExpectedJobPhotoCount,
  sanitizePublishGate,
  sanitizeAudienceScanStopReason,
} from '../services/selector-recovery.ts'
import {
  fullHistoryPublicationMayExist,
  isPublicationResultUrl,
} from '../services/execution-reconciliation.ts'
import { parseSqliteTimestamp } from '../services/profile-capacity.ts'
import {
  recordStagedObservation,
  forgetStagedObservation,
  recordApplication,
  recordPauseOffer,
  takePauseRelease,
} from '../services/autonomy-sync.ts'
import { persistConsumerHistory } from '../services/consumer-history.ts'
import {
  openResultConflict,
  recordResultConflict,
  resultConflict,
  resultFingerprint,
  terminalConflictOutcome,
} from '../services/result-conflicts.ts'
import {
  sanitizeExecutionDiagnostics,
  sanitizeConsumerDiagnostic,
  recordConsumerState,
  recordConsumerDecision,
} from '../services/execution-diagnostics.ts'
import {
  sanitizeFieldDiagnostics,
  sanitizeFillQuality,
  sanitizeFieldTimings,
} from '../services/fill-quality.ts'
import {
  extractLastObservedStage,
  publicationMayExist,
  readPublicationReport,
  publicationReviewKind,
} from '../services/publication-evidence.ts'
import { findBestAccountForVehicle } from '../services/session-manager.ts'
import { calculateBackoff } from '../lib/retry.ts'
import { profileCapacity } from '../services/profile-capacity.ts'
import { publicationPhotoPayload, PhotoCurationConflict } from '../services/photo-curation.ts'
import { classifyExtensionFailure } from '../services/publication-policy.ts'
import {
  canonicalMarketplaceListing,
  recordConfirmedListing,
} from '../services/publication-ledger.ts'
import { prepareListingForPublication } from '../services/publication-service.ts'
import {
  calculateListingHash,
  listingSnapshotForVehicle,
  reserveListingHash,
  DuplicateListingHashError,
} from '../services/duplicate-checker.ts'
import { sendCriticalAlert } from '../services/alerting.ts'
import { getAlertCredentials } from '../services/credential-vault.ts'
import {
  openSelectorCircuitBreaker,
  recordSelectorHealth,
  sanitizeSelectorHealth,
  sanitizeVersionToken,
} from '../services/selector-health.ts'
import {
  ingestGroupObservations,
  recordGroupConfirmedPublications,
} from '../services/group-intelligence.ts'
import {
  extendCampaignReservationsInTx,
  releaseCampaignReservationsForJobInTx,
  reserveCampaignGroupsForJobInTx,
} from '../services/campaign-distribution.ts'

type AuthContext = { userId: number; organizationId: number; sessionId?: string }
type Group = { id: number; name: string; groupKey: string; url: string }
type Dependencies = {
  db: DatabaseSync
  send: (res: ServerResponse, status: number, data: unknown) => void
  jsonBody: (req: IncomingMessage, maxBytes?: number) => Promise<unknown>
  userById: (id: number) => unknown
  allowedExtensionAccount: (accountId: number, auth: AuthContext) => unknown
  marketplaceGroups: (organizationId: number, activeOnly?: boolean) => Group[]
  groupTarget: (group: Pick<Group, 'name' | 'url'>) => string
  jobsIncludeSoldVehicle: (ids: number[], organizationId: number) => boolean
  publicationDuplicateRisk: (
    organizationId: number,
    vehicleId: number,
    excludeJobId?: number,
  ) => (Record<string, unknown> & { message: string }) | null
  recordJobEvent: (
    organizationId: number,
    jobId: number,
    eventType: string,
    createdBy?: number | null,
    details?: Record<string, unknown>,
    fromAccountId?: number | null,
    toAccountId?: number | null,
  ) => void
  refreshVehiclePublicationStatus: (vehicleId: number, organizationId: number) => void
  parseGroupTarget: (value: unknown) => { name: string; groupKey: string; url: string }
  imageBaseUrl: string
  imageVariantSecret: string
}

export function isExtensionRoute(req: IncomingMessage, url: URL) {
  if (
    req.method === 'GET' &&
    ['/api/extension/accounts', '/api/extension/queue'].includes(url.pathname)
  )
    return true
  if (
    req.method === 'POST' &&
    [
      '/api/extension/presence',
      '/api/extension/conflicts/status',
      '/api/extension/commands/poll',
      '/api/extension/groups/telemetry',
    ].includes(url.pathname)
  )
    return true
  if (
    req.method === 'POST' &&
    /^\/api\/extension\/commands\/[a-zA-Z0-9_-]{12,120}\/(?:ack|start)$/.test(url.pathname)
  )
    return true
  const routes: Record<string, string[]> = {
    POST: [
      'prepare',
      'hide',
      'bind-document',
      'publish-check',
      'publish-started',
      'heartbeat',
      'publish-not-clicked',
    ],
    PATCH: ['fill-result'],
  }
  return Boolean(
    routes[req.method || '']?.some((action) =>
      new RegExp(`^/api/extension/jobs/\\d+/${action}$`).test(url.pathname),
    ),
  )
}

export async function handleExtensionRoute(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  auth: AuthContext,
  {
    db,
    send,
    jsonBody,
    userById,
    allowedExtensionAccount,
    marketplaceGroups,
    groupTarget,
    jobsIncludeSoldVehicle,
    publicationDuplicateRisk,
    recordJobEvent,
    refreshVehiclePublicationStatus,
    parseGroupTarget,
    imageBaseUrl,
    imageVariantSecret,
  }: Dependencies,
): Promise<void> {
  if (req.method === 'POST' && url.pathname === '/api/extension/commands/poll') {
    res.setHeader('Cache-Control', 'no-store')
    try {
      const raw = await jsonBody(req, 65536)
      return send(
        res,
        200,
        pollExecutionCommand(db, auth, raw, {
          allowedExtensionAccount,
          jobsIncludeSoldVehicle,
          publicationDuplicateRisk,
          recordJobEvent,
        }),
      )
    } catch (error) {
      if (error instanceof CentralCommandError)
        return send(res, error.status, {
          error: error.message,
          code: error.code,
          ...(error.extra || {}),
        })
      throw error
    }
  }
  const commandAction = url.pathname.match(
    /^\/api\/extension\/commands\/([a-zA-Z0-9_-]{12,120})\/(ack|start)$/,
  )
  if (req.method === 'POST' && commandAction) {
    res.setHeader('Cache-Control', 'no-store')
    try {
      const raw = await jsonBody(req, 16384)
      if (commandAction[2] === 'ack') {
        return send(
          res,
          200,
          acknowledgeExecutionCommand(db, auth, commandAction[1], raw, {
            allowedExtensionAccount,
          }),
        )
      }
      return send(
        res,
        200,
        startExecutionCommand(db, auth, commandAction[1], raw, {
          allowedExtensionAccount,
          jobsIncludeSoldVehicle,
          publicationDuplicateRisk,
          recordJobEvent,
          marketplaceGroups,
          groupTarget,
          imageBaseUrl,
          imageVariantSecret,
        }),
      )
    } catch (error) {
      if (error instanceof CentralCommandError)
        return send(res, error.status, {
          error: error.message,
          code: error.code,
          ...(error.extra || {}),
        })
      throw error
    }
  }
  if (req.method === 'POST' && url.pathname === '/api/extension/conflicts/status') {
    const body = (await jsonBody(req, 4096)) as Record<string, unknown>
    const id = Number(body?.conflictId),
      jobId = Number(body?.jobId)
    if (
      !Number.isSafeInteger(id) ||
      id < 1 ||
      !Number.isSafeInteger(jobId) ||
      jobId < 1 ||
      typeof body?.leaseToken !== 'string' ||
      !body.leaseToken
    )
      return send(res, 400, { error: 'Identidade de conflito inválida.' })
    const conflict = resultConflict(db, auth.organizationId, id)
    if (
      !conflict ||
      conflict.jobId !== jobId ||
      !allowedExtensionAccount(conflict.accountId, auth) ||
      conflict.fingerprint !== resultFingerprint(body.leaseToken, body)
    )
      return send(res, 404, { error: 'Conflito não encontrado para esta execução.' })
    const resolved = Boolean(
      conflict.outcome && conflict.outcome === terminalConflictOutcome(conflict.jobStatus),
    )
    return send(res, 200, {
      conflictId: id,
      jobId,
      resolved,
      outcome: resolved ? conflict.outcome : null,
    })
  }
  if (req.method === 'POST' && url.pathname === '/api/extension/groups/telemetry') {
    const raw = await jsonBody(req, 262144)
    const body =
      raw && typeof raw === 'object' && !Array.isArray(raw)
        ? (raw as Record<string, unknown>)
        : null
    const accountId = Number(body?.accountId)
    if (
      !Number.isSafeInteger(accountId) ||
      accountId <= 0 ||
      !allowedExtensionAccount(accountId, auth)
    ) {
      return send(res, 403, { error: 'Perfil do Brave não autorizado.' })
    }
    if (!Array.isArray(body?.groups)) {
      return send(res, 400, { error: 'Lista de grupos inválida.' })
    }
    try {
      const summary = ingestGroupObservations(db, auth.organizationId, accountId, body.groups, {
        defaultCollectedAt: typeof body.collectedAt === 'string' ? body.collectedAt : undefined,
      })
      return send(res, 200, { ok: true, ...summary })
    } catch (error) {
      logger.warn('GroupIntelligence', 'Falha complementar ao ingerir telemetria de grupos', {
        organizationId: auth.organizationId,
        accountId,
        error: error instanceof Error ? error.message : String(error),
      })
      return send(res, 500, { error: 'Não foi possível registrar os metadados dos grupos.' })
    }
  }
  if (req.method === 'POST' && url.pathname === '/api/extension/presence') {
    // Presence is only a signal from the extension, never proof of a valid
    // Facebook session or permission to publish. Paused profiles may report
    // liveness without having their pause removed.
    const raw = await jsonBody(req, 65536)
    const body =
      raw && typeof raw === 'object' && !Array.isArray(raw)
        ? (raw as Record<string, unknown>)
        : null
    const accountId = body?.accountId
    if (
      typeof accountId !== 'number' ||
      !Number.isSafeInteger(accountId) ||
      accountId <= 0 ||
      !allowedExtensionAccount(accountId, auth)
    ) {
      return send(res, 403, { error: 'Perfil do Brave não autorizado.' })
    }
    db.prepare(
      'UPDATE social_accounts SET last_seen_at=CURRENT_TIMESTAMP,status=?,last_consumer_auto_run=? ' +
        'WHERE id=? AND organization_id=?',
    ).run(
      'connected',
      typeof body?.autoRun === 'boolean' ? Number(body.autoRun) : null,
      accountId,
      auth.organizationId,
    )
    const syncPresence =
      body?.autonomySync && typeof body.autonomySync === 'object'
        ? (body.autonomySync as Record<string, unknown>)
        : null
    recordConsumerState(db, auth.organizationId, accountId, body?.autoRun, Date.now(), {
      source: 'presence',
      diagnostic: body?.diagnostic,
      policyRevision: syncPresence?.receivedRevision,
    })
    recordConsumerDecision(db, auth.organizationId, accountId, body?.diagnostic)
    try {
      persistConsumerHistory(
        db,
        auth.organizationId,
        accountId,
        body?.autoRun,
        body?.diagnostic,
        body?.diagnosticHistory,
      )
    } catch {
      // History is advisory: disk failure must not change the current heartbeat or pause.
      logger.warn('ExtensionConsumer', 'Não foi possível persistir histórico operacional', {
        organizationId: auth.organizationId,
        accountId,
      })
    }
    const diagnostic = sanitizeConsumerDiagnostic(body?.diagnostic)
    if (diagnostic)
      logger.info('ExtensionConsumer', 'Estado operacional do perfil', {
        organizationId: auth.organizationId,
        accountId,
        autoRun: typeof body?.autoRun === 'boolean' ? body.autoRun : null,
        autoRunSource: 'presence',
        policyRevision:
          typeof syncPresence?.receivedRevision === 'number' ? syncPresence.receivedRevision : null,
        ...diagnostic,
      })
    // Protocol negotiation is advisory. Old clients keep the exact legacy
    // response, and invalid metadata cannot affect existing execution state.
    try {
      if (body?.autonomySync !== undefined) {
        const current = autonomyProfilePolicy(db, auth.organizationId, accountId)
        const now = Date.now()
        const fbRaw =
          body.facebookSession &&
          typeof body.facebookSession === 'object' &&
          !Array.isArray(body.facebookSession)
            ? (body.facebookSession as Record<string, unknown>)
            : null
        const presenceBuild = sanitizeBuildIdentity(body)
        if (
          recordStagedObservation(
            db,
            auth.organizationId,
            accountId,
            current.revision,
            body.autonomySync,
            now,
            {
              userId: auth.userId,
              sessionId: auth.sessionId,
              ...(fbRaw && typeof fbRaw.ready === 'boolean' ? { facebookReady: fbRaw.ready } : {}),
              ...(fbRaw && typeof fbRaw.reason === 'string'
                ? { facebookReason: fbRaw.reason }
                : {}),
              ...(typeof body.extensionVersion === 'string'
                ? { extensionVersion: body.extensionVersion }
                : {}),
              ...(typeof body.selectorConfigVersion === 'string'
                ? { selectorConfigVersion: body.selectorConfigVersion }
                : {}),
              ...(presenceBuild.executionEngineVersion
                ? { executionEngineVersion: presenceBuild.executionEngineVersion }
                : {}),
              ...(presenceBuild.evidenceContractVersion
                ? { evidenceContractVersion: presenceBuild.evidenceContractVersion }
                : {}),
              ...(presenceBuild.buildCommit ? { buildCommit: presenceBuild.buildCommit } : {}),
              ...(presenceBuild.buildFingerprint
                ? { buildFingerprint: presenceBuild.buildFingerprint }
                : {}),
              ...(presenceBuild.componentHashes
                ? { componentHashes: presenceBuild.componentHashes }
                : {}),
            },
          )
        ) {
          recordApplication(
            db,
            auth.organizationId,
            accountId,
            auth.userId,
            auth.sessionId,
            body.autonomyApplication,
            body.autoRun,
            now,
          )
          recordPauseOffer(
            db,
            auth.organizationId,
            accountId,
            auth.userId,
            auth.sessionId,
            body.autonomyPause,
            body.autoRun,
            now,
          )
          if (current.enforcement === 'managed_guard') {
            const syncRaw =
              body.autonomySync && typeof body.autonomySync === 'object'
                ? (body.autonomySync as Record<string, unknown>)
                : null
            const localPauseCode =
              typeof syncRaw?.localPause === 'string' ? syncRaw.localPause : 'none'
            const acctPause = db
              .prepare(
                'SELECT automation_paused paused, automation_pause_reason pauseReason FROM social_accounts WHERE id=? AND organization_id=?',
              )
              .get(accountId, auth.organizationId) as
              { paused?: number; pauseReason?: string | null } | undefined
            recordPresenceSupervisionDecision(db, {
              organizationId: auth.organizationId,
              accountId,
              policyRevision: current.revision,
              autonomyMode: current.profile.desiredMode,
              localPause: localPauseCode,
              serverPaused: Boolean(acctPause?.paused),
              pauseReason: acctPause?.pauseReason,
              now,
            })
          }
          const release = takePauseRelease(
            db,
            auth.organizationId,
            accountId,
            current.revision,
            now,
          )
          res.setHeader('Cache-Control', 'no-store')
          return send(res, 200, {
            ok: true,
            autonomyPolicy: current,
            ...(release ? { autonomyRelease: release } : {}),
          })
        }
      }
      forgetStagedObservation(db, auth.organizationId, accountId)
    } catch {
      forgetStagedObservation(db, auth.organizationId, accountId)
    }
    return send(res, 200, { ok: true })
  }
  if (req.method === 'GET' && url.pathname === '/api/extension/accounts') {
    const current = userById(auth.userId) as { role?: string } | undefined
    const accounts =
      current?.role === 'admin'
        ? db
            .prepare(
              `SELECT a.id,a.label,a.browser_profile browserProfile,a.status,a.user_id userId,
              a.automation_paused automationPaused,a.automation_pause_reason automationPauseReason,a.automation_paused_at automationPausedAt,u.name owner
            FROM social_accounts a JOIN users u ON u.id=a.user_id WHERE a.organization_id=? ORDER BY u.name,a.label`,
            )
            .all(auth.organizationId)
        : db
            .prepare(
              `SELECT a.id,a.label,a.browser_profile browserProfile,a.status,a.user_id userId,
              a.automation_paused automationPaused,a.automation_pause_reason automationPauseReason,a.automation_paused_at automationPausedAt,u.name owner
            FROM social_accounts a JOIN users u ON u.id=a.user_id WHERE a.organization_id=? AND a.user_id=? ORDER BY a.label`,
            )
            .all(auth.organizationId, auth.userId)
    return send(res, 200, { accounts })
  }
  if (req.method === 'GET' && url.pathname === '/api/extension/queue') {
    const accountId = Number(url.searchParams.get('accountId'))
    const account = allowedExtensionAccount(accountId, auth) as
      | {
          id: number
          automationPaused?: number
          automationPauseReason?: string
          automationPausedAt?: string
          [key: string]: unknown
        }
      | undefined
    if (!account)
      return send(res, 403, { error: 'Selecione um perfil do Brave associado a este usuário.' })
    if (account.automationPaused)
      return send(res, 423, {
        error:
          account.automationPauseReason ||
          'A automação deste perfil foi pausada após falhas de seletores. Revise o Marketplace e retome pelo painel.',
        accountPaused: true,
        pausedAt: account.automationPausedAt || null,
      })
    db.prepare(
      'UPDATE social_accounts SET last_seen_at=CURRENT_TIMESTAMP,status=? WHERE id=? AND organization_id=?',
    ).run('connected', accountId, auth.organizationId)
    const jobs = db
      .prepare(
        `SELECT j.id jobId,j.vehicle_id vehicleId,j.status jobStatus,j.error_code errorCode,j.fill_report fillReport,j.publish_attempt_at publishAttemptAt,j.queue_priority queuePriority,j.scheduled_at scheduledAt,j.updated_at updatedAt,
        CASE WHEN j.lease_expires_at IS NOT NULL AND datetime(j.lease_expires_at)>CURRENT_TIMESTAMP THEN 1 ELSE 0 END locked,
        v.year,v.make,v.model,v.trim,v.price,v.km,v.status vehicleStatus,
        (SELECT COUNT(*) FROM vehicle_images i WHERE i.vehicle_id=v.id) imageCount,
        COALESCE(u.name,'Não atribuído') seller,a.label accountLabel
        FROM publication_jobs j JOIN vehicles v ON v.id=j.vehicle_id
        JOIN social_accounts a ON a.id=j.social_account_id LEFT JOIN users u ON u.id=v.assigned_user_id
        WHERE j.organization_id=? AND j.social_account_id=? AND v.status!='Vendido' AND v.sold_at IS NULL AND j.extension_visible=1 AND j.paused=0 AND (j.scheduled_at IS NULL OR datetime(j.scheduled_at)<=CURRENT_TIMESTAMP) AND j.status IN ('pending','filling','error','awaiting_confirmation')
        ORDER BY CASE j.status WHEN 'filling' THEN 0 ELSE 1 END,j.queue_priority,j.created_at`,
      )
      .all(auth.organizationId, accountId) as Array<Record<string, unknown>>
    for (const job of jobs) {
      let report: Record<string, unknown> = {}
      try {
        report = JSON.parse(String(job.fillReport || '{}'))
      } catch {
        /* relatório antigo */
      }
      job.publishUncertain =
        publicationMayExist({ publishAttemptAt: job.publishAttemptAt, fillReport: report }) ||
        openResultConflict(db, auth.organizationId, Number(job.jobId))
      job.reviewKind = publicationReviewKind({
        status: String(job.jobStatus),
        publishAttemptAt: job.publishAttemptAt,
        fillReport: report,
      })
      delete job.publishAttemptAt
      delete job.fillReport
    }
    const settings = db
      .prepare(
        `SELECT auto_advance autoAdvance,fill_groups fillGroups,target_groups targetGroups,auto_publish autoPublish,
        autopilot_enabled autopilotEnabled
        FROM organization_settings WHERE organization_id=?`,
      )
      .get(auth.organizationId) as Record<string, unknown> | undefined
    let targetGroups: string[] = []
    try {
      const parsed = JSON.parse(String(settings?.targetGroups || '[]'))
      if (Array.isArray(parsed)) targetGroups = parsed.map(String)
    } catch {
      /* lista antiga inválida */
    }
    const configuredGroups = marketplaceGroups(auth.organizationId, true)
    if (configuredGroups.length) targetGroups = configuredGroups.map(groupTarget)
    const nextScheduledAt = (
      db
        .prepare(
          `SELECT MIN(scheduled_at) scheduledAt FROM publication_jobs
        WHERE organization_id=? AND social_account_id=? AND extension_visible=1 AND paused=0
          AND status='pending' AND scheduled_at IS NOT NULL AND datetime(scheduled_at)>CURRENT_TIMESTAMP
          AND NOT EXISTS (SELECT 1 FROM vehicles v WHERE v.id=publication_jobs.vehicle_id AND (v.status='Vendido' OR v.sold_at IS NOT NULL))`,
        )
        .get(auth.organizationId, accountId) as { scheduledAt?: string | null }
    ).scheduledAt
    const managed = centralManaged(db, auth.organizationId)
    return send(res, 200, {
      account,
      jobs,
      nextScheduledAt,
      ...(managed
        ? { centralPolicy: autonomyProfilePolicy(db, auth.organizationId, accountId) }
        : {}),
      capacity: profileCapacity(db, auth.organizationId, accountId),
      automation: {
        autoAdvance: Boolean(settings?.autoAdvance),
        fillGroups: Boolean(settings?.fillGroups),
        targetGroups,
        autoPublish: !managed && Boolean(settings?.autoPublish),
        // Scheduling alone does not consent to automatic publication.
        autonomousMode: Boolean(
          !managed && settings?.autopilotEnabled && settings?.autoAdvance && settings?.autoPublish,
        ),
      },
    })
  }
  const extensionHide = url.pathname.match(/^\/api\/extension\/jobs\/(\d+)\/hide$/)
  if (req.method === 'POST' && extensionHide) {
    const body = (await jsonBody(req, 2048)) as { accountId?: unknown } | null
    const accountId = body?.accountId
    if (typeof accountId !== 'number' || !Number.isSafeInteger(accountId) || accountId <= 0)
      return send(res, 400, { error: 'Selecione um perfil válido.' })
    if (!allowedExtensionAccount(accountId, auth))
      return send(res, 403, { error: 'Perfil do Brave não autorizado.' })
    const jobId = Number(extensionHide[1])
    db.exec('BEGIN IMMEDIATE')
    try {
      const job = db
        .prepare(
          `SELECT id,status,extension_visible visible,fill_report fillReport,
        publish_attempt_at publishAttemptAt,
        CASE WHEN datetime(lease_expires_at)>CURRENT_TIMESTAMP THEN 1 ELSE 0 END locked
        FROM publication_jobs WHERE id=? AND organization_id=? AND social_account_id=?`,
        )
        .get(jobId, auth.organizationId, accountId) as
        | {
            id: number
            status: string
            visible: number
            locked: number
            fillReport: string
            publishAttemptAt: string | null
          }
        | undefined
      if (!job) {
        db.exec('COMMIT')
        return send(res, 404, { error: 'Trabalho não encontrado para este perfil.' })
      }
      if (job.locked || publicationMayExist(job)) {
        db.exec('COMMIT')
        return send(res, 409, {
          error: 'Conclua ou revise esta execução no painel antes de retirá-la da extensão.',
        })
      }
      if (job.visible) {
        db.prepare(
          'UPDATE publication_jobs SET extension_visible=0 WHERE id=? AND organization_id=? AND social_account_id=?',
        ).run(jobId, auth.organizationId, accountId)
        recordJobEvent(auth.organizationId, jobId, 'hidden_from_extension', auth.userId, {
          source: 'extension_popup',
          accountId,
        })
      }
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    return send(res, 200, { ok: true, visible: false })
  }
  const extensionPrepare = url.pathname.match(/^\/api\/extension\/jobs\/(\d+)\/prepare$/)
  if (req.method === 'POST' && extensionPrepare) {
    const b = (await jsonBody(req)) as {
      accountId?: number
      instanceId?: string
      tabId?: number
      document?: string
      centralAuthorization?: unknown
    }
    const accountId = Number(b.accountId)
    const instanceId = String(b.instanceId || '')
      .trim()
      .slice(0, 100)
    const tabId = Number(b.tabId),
      document = String(b.document || '')
        .trim()
        .slice(0, 200)
    if (!/^[a-zA-Z0-9_-]{12,100}$/.test(instanceId))
      return send(res, 400, {
        error: 'A extensão precisa atualizar sua identificação local antes de iniciar.',
      })
    if (
      !Number.isInteger(tabId) ||
      tabId < 1 ||
      !/^\/marketplace\/create\/vehicle\/?$/.test(document)
    )
      return send(res, 400, {
        error: 'A aba de execução precisa estar no formulário de veículo do Marketplace.',
      })
    const extensionAccount = allowedExtensionAccount(accountId, auth) as
      | {
          automationPaused?: number
          automationPauseReason?: string
          automationPausedAt?: string
        }
      | undefined
    if (!extensionAccount)
      return send(res, 403, {
        error: 'Este perfil do Brave não está disponível para o usuário conectado.',
      })
    if (extensionAccount.automationPaused)
      return send(res, 423, {
        error:
          extensionAccount.automationPauseReason ||
          'A automação deste perfil foi pausada após falhas de seletores.',
        accountPaused: true,
        pausedAt: extensionAccount.automationPausedAt || null,
      })
    const job = db
      .prepare(
        `SELECT j.id,j.vehicle_id vehicleId,j.status,j.paused,j.extension_visible extensionVisible,j.scheduled_at scheduledAt,j.lease_expires_at leaseExpiresAt,j.fill_report fillReport,j.publish_attempt_at publishAttemptAt,j.variant_seed variantSeed FROM publication_jobs j
        WHERE j.id=? AND j.organization_id=? AND j.social_account_id=?`,
      )
      .get(Number(extensionPrepare[1]), auth.organizationId, accountId) as
      | {
          id: number
          vehicleId: number
          status: string
          paused: number
          extensionVisible: number
          scheduledAt?: string
          leaseExpiresAt?: string
          fillReport?: string
          publishAttemptAt?: string
          variantSeed?: number | null
        }
      | undefined
    if (!job) return send(res, 404, { error: 'Trabalho não encontrado para este perfil.' })
    const preflight = centralReservationGuard(
      db,
      auth.organizationId,
      accountId,
      job.id,
      b.centralAuthorization,
      { instanceId, sessionId: auth.sessionId },
    )
    if (!preflight.allowed)
      return send(res, 409, {
        error: 'Reserva bloqueada pela política central de autonomia.',
        centralBlock: preflight.reason,
      })
    if (preflight.managed) {
      try {
        const centralAuth = b.centralAuthorization as {
          commandUid: string
          reservationToken: string
          revision: number
        }
        return send(
          res,
          200,
          startExecutionCommand(
            db,
            auth,
            centralAuth.commandUid,
            {
              accountId,
              instanceId,
              tabId,
              document,
              reservationToken: centralAuth.reservationToken,
              policyRevision: centralAuth.revision,
            },
            {
              allowedExtensionAccount,
              jobsIncludeSoldVehicle,
              publicationDuplicateRisk,
              recordJobEvent,
              marketplaceGroups,
              groupTarget,
              imageBaseUrl,
              imageVariantSecret,
            },
          ),
        )
      } catch (error) {
        if (error instanceof CentralCommandError)
          return send(res, error.status, {
            error: error.message,
            code: error.code,
            ...(error.extra || {}),
          })
        throw error
      }
    }
    if (jobsIncludeSoldVehicle([job.id], auth.organizationId))
      return send(res, 409, { error: 'Veículos vendidos não podem ser publicados.' })
    if (openResultConflict(db, auth.organizationId, job.id))
      return send(res, 409, {
        error: 'Resultado em conflito. Resolva a ocorrência antes de nova execução.',
      })
    if (job.paused) return send(res, 409, { error: 'Este trabalho está pausado no painel.' })
    if (!job.extensionVisible)
      return send(res, 409, { error: 'Este trabalho foi retirado da fila da extensão.' })
    if (job.scheduledAt && Date.parse(job.scheduledAt) > Date.now())
      return send(res, 409, { error: 'Este trabalho ainda não chegou ao horário agendado.' })
    if (!['pending', 'filling', 'error', 'awaiting_confirmation'].includes(job.status))
      return send(res, 409, { error: 'Este trabalho não está disponível para preenchimento.' })
    if (job.leaseExpiresAt && Date.parse(job.leaseExpiresAt.replace(' ', 'T') + 'Z') > Date.now())
      return send(res, 409, {
        error: 'Este trabalho já está aberto em outra aba ou instância da extensão.',
      })
    if (publicationMayExist(job))
      return send(res, 409, {
        error:
          'Esta execução pode já ter publicado o anúncio. Reconcilie o resultado antes de iniciar outra tentativa.',
      })
    if (job.status === 'awaiting_confirmation')
      return send(res, 409, {
        error: 'Revise o resultado em Publicações antes de preencher novamente.',
      })
    const capacity = profileCapacity(db, auth.organizationId, accountId)
    if (capacity.blockedByDailyLimit)
      return send(res, 409, {
        error: 'O perfil atingiu o limite diário de execuções.',
        capacity,
      })
    if (capacity.retryAfterSeconds > 0)
      return send(res, 409, {
        error: 'Aguarde o intervalo operacional deste perfil antes de outra execução.',
        capacity,
      })
    let previousReport: Record<string, unknown> = {}
    try {
      previousReport = job.fillReport ? JSON.parse(job.fillReport) : {}
    } catch {
      /* relatório antigo inválido */
    }
    if (
      previousReport.publishAttempted &&
      !previousReport.published &&
      previousReport.publishNotClicked !== true
    )
      return send(res, 409, {
        error:
          'O Facebook recebeu um clique em Publicar, mas não confirmou o resultado. Verifique Seus classificados e confirme no painel antes de tentar novamente.',
      })
    const duplicateRisk = publicationDuplicateRisk(auth.organizationId, job.vehicleId, job.id)
    if (duplicateRisk) {
      recordJobEvent(auth.organizationId, job.id, 'duplicate_blocked', null, duplicateRisk)
      return send(res, 409, { error: duplicateRisk.message, duplicate: duplicateRisk })
    }
    const vehicle = db
      .prepare(
        `SELECT v.id,v.year,v.make,v.model,v.trim,v.price,v.km,v.status,
        v.vehicle_type vehicleType,v.location,v.transmission,v.fuel_type fuelType,v.body_type bodyType,v.exterior_color exteriorColor,v.interior_color interiorColor,v.vehicle_condition condition,
        printf('%d %s %s %s',v.year,v.make,v.model,v.trim) title,
        CASE WHEN length(v.description)>0 THEN v.description ELSE printf('%d %s %s %s com %d km. Entre em contato para consultar disponibilidade e condições.',v.year,v.make,v.model,v.trim,v.km) END description
        FROM vehicles v WHERE v.id=? AND v.organization_id=?`,
      )
      .get(job.vehicleId, auth.organizationId) as Record<string, unknown> | undefined
    if (!vehicle) return send(res, 404, { error: 'Veículo não encontrado.' })
    let images: ReturnType<typeof publicationPhotoPayload>
    let preparedListingHash: string
    let preparedTitle: string
    let preparedDescription: string
    try {
      images = publicationPhotoPayload(db, auth.organizationId, job.vehicleId, imageBaseUrl)
      const prepared = prepareListingForPublication(
        db,
        auth.organizationId,
        job.id,
        job.vehicleId,
        imageBaseUrl,
        images,
        imageVariantSecret,
      )
      preparedListingHash = prepared.listingHash
      preparedTitle = prepared.content.title
      preparedDescription = prepared.content.description
      images = prepared.images
    } catch (error) {
      if (error instanceof PhotoCurationConflict)
        return send(res, 409, { error: error.message, photoCurationNeedsReview: true })
      if (error instanceof DuplicateListingHashError)
        return send(res, 409, { error: error.message, duplicate: { type: 'listing_hash' } })
      if (error instanceof Error && /dados do anúncio foram alterados/.test(error.message))
        return send(res, 409, { error: error.message })
      throw error
    }
    const settings = db
      .prepare(
        `SELECT auto_advance autoAdvance,fill_groups fillGroups,target_groups targetGroups,auto_publish autoPublish
        FROM organization_settings WHERE organization_id=?`,
      )
      .get(auth.organizationId) as Record<string, unknown> | undefined
    let targetGroups: string[] = []
    try {
      const parsed = JSON.parse(String(settings?.targetGroups || '[]'))
      if (Array.isArray(parsed)) targetGroups = parsed.map(String)
    } catch {
      /* lista antiga inválida */
    }
    const configuredGroups = marketplaceGroups(auth.organizationId, true)
    if (configuredGroups.length) targetGroups = configuredGroups.map(groupTarget)
    const leaseToken = randomBytes(24).toString('hex'),
      leaseSeconds = 120
    let effectiveFillGroups = Boolean(settings?.fillGroups)
    // Checking and reserving capacity must be atomic across API processes.
    db.exec('BEGIN IMMEDIATE')
    let acquired: boolean
    let managedReservationRevision: number | null
    try {
      const guard = centralReservationGuard(
        db,
        auth.organizationId,
        accountId,
        job.id,
        b.centralAuthorization,
        { instanceId, sessionId: auth.sessionId },
      )
      if (!guard.allowed) {
        db.exec('ROLLBACK')
        return send(res, 409, {
          error: 'Reserva bloqueada pela política central de autonomia.',
          centralBlock: guard.reason,
        })
      }
      managedReservationRevision = guard.managed ? guard.revision : null
      if (managedReservationRevision !== null && !allowedExtensionAccount(accountId, auth)) {
        db.exec('ROLLBACK')
        return send(res, 403, { error: 'Perfil não autorizado.' })
      }
      // Enforce capacity after BEGIN IMMEDIATE as well: two API processes cannot
      // claim two jobs between the preflight capacity check and the lease update.
      if (openResultConflict(db, auth.organizationId, job.id)) {
        db.exec('COMMIT')
        return send(res, 409, {
          error: 'Resultado em conflito. Resolva a ocorrência antes de nova execução.',
        })
      }
      const currentCapacity = profileCapacity(db, auth.organizationId, accountId)
      if (currentCapacity.blockedByDailyLimit || currentCapacity.retryAfterSeconds > 0) {
        db.exec('COMMIT')
        return send(res, 409, {
          error: currentCapacity.blockedByDailyLimit
            ? 'O perfil atingiu o limite diário de execuções.'
            : 'O intervalo operacional deste perfil ainda não terminou.',
          capacity: currentCapacity,
        })
      }
      const latestListing = listingSnapshotForVehicle(
        db,
        auth.organizationId,
        job.vehicleId,
        job.variantSeed ?? undefined,
      )
      if (!latestListing || calculateListingHash(latestListing) !== preparedListingHash)
        throw new Error('Os dados do anúncio mudaram enquanto a fila era preparada.')
      reserveListingHash(db, auth.organizationId, job.vehicleId, job.id, preparedListingHash)
      const result = db
        .prepare(
          `UPDATE publication_jobs SET status='filling',attempt_count=attempt_count+1,error_code=NULL,started_at=CURRENT_TIMESTAMP,
          lease_token=?,lease_owner=?,execution_tab_id=?,execution_document=?,execution_document_id=NULL,lease_expires_at=datetime('now',?),updated_at=CURRENT_TIMESTAMP WHERE id=? AND organization_id=?
          AND social_account_id=? AND paused=0 AND extension_visible=1 AND publish_attempt_at IS NULL AND status IN ('pending','filling','error')
          AND (scheduled_at IS NULL OR datetime(scheduled_at)<=CURRENT_TIMESTAMP)
          AND (lease_expires_at IS NULL OR datetime(lease_expires_at)<=CURRENT_TIMESTAMP)
          AND NOT EXISTS (SELECT 1 FROM publication_jobs active WHERE active.organization_id=? AND active.id<>? AND active.status='filling'
            AND datetime(active.lease_expires_at)>CURRENT_TIMESTAMP AND (active.social_account_id=? OR active.lease_owner=?))`,
        )
        .run(
          leaseToken,
          instanceId,
          tabId,
          document,
          `+${leaseSeconds} seconds`,
          job.id,
          auth.organizationId,
          accountId,
          auth.organizationId,
          job.id,
          accountId,
          instanceId,
        )
      acquired = result.changes === 1
      if (acquired) {
        const campaignGroups = reserveCampaignGroupsForJobInTx(
          db,
          auth.organizationId,
          job.id,
          accountId,
          leaseToken,
          new Date(Date.now() + leaseSeconds * 1000).toISOString(),
          { groupTarget },
        )
        if (campaignGroups.hasCampaignAssignments) {
          targetGroups = campaignGroups.targetGroups
          effectiveFillGroups = Boolean(settings?.fillGroups) && targetGroups.length > 0
        }
        recordJobEvent(auth.organizationId, job.id, 'filling_started', null, {
          accountId,
          instanceId,
          ...(guard.managed ? { centralRevision: guard.revision, centralMode: 'supervised' } : {}),
          ...(campaignGroups.campaignId ? { campaignId: campaignGroups.campaignId } : {}),
          automation: {
            autoAdvance: Boolean(settings?.autoAdvance),
            fillGroups: effectiveFillGroups,
            autoPublish: managedReservationRevision === null && Boolean(settings?.autoPublish),
            configuredGroupCount: Math.min(targetGroups.length, 20),
          },
        })
      }
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      if (error instanceof DuplicateListingHashError)
        return send(res, 409, { error: error.message, duplicate: { type: 'listing_hash' } })
      if (error instanceof Error && /anúncio mudaram/.test(error.message))
        return send(res, 409, { error: error.message })
      throw error
    }
    if (!acquired)
      return send(res, 409, {
        error: 'Este trabalho acabou de ser aberto por outra aba ou instância.',
      })
    return send(res, 200, {
      jobId: job.id,
      accountId,
      leaseToken,
      leaseSeconds,
      tabId,
      document,
      ...(managedReservationRevision !== null
        ? {
            centralReservation: {
              protocol: 2,
              revision: managedReservationRevision,
              mode: 'supervised',
            },
          }
        : {}),
      vehicle: { ...vehicle, title: preparedTitle, description: preparedDescription, images },
      automation: {
        autoAdvance: Boolean(settings?.autoAdvance),
        fillGroups: effectiveFillGroups,
        targetGroups,
        autoPublish: managedReservationRevision === null && Boolean(settings?.autoPublish),
      },
    })
  }
  const bindExecutionDocument = url.pathname.match(/^\/api\/extension\/jobs\/(\d+)\/bind-document$/)
  if (req.method === 'POST' && bindExecutionDocument) {
    const b = (await jsonBody(req)) as Record<string, unknown>
    const documentId = String(b.documentId || '')
      .trim()
      .slice(0, 200)
    if (!/^[a-zA-Z0-9_-]{8,200}$/.test(documentId))
      return send(res, 400, { error: 'O documento do Marketplace não foi identificado.' })
    const jobId = Number(bindExecutionDocument[1])
    const leaseToken = String(b.leaseToken || '')
    const tabId = Number(b.tabId)
    const document = String(b.document || '')
    const job = db
      .prepare(
        `SELECT social_account_id accountId,lease_token leaseToken,lease_expires_at leaseExpiresAt,
        execution_tab_id executionTabId,execution_document executionDocument,execution_document_id executionDocumentId
        FROM publication_jobs WHERE id=? AND organization_id=? AND status='filling' AND paused=0`,
      )
      .get(jobId, auth.organizationId) as
      | {
          accountId: number
          leaseToken?: string
          leaseExpiresAt?: string
          executionTabId?: number
          executionDocument?: string
          executionDocumentId?: string
        }
      | undefined
    if (
      !job ||
      !allowedExtensionAccount(job.accountId, auth) ||
      job.leaseToken !== leaseToken ||
      Number(job.executionTabId) !== tabId ||
      String(job.executionDocument) !== document ||
      !job.leaseExpiresAt ||
      Date.parse(job.leaseExpiresAt.replace(' ', 'T') + 'Z') <= Date.now()
    )
      return send(res, 409, { error: 'A execução perdeu o bloqueio exclusivo.' })

    db.exec('BEGIN IMMEDIATE')
    let inTx = true
    try {
      const stepGuard = centralExecutionStepGuard(
        db,
        auth.organizationId,
        job.accountId,
        jobId,
        'bind_document',
        {
          leaseToken,
          tabId,
          document,
          documentId,
          ...(typeof b.commandUid === 'string' ? { commandUid: b.commandUid } : {}),
          ...(typeof b.instanceId === 'string' ? { instanceId: b.instanceId } : {}),
          ...(typeof b.policyRevision === 'number' ? { policyRevision: b.policyRevision } : {}),
          sessionId: auth.sessionId,
        },
      )
      if (!stepGuard.allowed) {
        db.exec('ROLLBACK')
        inTx = false
        return send(res, 409, {
          error: 'Vínculo de documento bloqueado pela política central de autonomia.',
          centralBlock: stepGuard.reason,
        })
      }
      const updated = db
        .prepare(
          `UPDATE publication_jobs SET execution_document_id=?,updated_at=CURRENT_TIMESTAMP
            WHERE id=? AND organization_id=? AND status='filling' AND paused=0
              AND lease_token=? AND execution_tab_id=? AND execution_document=?
              AND datetime(lease_expires_at)>CURRENT_TIMESTAMP`,
        )
        .run(documentId, jobId, auth.organizationId, leaseToken, tabId, document)
      if (updated.changes !== 1) {
        db.exec('ROLLBACK')
        inTx = false
        return send(res, 409, { error: 'A execução perdeu o bloqueio exclusivo.' })
      }
      if (job.executionDocumentId && job.executionDocumentId !== documentId)
        recordJobEvent(auth.organizationId, jobId, 'execution_document_rebound', null, {
          tabId: job.executionTabId,
        })
      bindCommandDocument(db, auth.organizationId, jobId, leaseToken, tabId, document, documentId, {
        requireMatch: stepGuard.managed,
      })
      db.exec('COMMIT')
      inTx = false
    } catch (error) {
      if (inTx) {
        try {
          db.exec('ROLLBACK')
        } catch {
          /* ignore rollback failure */
        }
      }
      if (error instanceof CentralCommandError)
        return send(res, error.status, {
          error: error.message,
          code: error.code,
          centralBlock: error.code,
        })
      throw error
    }
    return send(res, 200, { ok: true, documentId })
  }
  const publishCheck = url.pathname.match(/^\/api\/extension\/jobs\/(\d+)\/publish-check$/)
  if (req.method === 'POST' && publishCheck) {
    const b = (await jsonBody(req)) as Record<string, unknown>
    const checkJobId = Number(publishCheck[1])
    setRequestCorrelation({
      jobId: checkJobId,
      ...(typeof b.commandUid === 'string' && b.commandUid ? { commandUid: b.commandUid } : {}),
    })
    const job = db
      .prepare(
        `SELECT id,social_account_id accountId,execution_tab_id executionTabId,execution_document executionDocument,execution_document_id executionDocumentId,publish_attempt_at publishAttemptAt FROM publication_jobs
        WHERE id=? AND organization_id=? AND status='filling' AND paused=0 AND extension_visible=1
        AND lease_token=? AND execution_tab_id=? AND execution_document=? AND execution_document_id=? AND datetime(lease_expires_at)>CURRENT_TIMESTAMP`,
      )
      .get(
        checkJobId,
        auth.organizationId,
        String(b.leaseToken || ''),
        Number(b.tabId),
        String(b.document || ''),
        String(b.documentId || ''),
      ) as
      | {
          id: number
          accountId: number
          executionTabId: number
          executionDocument: string
          executionDocumentId: string
          publishAttemptAt?: string | null
        }
      | undefined
    if (!job || !allowedExtensionAccount(job.accountId, auth)) {
      return send(res, 409, {
        error: 'Esta execução não está mais autorizada a publicar nesta aba.',
        reason: 'lease_or_identity_mismatch',
      })
    }
    setRequestCorrelation({ accountId: job.accountId })
    const publishGuard = centralPublishGuard(db, auth.organizationId, job.id, {
      leaseToken: String(b.leaseToken || ''),
      tabId: Number(b.tabId),
      document: String(b.document || ''),
      documentId: String(b.documentId || ''),
      ...(typeof b.commandUid === 'string' ? { commandUid: b.commandUid } : {}),
      ...(typeof b.instanceId === 'string' ? { instanceId: b.instanceId } : {}),
      ...(typeof b.policyRevision === 'number' ? { policyRevision: b.policyRevision } : {}),
      sessionId: auth.sessionId,
    })
    if (!publishGuard.allowed) {
      recordJobEvent(auth.organizationId, job.id, 'publish_authorization_rejected', null, {
        accountId: job.accountId,
        reason: publishGuard.reason || 'central_policy_blocked',
        ...(typeof b.commandUid === 'string' && b.commandUid ? { commandUid: b.commandUid } : {}),
        documentId: String(b.documentId || ''),
      })
      return send(res, 409, {
        error: 'Publicação automática bloqueada pela política central de autonomia.',
        centralBlock: publishGuard.reason,
      })
    }
    if (openResultConflict(db, auth.organizationId, job.id)) {
      recordJobEvent(auth.organizationId, job.id, 'publish_authorization_rejected', null, {
        accountId: job.accountId,
        reason: 'open_result_conflict',
        ...(typeof b.commandUid === 'string' && b.commandUid ? { commandUid: b.commandUid } : {}),
        documentId: String(b.documentId || ''),
      })
      return send(res, 409, { error: 'Resultado em conflito; revisão obrigatória.' })
    }
    if (jobsIncludeSoldVehicle([job.id], auth.organizationId)) {
      recordJobEvent(auth.organizationId, job.id, 'publish_authorization_rejected', null, {
        accountId: job.accountId,
        reason: 'vehicle_sold',
        ...(typeof b.commandUid === 'string' && b.commandUid ? { commandUid: b.commandUid } : {}),
        documentId: String(b.documentId || ''),
      })
      return send(res, 409, { error: 'O veículo foi vendido. A publicação foi interrompida.' })
    }
    const snapshot =
      typeof b.commandUid === 'string'
        ? readCommandAudienceSnapshot(db, auth.organizationId, job.id, b.commandUid)
        : {}
    if (publishGuard.managed && typeof snapshot.audienceTargetKey !== 'string')
      return send(res, 409, {
        error: 'Plano de audiência ausente para o comando.',
        reason: 'audience_snapshot_missing',
      })
    if (typeof snapshot.audienceTargetKey === 'string') {
      const liveAudience = readJobAudiencePlan(db, auth.organizationId, job.accountId, job.id)
      if (liveAudience.restriction || liveAudience.targetKey !== snapshot.audienceTargetKey)
        return send(res, 409, {
          error: 'O plano de audiência autorizado mudou.',
          reason: 'audience_plan_changed',
        })
      if (liveAudience.campaignId !== null) {
        const targets = readCampaignReservationTargets(
          db,
          auth.organizationId,
          job.accountId,
          job.id,
          String(b.leaseToken || ''),
          liveAudience.campaignId,
        )
        if (
          targets.length !== liveAudience.requiredTargets.length ||
          audienceTargetKey(targets) !== liveAudience.targetKey
        )
          return send(res, 409, {
            error: 'A reserva da audiência expirou.',
            reason: 'audience_reservation_conflict',
          })
      }
    }
    recordJobEvent(auth.organizationId, job.id, 'publish_authorization_granted', null, {
      accountId: job.accountId,
      ...(typeof b.commandUid === 'string' && b.commandUid ? { commandUid: b.commandUid } : {}),
      documentId: String(b.documentId || ''),
      reservationState: 'valid',
    })
    return send(res, 200, { ok: true })
  }
  const publishStarted = url.pathname.match(/^\/api\/extension\/jobs\/(\d+)\/publish-started$/)
  if (req.method === 'POST' && publishStarted) {
    const b = (await jsonBody(req)) as Record<string, unknown>
    const startedJobId = Number(publishStarted[1])
    setRequestCorrelation({
      jobId: startedJobId,
      ...(typeof b.commandUid === 'string' && b.commandUid ? { commandUid: b.commandUid } : {}),
    })
    const job = db
      .prepare(
        `SELECT j.id,j.social_account_id accountId,j.lease_token leaseToken,j.lease_expires_at leaseExpiresAt,j.execution_tab_id executionTabId,j.execution_document executionDocument,j.execution_document_id executionDocumentId,j.fill_report fillReport,j.publish_attempt_at publishAttemptAt
        FROM publication_jobs j WHERE j.id=? AND j.organization_id=? AND j.status='filling'`,
      )
      .get(startedJobId, auth.organizationId) as
      | {
          id: number
          accountId: number
          leaseToken?: string
          leaseExpiresAt?: string
          executionTabId?: number
          executionDocument?: string
          executionDocumentId?: string
          fillReport?: string
          publishAttemptAt?: string | null
        }
      | undefined
    if (
      !job ||
      !allowedExtensionAccount(job.accountId, auth) ||
      job.leaseToken !== String(b.leaseToken || '') ||
      Number(job.executionTabId) !== Number(b.tabId) ||
      String(job.executionDocument) !== String(b.document || '') ||
      String(job.executionDocumentId) !== String(b.documentId || '') ||
      !job.leaseExpiresAt ||
      Date.parse(job.leaseExpiresAt.replace(' ', 'T') + 'Z') <= Date.now()
    )
      return send(res, 409, { error: 'A execução perdeu o bloqueio exclusivo.' })
    setRequestCorrelation({ accountId: job.accountId })
    if (job.publishAttemptAt) {
      recordJobEvent(auth.organizationId, job.id, 'publish_authorization_rejected', null, {
        accountId: job.accountId,
        reason: 'duplicate_publish_attempt',
        ...(typeof b.commandUid === 'string' && b.commandUid ? { commandUid: b.commandUid } : {}),
        documentId: String(b.documentId || ''),
      })
      return send(res, 409, {
        error: 'Uma tentativa de publicação já foi registrada para esta execução.',
        reason: 'duplicate_publish_attempt',
      })
    }
    if (openResultConflict(db, auth.organizationId, job.id))
      return send(res, 409, { error: 'Resultado em conflito; revisão obrigatória.' })
    if (jobsIncludeSoldVehicle([job.id], auth.organizationId))
      return send(res, 409, { error: 'O veículo foi vendido. A publicação foi interrompida.' })
    let report: Record<string, unknown> = {}
    try {
      report = job.fillReport ? JSON.parse(job.fillReport) : {}
    } catch {
      /* relatório legado inválido */
    }
    const incoming = (b.report && typeof b.report === 'object' ? b.report : {}) as Record<
      string,
      unknown
    >
    const nextReport = {
      ...report,
      ...incoming,
      publishAttempted: true,
      publishNotClicked: false,
      publishPhase: 'click_pending',
      published: false,
    }
    db.exec('BEGIN IMMEDIATE')
    try {
      const publishGuard = centralPublishGuard(db, auth.organizationId, job.id, {
        leaseToken: String(b.leaseToken || ''),
        tabId: Number(b.tabId),
        document: String(b.document || ''),
        documentId: String(b.documentId || ''),
        ...(typeof b.commandUid === 'string' ? { commandUid: b.commandUid } : {}),
        ...(typeof b.instanceId === 'string' ? { instanceId: b.instanceId } : {}),
        ...(typeof b.policyRevision === 'number' ? { policyRevision: b.policyRevision } : {}),
        sessionId: auth.sessionId,
      })
      if (!publishGuard.allowed) {
        db.exec('ROLLBACK')
        recordJobEvent(auth.organizationId, job.id, 'publish_authorization_rejected', null, {
          accountId: job.accountId,
          reason: publishGuard.reason || 'central_policy_blocked',
          ...(typeof b.commandUid === 'string' && b.commandUid ? { commandUid: b.commandUid } : {}),
          documentId: String(b.documentId || ''),
        })
        return send(res, 409, {
          error: 'Publicação automática bloqueada pela política central de autonomia.',
          centralBlock: publishGuard.reason,
        })
      }
      if (openResultConflict(db, auth.organizationId, job.id)) {
        db.exec('ROLLBACK')
        return send(res, 409, { error: 'Resultado em conflito; revisão obrigatória.' })
      }
      const snapshot =
        typeof b.commandUid === 'string'
          ? readCommandAudienceSnapshot(db, auth.organizationId, job.id, b.commandUid)
          : {}
      if (publishGuard.managed && typeof snapshot.audienceTargetKey !== 'string') {
        db.exec('ROLLBACK')
        return send(res, 409, {
          error: 'Plano de audiência ausente para o comando.',
          reason: 'audience_snapshot_missing',
        })
      }
      if (typeof snapshot.audienceTargetKey === 'string') {
        const liveAudience = readJobAudiencePlan(db, auth.organizationId, job.accountId, job.id)
        const reserved =
          liveAudience.campaignId === null
            ? null
            : readCampaignReservationTargets(
                db,
                auth.organizationId,
                job.accountId,
                job.id,
                String(b.leaseToken || ''),
                liveAudience.campaignId,
              )
        const reason =
          liveAudience.restriction || liveAudience.targetKey !== snapshot.audienceTargetKey
            ? 'audience_plan_changed'
            : reserved &&
                (reserved.length !== liveAudience.requiredTargets.length ||
                  audienceTargetKey(reserved) !== liveAudience.targetKey)
              ? 'audience_reservation_conflict'
              : !matchesAuthorizedAudience(liveAudience.requiredTargets, incoming)
                ? 'authorized_groups_not_confirmed'
                : ''
        if (reason) {
          db.exec('ROLLBACK')
          recordJobEvent(auth.organizationId, job.id, 'publish_authorization_rejected', null, {
            accountId: job.accountId,
            commandUid: b.commandUid,
            documentId: String(b.documentId || ''),
            reason,
          })
          return send(res, 409, {
            error: 'A audiência autorizada precisa estar confirmada.',
            reason,
          })
        }
      }
      const updated = db
        .prepare(
          "UPDATE publication_jobs SET fill_report=?,publish_attempt_at=CURRENT_TIMESTAMP,execution_stage='publishing',execution_stage_updated_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP WHERE id=? AND organization_id=? AND status='filling' AND publish_attempt_at IS NULL AND lease_token=? AND execution_tab_id=? AND execution_document=? AND execution_document_id=? AND paused=0 AND extension_visible=1 AND datetime(lease_expires_at)>CURRENT_TIMESTAMP",
        )
        .run(
          JSON.stringify(nextReport),
          job.id,
          auth.organizationId,
          String(b.leaseToken || ''),
          Number(b.tabId),
          String(b.document || ''),
          String(b.documentId || ''),
        )
      if (updated.changes !== 1) {
        db.exec('ROLLBACK')
        return send(res, 409, {
          error: 'A execução perdeu o bloqueio exclusivo ou já registrou tentativa de publicação.',
          reason: 'duplicate_or_lost_lease',
        })
      }
      try {
        db.prepare(
          `UPDATE central_execution_commands
           SET stage='publishing',stage_updated_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP
           WHERE organization_id=? AND publication_job_id=? AND reservation_token=?
             AND delivery_state='started'`,
        ).run(auth.organizationId, job.id, String(b.leaseToken || ''))
      } catch {
        /* central_execution_commands may not exist in legacy fixtures */
      }
      recordJobEvent(auth.organizationId, job.id, 'publish_attempted', null, {
        publishAttempted: true,
        accountId: job.accountId,
        stage: 'publishing',
        leaseToken: String(b.leaseToken || ''),
        ...(typeof b.commandUid === 'string' && b.commandUid ? { commandUid: b.commandUid } : {}),
        documentId: String(b.documentId || ''),
      })
      recordJobEvent(auth.organizationId, job.id, 'publish_intent_persisted', null, {
        accountId: job.accountId,
        stage: 'publishing',
        reservationState: 'valid',
        ...(typeof b.commandUid === 'string' && b.commandUid ? { commandUid: b.commandUid } : {}),
        documentId: String(b.documentId || ''),
      })
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    return send(res, 200, { ok: true })
  }
  const extensionHeartbeat = url.pathname.match(/^\/api\/extension\/jobs\/(\d+)\/heartbeat$/)
  if (req.method === 'POST' && extensionHeartbeat) {
    const b = (await jsonBody(req)) as Record<string, unknown>,
      jobId = Number(extensionHeartbeat[1]),
      leaseToken = String(b.leaseToken || ''),
      tabId = Number(b.tabId),
      document = String(b.document || ''),
      documentId = String(b.documentId || ''),
      rawStage = typeof b.stage === 'string' ? b.stage.trim().slice(0, 40) : '',
      stage = /^[a-z0-9_-]{1,40}$/.test(rawStage) ? rawStage : ''
    const job = db
      .prepare(
        `SELECT j.id,j.social_account_id accountId,j.started_at startedAt,
          j.execution_stage executionStage,j.execution_stage_updated_at executionStageUpdatedAt,
          j.lease_expires_at leaseExpiresAt,j.last_heartbeat_at lastHeartbeatAt,
          COALESCE(s.stuck_timeout_minutes, 15) timeoutMinutes
         FROM publication_jobs j
         LEFT JOIN organization_settings s ON s.organization_id=j.organization_id
         WHERE j.id=? AND j.organization_id=? AND j.status='filling' AND j.lease_token=?
           AND j.execution_tab_id=? AND j.execution_document=? AND j.execution_document_id=?`,
      )
      .get(jobId, auth.organizationId, leaseToken, tabId, document, documentId) as
      | {
          id: number
          accountId: number
          startedAt: string | null
          executionStage: string | null
          executionStageUpdatedAt: string | null
          leaseExpiresAt: string | null
          lastHeartbeatAt: string | null
          timeoutMinutes: number
        }
      | undefined
    if (!job || !allowedExtensionAccount(job.accountId, auth))
      return send(res, 409, {
        error: 'O bloqueio desta execução expirou ou pertence a outra instância.',
        code: 'command_not_active',
      })
    const nowMs = Date.now()
    const leaseExpiresMs = parseSqliteTimestamp(job.leaseExpiresAt)
    if (leaseExpiresMs === null || leaseExpiresMs <= nowMs)
      return send(res, 409, {
        error: 'O bloqueio desta execução expirou antes do heartbeat.',
        code: leaseExpiresMs === null ? 'lease_state_unknown' : 'lease_expired',
        commandUid: typeof b.commandUid === 'string' ? b.commandUid.slice(0, 120) : '',
        jobId,
        executionStage: job.executionStage || '',
        lastHeartbeatAt: job.lastHeartbeatAt || null,
        leaseExpiresAt: job.leaseExpiresAt || null,
      })
    const stepGuard = centralExecutionStepGuard(
      db,
      auth.organizationId,
      job.accountId,
      jobId,
      'heartbeat',
      {
        leaseToken,
        tabId,
        document,
        documentId,
        ...(typeof b.commandUid === 'string' ? { commandUid: b.commandUid } : {}),
        ...(typeof b.instanceId === 'string' ? { instanceId: b.instanceId } : {}),
        ...(typeof b.policyRevision === 'number' ? { policyRevision: b.policyRevision } : {}),
        sessionId: auth.sessionId,
      },
    )
    if (!stepGuard.allowed)
      return send(res, 409, {
        error: 'Renovação de reserva bloqueada pela política central de autonomia.',
        centralBlock: stepGuard.reason,
      })

    const timeoutMinutes = Math.max(1, Number(job.timeoutMinutes) || 15)
    const startedMs = parseSqliteTimestamp(job.startedAt)
    if (startedMs !== null && nowMs - startedMs >= timeoutMinutes * 60 * 1000) {
      return send(res, 409, {
        error: 'Prazo máximo de execução atingido; renovação bloqueada para evitar travamento.',
        code: 'execution_deadline_exceeded',
        jobId,
        executionStage: job.executionStage || '',
        startedAt: job.startedAt || null,
        lastHeartbeatAt: job.lastHeartbeatAt || null,
        timeoutMinutes,
      })
    }
    setRequestCorrelation({
      jobId,
      commandUid: stepGuard.managed ? stepGuard.commandUid : undefined,
      stage: stage || job.executionStage || undefined,
    })
    const workflowVersion = stepGuard.managed
      ? executionVersion(db, auth.organizationId, jobId, stepGuard.commandUid)
      : 0
    if (workflowVersion !== 0 && workflowVersion !== WORKFLOW_VERSION)
      return send(res, 409, {
        code: 'unsupported_workflow_version',
        error: 'Versão de execução incompatível.',
      })
    const effectiveStage = stage || job.executionStage || ''
    const stageChanged = Boolean(stage && stage !== (job.executionStage || ''))
    if (
      !stageChanged &&
      effectiveStage &&
      effectiveStage !== 'publishing' &&
      job.executionStageUpdatedAt
    ) {
      const stageUpdatedMs = parseSqliteTimestamp(job.executionStageUpdatedAt)
      const stageTimeoutSeconds = stageLimitSeconds(
        effectiveStage,
        workflowVersion,
        Math.min(STAGE_TIMEOUT_MAX_SECONDS, Math.max(60, timeoutMinutes * 60)),
      )
      if (stageUpdatedMs !== null && nowMs - stageUpdatedMs >= stageTimeoutSeconds * 1000) {
        // Expire the active lease immediately upon rejecting a stage-timed-out heartbeat so the
        // reconciler does not sit idle waiting another +120s for a dead lease to expire.
        try {
          db.prepare(
            `UPDATE publication_jobs
             SET lease_expires_at=CURRENT_TIMESTAMP, updated_at=CURRENT_TIMESTAMP
             WHERE id=? AND organization_id=? AND status='filling' AND lease_token=?`,
          ).run(jobId, auth.organizationId, leaseToken)
        } catch {
          /* Best-effort lease expiry acceleration on stage timeout. */
        }
        setRequestCorrelation({ rejectionCode: 'stage_timeout_exceeded' })
        return send(res, 409, {
          error: `A etapa "${effectiveStage}" excedeu o tempo máximo sem progresso.`,
          code: 'stage_timeout_exceeded',
          jobId,
          executionStage: effectiveStage,
          stageUpdatedAt: job.executionStageUpdatedAt || null,
          lastHeartbeatAt: job.lastHeartbeatAt || null,
          timeoutMinutes,
        })
      }
    }

    const updated = db
      .prepare(
        `UPDATE publication_jobs
         SET lease_expires_at=datetime('now','+120 seconds'),
             last_heartbeat_at=CURRENT_TIMESTAMP,
             execution_stage=CASE WHEN ?!='' THEN ? ELSE execution_stage END,
             execution_stage_updated_at=CASE WHEN ?!=0 THEN CURRENT_TIMESTAMP ELSE COALESCE(execution_stage_updated_at,CURRENT_TIMESTAMP) END,
             updated_at=CURRENT_TIMESTAMP
        WHERE id=? AND organization_id=? AND status='filling' AND lease_token=? AND execution_tab_id=? AND execution_document=? AND execution_document_id=? AND datetime(lease_expires_at)>CURRENT_TIMESTAMP
        AND EXISTS (SELECT 1 FROM vehicles v WHERE v.id=publication_jobs.vehicle_id AND v.status!='Vendido' AND v.sold_at IS NULL)`,
      )
      .run(
        stage,
        stage,
        stageChanged ? 1 : 0,
        jobId,
        auth.organizationId,
        leaseToken,
        tabId,
        document,
        documentId,
      )
    if (!updated.changes)
      return send(res, 409, {
        error: 'O bloqueio desta execução expirou ou pertence a outra instância.',
      })
    if (stepGuard.managed) {
      db.prepare(
        `UPDATE central_execution_commands
         SET last_heartbeat_at=CURRENT_TIMESTAMP,
             stage=CASE WHEN ?!='' THEN ? ELSE stage END,
             stage_updated_at=CASE WHEN ?!=0 THEN CURRENT_TIMESTAMP ELSE COALESCE(stage_updated_at,CURRENT_TIMESTAMP) END,
             updated_at=CURRENT_TIMESTAMP
         WHERE organization_id=? AND command_uid=? AND delivery_state='started'`,
      ).run(stage, stage, stageChanged ? 1 : 0, auth.organizationId, stepGuard.commandUid)
      if (stageChanged && workflowVersion === WORKFLOW_VERSION) {
        recordJobEvent(auth.organizationId, jobId, 'workflow_checkpoint', null, {
          commandUid: stepGuard.commandUid,
          workflowVersion,
          stage,
          previousStage: job.executionStage,
          limitSeconds: stageLimitSeconds(
            stage,
            workflowVersion,
            Math.min(STAGE_TIMEOUT_MAX_SECONDS, Math.max(60, timeoutMinutes * 60)),
          ),
        })
      }
    }
    extendCampaignReservationsInTx(
      db,
      auth.organizationId,
      jobId,
      leaseToken,
      new Date(Date.now() + 120_000).toISOString(),
    )
    return send(res, 200, {
      ok: true,
      leaseSeconds: 120,
      leaseExpiresAt: new Date(Date.now() + 120_000).toISOString(),
      executionStage: effectiveStage,
      commandUid: 'commandUid' in stepGuard ? stepGuard.commandUid : null,
    })
  }
  const publishNotClicked = url.pathname.match(
    /^\/api\/extension\/jobs\/(\d+)\/publish-not-clicked$/,
  )
  if (req.method === 'POST' && publishNotClicked) {
    const b = (await jsonBody(req)) as Record<string, unknown>
    const jobId = Number(publishNotClicked[1])
    const leaseToken = String(b.leaseToken || '')
    const tabId = Number(b.tabId)
    const document = String(b.document || '')
    const documentId = String(b.documentId || '')
    const job = db
      .prepare(
        `SELECT id,social_account_id accountId,lease_token leaseToken,lease_expires_at leaseExpiresAt,
        execution_tab_id executionTabId,execution_document executionDocument,execution_document_id executionDocumentId,fill_report fillReport
        FROM publication_jobs WHERE id=? AND organization_id=? AND status='filling'`,
      )
      .get(jobId, auth.organizationId) as
      | {
          id: number
          accountId: number
          leaseToken?: string
          leaseExpiresAt?: string
          executionTabId?: number
          executionDocument?: string
          executionDocumentId?: string
          fillReport?: string
        }
      | undefined
    if (
      !job ||
      !allowedExtensionAccount(job.accountId, auth) ||
      job.leaseToken !== leaseToken ||
      Number(job.executionTabId) !== tabId ||
      String(job.executionDocument) !== document ||
      String(job.executionDocumentId) !== documentId ||
      !job.leaseExpiresAt ||
      Date.parse(job.leaseExpiresAt.replace(' ', 'T') + 'Z') <= Date.now()
    )
      return send(res, 409, { error: 'A execução perdeu o bloqueio exclusivo.' })
    const stepGuard = centralExecutionStepGuard(
      db,
      auth.organizationId,
      job.accountId,
      job.id,
      'publish_not_clicked',
      {
        leaseToken,
        tabId,
        document,
        documentId,
        ...(typeof b.commandUid === 'string' ? { commandUid: b.commandUid } : {}),
        ...(typeof b.instanceId === 'string' ? { instanceId: b.instanceId } : {}),
        ...(typeof b.policyRevision === 'number' ? { policyRevision: b.policyRevision } : {}),
        sessionId: auth.sessionId,
      },
    )
    if (!stepGuard.allowed)
      return send(res, 409, {
        error: 'Conciliação bloqueada pela política central de autonomia.',
        centralBlock: stepGuard.reason,
      })
    let report: Record<string, unknown> = {}
    try {
      report = job.fillReport ? JSON.parse(job.fillReport) : {}
    } catch {
      /* relatório legado inválido */
    }
    if (report.publishAttempted !== true)
      return send(res, 409, { error: 'Não há tentativa de publicação pendente para reconciliar.' })
    const nextReport = {
      ...report,
      publishAttempted: false,
      publishNotClicked: true,
      publishPhase: 'not_clicked',
    }
    db.exec('BEGIN IMMEDIATE')
    let inTx = true
    try {
      const updated = db
        .prepare(
          `UPDATE publication_jobs SET fill_report=?,publish_attempt_at=NULL,updated_at=CURRENT_TIMESTAMP
           WHERE id=? AND organization_id=? AND status='filling' AND lease_token=?
             AND execution_tab_id=? AND execution_document=? AND execution_document_id=?
             AND datetime(lease_expires_at)>CURRENT_TIMESTAMP`,
        )
        .run(
          JSON.stringify(nextReport),
          job.id,
          auth.organizationId,
          leaseToken,
          tabId,
          document,
          documentId,
        )
      if (updated.changes !== 1) {
        db.exec('ROLLBACK')
        inTx = false
        return send(res, 409, { error: 'A execução perdeu o bloqueio exclusivo.' })
      }
      recordJobEvent(auth.organizationId, job.id, 'publish_not_clicked', null, {
        confirmedNotClicked: true,
        leaseToken,
        ...(typeof b.commandUid === 'string' && b.commandUid ? { commandUid: b.commandUid } : {}),
        documentId,
      })
      db.exec('COMMIT')
      inTx = false
    } catch (error) {
      if (inTx) {
        try {
          db.exec('ROLLBACK')
        } catch {
          /* ignore rollback failure */
        }
      }
      throw error
    }
    return send(res, 200, { ok: true })
  }
  const extensionFillResult = url.pathname.match(/^\/api\/extension\/jobs\/(\d+)\/fill-result$/)
  if (req.method === 'PATCH' && extensionFillResult) {
    const b = (await jsonBody(req)) as Record<string, unknown>
    const job = db
      .prepare(
        `SELECT j.id,j.status,j.vehicle_id vehicleId,j.social_account_id accountId,j.publish_attempt_at publishAttemptAt,j.lease_token leaseToken,j.last_lease_token lastLeaseToken,j.lease_owner leaseOwner,j.lease_expires_at leaseExpiresAt,j.execution_tab_id executionTabId,j.execution_document executionDocument,j.execution_document_id executionDocumentId,j.fill_report fillReport,
        j.attempt_count attemptCount,COALESCE(j.max_retries,3) maxRetries,j.retry_count retryCount,j.paused,j.extension_visible extensionVisible,j.recovery_state recoveryState,a.automation_paused accountPaused,COALESCE(a.label,'Perfil não definido') accountLabel,v.vehicle_type vehicleType
        FROM publication_jobs j
        LEFT JOIN social_accounts a ON a.id=j.social_account_id
        LEFT JOIN vehicles v ON v.id=j.vehicle_id AND v.organization_id=j.organization_id
        WHERE j.id=? AND j.organization_id=?`,
      )
      .get(Number(extensionFillResult[1]), auth.organizationId) as
      | {
          id: number
          status: string
          vehicleId: number
          publishAttemptAt?: string
          accountId: number
          leaseToken?: string
          lastLeaseToken?: string
          leaseOwner?: string
          leaseExpiresAt?: string
          executionTabId?: number
          executionDocument?: string
          executionDocumentId?: string
          fillReport?: string
          attemptCount?: number
          maxRetries?: number
          retryCount?: number
          paused: number
          extensionVisible: number
          recoveryState?: string
          accountPaused: number | null
          accountLabel?: string
          vehicleType?: string | null
        }
      | undefined
    if (!job || !allowedExtensionAccount(job.accountId, auth))
      return send(res, 404, { error: 'Trabalho não encontrado para este perfil.' })
    const previousReport = readPublicationReport(job.fillReport)
    const incomingLeaseToken = String(b.leaseToken || '')
    const incomingResultUrl = String(b.resultUrl || '')
      .trim()
      .slice(0, 500)
    const hasIncomingUnexpectedPublish = Boolean(
      b.published === true ||
      b.publishAttempted === true ||
      b.unexpectedPublishSignal === true ||
      isPublicationResultUrl(incomingResultUrl),
    )
    const findDraftValidationCmd = (leaseToken?: string, commandUid?: string) => {
      try {
        if (leaseToken) {
          return db
            .prepare(
              `SELECT command_uid commandUid,authorized_instance_id instanceId,
                authorized_session_id sessionId,authorized_user_id userId,
                policy_revision policyRevision,
                COALESCE(selector_config_version,'') selectorConfigVersion,
                delivery_state deliveryState,
                max_execution_deadline_at maxExecutionDeadlineAt,
                execution_tab_id tabId,execution_document document,execution_document_id documentId
               FROM central_execution_commands
               WHERE organization_id=? AND publication_job_id=? AND social_account_id=?
                 AND reservation_token=? AND command_purpose='draft_validation'
               ORDER BY id DESC LIMIT 1`,
            )
            .get(auth.organizationId, job.id, job.accountId, leaseToken) as
            | {
                commandUid: string
                instanceId: string
                sessionId: string
                userId: number
                policyRevision: number
                selectorConfigVersion: string
                deliveryState: string
                maxExecutionDeadlineAt: string | null
                tabId: number | null
                document: string
                documentId: string
              }
            | undefined
        }
        if (commandUid) {
          return db
            .prepare(
              `SELECT command_uid commandUid,authorized_instance_id instanceId,
                authorized_session_id sessionId,authorized_user_id userId,
                policy_revision policyRevision,
                COALESCE(selector_config_version,'') selectorConfigVersion,
                delivery_state deliveryState,
                max_execution_deadline_at maxExecutionDeadlineAt,
                execution_tab_id tabId,execution_document document,execution_document_id documentId
               FROM central_execution_commands
               WHERE organization_id=? AND publication_job_id=? AND social_account_id=?
                 AND command_uid=? AND command_purpose='draft_validation'
               ORDER BY id DESC LIMIT 1`,
            )
            .get(auth.organizationId, job.id, job.accountId, commandUid) as
            | {
                commandUid: string
                instanceId: string
                sessionId: string
                userId: number
                policyRevision: number
                selectorConfigVersion: string
                deliveryState: string
                maxExecutionDeadlineAt: string | null
                tabId: number | null
                document: string
                documentId: string
              }
            | undefined
        }
      } catch {
        return undefined
      }
      return undefined
    }
    const fenceUnexpectedValidationPublish = (
      commandUid: string | null,
      preservedPayload: Record<string, unknown>,
      releaseActiveLease: boolean,
    ) => {
      db.exec('BEGIN IMMEDIATE')
      let inTx = true
      try {
        if (commandUid) {
          abortDraftValidationInTx(
            db,
            auth.organizationId,
            job.accountId,
            commandUid,
            'unexpected_publish_signal_during_validation',
            preservedPayload,
          )
        }
        if (releaseActiveLease) {
          const fenceBuild = sanitizeBuildIdentity(b)
          db.prepare(
            `UPDATE publication_jobs
             SET status='awaiting_confirmation',paused=1,extension_visible=0,
                 fill_report=?,extension_version=?,
                 selector_config_version=CASE WHEN ?!='' THEN ? ELSE selector_config_version END,
                 execution_engine_version=CASE WHEN ?!='' THEN ? ELSE execution_engine_version END,
                 evidence_contract_version=CASE WHEN ?!='' THEN ? ELSE evidence_contract_version END,
                 build_fingerprint=CASE WHEN ?!='' THEN ? ELSE build_fingerprint END,
                 publish_attempt_at=COALESCE(publish_attempt_at,CURRENT_TIMESTAMP),
                 result_url=CASE WHEN ?!='' THEN ? ELSE result_url END,
                 error_code='Sinal inesperado de publicação durante validação em rascunho.',
                 last_lease_token=COALESCE(lease_token,last_lease_token),
                 lease_token=NULL,lease_owner=NULL,lease_expires_at=NULL,
                 execution_stage='',execution_stage_updated_at=NULL,
                 recovery_state='fenced_uncertain',
                 updated_at=CURRENT_TIMESTAMP
             WHERE id=? AND organization_id=?`,
          ).run(
            JSON.stringify(preservedPayload),
            String(b.extensionVersion || '').slice(0, 30),
            sanitizeVersionToken(b.selectorConfigVersion),
            sanitizeVersionToken(b.selectorConfigVersion),
            fenceBuild.executionEngineVersion || '',
            fenceBuild.executionEngineVersion || '',
            fenceBuild.evidenceContractVersion || '',
            fenceBuild.evidenceContractVersion || '',
            fenceBuild.buildFingerprint || '',
            fenceBuild.buildFingerprint || '',
            incomingResultUrl,
            incomingResultUrl,
            job.id,
            auth.organizationId,
          )
          if (incomingLeaseToken) {
            completeExecutionCommand(
              db,
              auth.organizationId,
              job.id,
              incomingLeaseToken,
              'fenced',
              'unexpected_publish_during_validation',
            )
          }
        } else {
          db.prepare(
            `UPDATE publication_jobs
             SET status=CASE WHEN status IN ('pending','filling') THEN 'awaiting_confirmation' ELSE status END,
                 paused=1,extension_visible=0,
                 publish_attempt_at=COALESCE(publish_attempt_at,CURRENT_TIMESTAMP),
                 result_url=CASE WHEN ?!='' THEN ? ELSE result_url END,
                 error_code='Sinal inesperado de publicação durante validação em rascunho.',
                 recovery_state='fenced_uncertain',
                 updated_at=CURRENT_TIMESTAMP
             WHERE id=? AND organization_id=?`,
          ).run(incomingResultUrl, incomingResultUrl, job.id, auth.organizationId)
        }
        recordJobEvent(
          auth.organizationId,
          job.id,
          'unexpected_publish_during_draft_validation',
          null,
          {
            commandUid,
            published: b.published === true,
            publishAttempted: b.publishAttempted === true,
            unexpectedPublishSignal: b.unexpectedPublishSignal === true,
            resultUrl: incomingResultUrl || null,
            selectorConfigVersion: sanitizeVersionToken(b.selectorConfigVersion),
          },
        )
        recordOrchestratorDecision(db, {
          organizationId: auth.organizationId,
          accountId: job.accountId,
          jobId: job.id,
          commandUid: commandUid || undefined,
          decision: 'fenced_uncertain',
          reason: `Sinal inesperado de publicação detectado durante validação em rascunho do trabalho #${job.id}; bloqueado para revisão manual com evidências preservadas.`,
          details: {
            published: b.published === true,
            publishAttempted: b.publishAttempted === true,
            resultUrl: incomingResultUrl || null,
          },
        })
        db.exec('COMMIT')
        inTx = false
      } catch (txError) {
        if (inTx) {
          try {
            db.exec('ROLLBACK')
          } catch {
            /* ignore rollback failure */
          }
        }
        throw txError
      }
      const conflictId = recordResultConflict(
        db,
        auth.organizationId,
        job.id,
        job.accountId,
        'awaiting_confirmation',
        'unexpected_publish_during_validation',
        incomingLeaseToken,
        b,
      )
      return send(res, 409, {
        error:
          'Sinal inesperado de publicação detectado durante validação em rascunho. Trabalho bloqueado para revisão manual e evidências preservadas.',
        conflictCode: 'unexpected_publish_during_validation',
        conflictId,
        fenced: true,
      })
    }
    const identityMatches =
      Number(job.executionTabId) === Number(b.tabId) &&
      String(job.executionDocument) === String(b.document || '') &&
      String(job.executionDocumentId) === String(b.documentId || '')
    const latePublished =
      b.published === true &&
      !String(b.error || '').trim() &&
      Boolean(incomingLeaseToken) &&
      job.status === 'awaiting_confirmation' &&
      publicationMayExist(job) &&
      job.lastLeaseToken === incomingLeaseToken &&
      identityMatches &&
      !findDraftValidationCmd(incomingLeaseToken)
    // Bounded audit signal for an authorized job, never proof of publication.
    const rejectResult = (conflictCode: string) => {
      const conflictId = recordResultConflict(
        db,
        auth.organizationId,
        job.id,
        job.accountId,
        job.status,
        conflictCode,
        incomingLeaseToken,
        b,
      )
      recordOrchestratorDecision(db, {
        organizationId: auth.organizationId,
        accountId: job.accountId,
        jobId: job.id,
        decision: 'fenced_conflict',
        reason: `Conflito de resultado registrado (${conflictCode}); trabalho mantido em quarentena.`,
        details: { conflictId, conflictCode },
      })
      return send(res, 409, {
        error: 'Resultado em conflito. Preserve as evidências e revise o trabalho em Publicações.',
        conflictCode,
        conflictId,
      })
    }
    // A venda interrompe a execução, mas conserva a identidade para reconciliar um resultado tardio.
    const soldInterrupted =
      job.status === 'awaiting_confirmation' &&
      previousReport.saleInterrupted === true &&
      jobsIncludeSoldVehicle([job.id], auth.organizationId) &&
      job.leaseToken === incomingLeaseToken &&
      identityMatches
    if (
      incomingLeaseToken &&
      job.lastLeaseToken === incomingLeaseToken &&
      identityMatches &&
      !latePublished &&
      !soldInterrupted
    ) {
      const priorDraftCmd = findDraftValidationCmd(incomingLeaseToken)
      if (priorDraftCmd) {
        if (hasIncomingUnexpectedPublish) {
          return fenceUnexpectedValidationPublish(
            priorDraftCmd.commandUid,
            {
              ...previousReport,
              published: b.published === true,
              publishAttempted: true,
              resultUrl: incomingResultUrl || undefined,
              unexpectedPublishDuringValidation: true,
            },
            false,
          )
        }
        if (!['completed', 'error'].includes(priorDraftCmd.deliveryState)) {
          recordJobEvent(
            auth.organizationId,
            job.id,
            'selector_recovery_late_result_rejected',
            null,
            {
              code: 'draft_validation_late_result',
              commandUid: priorDraftCmd.commandUid,
              deliveryState: priorDraftCmd.deliveryState,
            },
          )
          recordOrchestratorDecision(db, {
            organizationId: auth.organizationId,
            accountId: job.accountId,
            jobId: job.id,
            commandUid: priorDraftCmd.commandUid,
            decision: 'selector_recovery_aborted',
            reason: `Resultado tardio de validação em rascunho (${priorDraftCmd.deliveryState}) rejeitado para trabalho #${job.id}.`,
          })
          return send(res, 409, {
            error: 'Resultado tardio de validação em rascunho já expirada ou abortada.',
            code: 'draft_validation_late_result',
          })
        }
        return send(res, 200, { ok: true, status: job.status, idempotent: true })
      }
      if (previousReport.published === true && ['completed', 'removed'].includes(job.status)) {
        // Confirmação definitiva já persistida: um resultado intermediário ou incerto atrasado
        // para o mesmo lease/identidade NUNCA sobrescreve a publicação confirmada.
        if (b.published !== true) {
          return send(res, 200, {
            ok: true,
            status: job.status,
            idempotent: true,
            preservedConfirmedPublication: true,
          })
        }
        const prevExternalId =
          canonicalMarketplaceListing(
            (
              db
                .prepare(
                  'SELECT result_url resultUrl FROM publication_jobs WHERE id=? AND organization_id=?',
                )
                .get(job.id, auth.organizationId) as { resultUrl?: string | null } | undefined
            )?.resultUrl,
          ).externalListingId || String(previousReport.externalListingId || '').trim()
        const nextExternalId =
          canonicalMarketplaceListing(b.resultUrl).externalListingId ||
          String(b.externalListingId || '').trim()
        if (prevExternalId && nextExternalId && prevExternalId !== nextExternalId) {
          return rejectResult('result_conflict')
        }
        return send(res, 200, { ok: true, status: job.status, idempotent: true })
      }
      if (
        (b.published === true || isPublicationResultUrl(incomingResultUrl)) &&
        !(previousReport.published === true && ['completed', 'removed'].includes(job.status))
      )
        return rejectResult('result_conflict')
      if (b.publishAttempted === true && !publicationMayExist(job))
        return rejectResult('result_conflict')
      return send(res, 200, { ok: true, status: job.status, idempotent: true })
    }
    const activeLease =
      job.status === 'filling' &&
      job.leaseToken === incomingLeaseToken &&
      identityMatches &&
      Boolean(job.leaseExpiresAt) &&
      Date.parse(job.leaseExpiresAt!.replace(' ', 'T') + 'Z') > Date.now()
    if (!incomingLeaseToken || (!activeLease && !soldInterrupted && !latePublished)) {
      const staleDraftCmd =
        (incomingLeaseToken ? findDraftValidationCmd(incomingLeaseToken) : undefined) ||
        (typeof b.commandUid === 'string' && b.commandUid
          ? findDraftValidationCmd(undefined, b.commandUid)
          : undefined)
      if (staleDraftCmd) {
        if (hasIncomingUnexpectedPublish) {
          return fenceUnexpectedValidationPublish(
            staleDraftCmd.commandUid,
            {
              ...previousReport,
              published: b.published === true,
              publishAttempted: true,
              resultUrl: incomingResultUrl || undefined,
              unexpectedPublishDuringValidation: true,
            },
            false,
          )
        }
        const knownLease =
          Boolean(incomingLeaseToken) &&
          (job.leaseToken === incomingLeaseToken || job.lastLeaseToken === incomingLeaseToken)
        const code = !knownLease
          ? 'lease_mismatch'
          : !identityMatches
            ? 'identity_mismatch'
            : job.status === 'filling'
              ? 'lease_expired'
              : 'draft_validation_late_result'
        recordJobEvent(
          auth.organizationId,
          job.id,
          'selector_recovery_late_result_rejected',
          null,
          {
            code,
            commandUid: staleDraftCmd.commandUid,
            deliveryState: staleDraftCmd.deliveryState,
            jobStatus: job.status,
          },
        )
        recordOrchestratorDecision(db, {
          organizationId: auth.organizationId,
          accountId: job.accountId,
          jobId: job.id,
          commandUid: staleDraftCmd.commandUid,
          decision: 'selector_recovery_aborted',
          reason: `Resultado de validação em rascunho rejeitado (${code}) para trabalho #${job.id}.`,
        })
        return send(res, 409, {
          error:
            'Resultado de validação em rascunho rejeitado: reserva expirada, inválida ou fora do prazo.',
          code,
        })
      }
      const knownLease =
        Boolean(incomingLeaseToken) &&
        (job.leaseToken === incomingLeaseToken || job.lastLeaseToken === incomingLeaseToken)
      return rejectResult(
        !knownLease
          ? 'lease_mismatch'
          : !identityMatches
            ? 'identity_mismatch'
            : job.status === 'filling'
              ? 'lease_expired'
              : 'status_changed',
      )
    }
    let draftValidationCmd:
      | {
          commandUid: string
          selectorConfigVersion: string
          policyRevision: number
          documentId: string
        }
      | undefined
    if (activeLease && centralManaged(db, auth.organizationId)) {
      const activeCmd = db
        .prepare(
          `SELECT command_uid commandUid,authorized_instance_id instanceId,
            authorized_session_id sessionId,authorized_user_id userId,
            policy_revision policyRevision,
            COALESCE(command_purpose,'publish') commandPurpose,
            COALESCE(selector_config_version,'') selectorConfigVersion,
            max_execution_deadline_at maxExecutionDeadlineAt,
            execution_tab_id tabId,execution_document document,execution_document_id documentId
           FROM central_execution_commands
           WHERE organization_id=? AND publication_job_id=? AND social_account_id=?
             AND reservation_token=? AND delivery_state='started'`,
        )
        .get(auth.organizationId, job.id, job.accountId, incomingLeaseToken) as
        | {
            commandUid: string
            instanceId: string
            sessionId: string
            userId: number
            policyRevision: number
            commandPurpose: string
            selectorConfigVersion: string
            maxExecutionDeadlineAt: string | null
            tabId: number | null
            document: string
            documentId: string
          }
        | undefined
      if (activeCmd?.commandPurpose === 'draft_validation') {
        const cmdUidMatches =
          typeof b.commandUid === 'string' &&
          b.commandUid.trim() !== '' &&
          b.commandUid === activeCmd.commandUid
        const instanceMatches =
          typeof b.instanceId === 'string' &&
          b.instanceId.trim() !== '' &&
          b.instanceId === activeCmd.instanceId &&
          (!job.leaseOwner || job.leaseOwner === activeCmd.instanceId)
        const sessionMatches =
          typeof auth.sessionId === 'string' &&
          auth.sessionId.trim() !== '' &&
          auth.sessionId === activeCmd.sessionId &&
          auth.userId === activeCmd.userId
        const sessionActive =
          sessionMatches &&
          Boolean(
            db
              .prepare(
                `SELECT 1 ok FROM auth_sessions s JOIN users u ON u.id=s.user_id
                 WHERE s.id=? AND s.organization_id=? AND s.user_id=?
                   AND s.revoked_at IS NULL AND datetime(s.expires_at)>CURRENT_TIMESTAMP
                   AND u.organization_id=? AND u.active=1`,
              )
              .get(activeCmd.sessionId, auth.organizationId, activeCmd.userId, auth.organizationId),
          )
        const cmdDocMatches =
          activeCmd.tabId !== null &&
          Number(activeCmd.tabId) === Number(b.tabId) &&
          activeCmd.document === String(b.document || '') &&
          activeCmd.documentId === String(b.documentId || '')
        const policyRevMatches =
          b.policyRevision === undefined ||
          (typeof b.policyRevision === 'number' &&
            Number.isSafeInteger(b.policyRevision) &&
            b.policyRevision === activeCmd.policyRevision)
        if (
          !cmdUidMatches ||
          !instanceMatches ||
          !sessionMatches ||
          !sessionActive ||
          !cmdDocMatches ||
          !policyRevMatches
        ) {
          if (hasIncomingUnexpectedPublish) {
            return fenceUnexpectedValidationPublish(
              activeCmd.commandUid,
              {
                ...previousReport,
                published: b.published === true,
                publishAttempted: true,
                resultUrl: incomingResultUrl || undefined,
                unexpectedPublishDuringValidation: true,
              },
              true,
            )
          }
          const code =
            !sessionMatches || !sessionActive
              ? 'session_mismatch'
              : !policyRevMatches
                ? 'policy_changed'
                : 'identity_mismatch'
          recordJobEvent(auth.organizationId, job.id, 'selector_recovery_identity_rejected', null, {
            code,
            commandUid: activeCmd.commandUid,
            incomingCommandUid: typeof b.commandUid === 'string' ? b.commandUid : null,
            incomingInstanceId: typeof b.instanceId === 'string' ? b.instanceId : null,
          })
          recordOrchestratorDecision(db, {
            organizationId: auth.organizationId,
            accountId: job.accountId,
            jobId: job.id,
            commandUid: activeCmd.commandUid,
            decision: 'selector_recovery_aborted',
            reason: `Resultado de validação rejeitado por divergência de identidade/sessão (${code}).`,
          })
          return send(res, 409, {
            error:
              'Identidade, sessão ou documento do executor incompatível com o comando de validação autorizado.',
            code,
          })
        }
        const deadlineMs = parseSqliteTimestamp(activeCmd.maxExecutionDeadlineAt)
        if (deadlineMs !== null && deadlineMs <= Date.now()) {
          if (hasIncomingUnexpectedPublish) {
            return fenceUnexpectedValidationPublish(
              activeCmd.commandUid,
              {
                ...previousReport,
                published: b.published === true,
                publishAttempted: true,
                resultUrl: incomingResultUrl || undefined,
                unexpectedPublishDuringValidation: true,
              },
              true,
            )
          }
          const restoreStatus =
            job.recoveryState === 'validating_pending' ? 'pending' : 'awaiting_confirmation'
          const priorRecoveryState = readPriorRecoveryStateForCommand(
            db,
            auth.organizationId,
            activeCmd.commandUid,
          )
          const restoredRecoveryState =
            priorRecoveryState === 'isolated_exhausted' && restoreStatus === 'awaiting_confirmation'
              ? 'isolated_exhausted'
              : 'validation_failed'
          db.exec('BEGIN IMMEDIATE')
          let inTx = true
          try {
            abortDraftValidationInTx(
              db,
              auth.organizationId,
              job.accountId,
              activeCmd.commandUid,
              'draft_validation_late_result',
              {
                executionIdentity: {
                  commandUid: activeCmd.commandUid,
                  jobId: job.id,
                  accountId: job.accountId,
                  documentId: activeCmd.documentId,
                  commandPurpose: 'draft_validation',
                },
                reservationState: {
                  maxExecutionDeadlineAt: activeCmd.maxExecutionDeadlineAt,
                  restoredStatus: restoreStatus,
                  priorRecoveryState,
                },
              },
            )
            db.prepare(
              `UPDATE publication_jobs
               SET status=?,started_at=NULL,
                   last_lease_token=COALESCE(lease_token,last_lease_token),
                   lease_token=NULL,lease_owner=NULL,lease_expires_at=NULL,
                   execution_stage='',execution_stage_updated_at=NULL,
                   recovery_state=?,
                   recovery_attempts=COALESCE(recovery_attempts,0)+1,
                   last_recovery_at=CURRENT_TIMESTAMP,
                   updated_at=CURRENT_TIMESTAMP
               WHERE id=? AND organization_id=? AND status='filling' AND lease_token=?`,
            ).run(
              restoreStatus,
              restoredRecoveryState,
              job.id,
              auth.organizationId,
              incomingLeaseToken,
            )
            completeExecutionCommand(
              db,
              auth.organizationId,
              job.id,
              incomingLeaseToken,
              'expired',
              'draft_validation_late_result',
            )
            recordJobEvent(
              auth.organizationId,
              job.id,
              'selector_recovery_late_result_rejected',
              null,
              {
                code: 'draft_validation_late_result',
                commandUid: activeCmd.commandUid,
                maxExecutionDeadlineAt: activeCmd.maxExecutionDeadlineAt,
                restoredStatus: restoreStatus,
              },
            )
            recordOrchestratorDecision(db, {
              organizationId: auth.organizationId,
              accountId: job.accountId,
              jobId: job.id,
              commandUid: activeCmd.commandUid,
              decision: 'selector_recovery_aborted',
              reason: `Resultado de validação entregue após o prazo máximo (${activeCmd.maxExecutionDeadlineAt}); rejeitado sem liberar perfil.`,
            })
            db.exec('COMMIT')
            inTx = false
          } catch (txError) {
            if (inTx) {
              try {
                db.exec('ROLLBACK')
              } catch {
                /* ignore rollback failure */
              }
            }
            throw txError
          }
          return send(res, 409, {
            error: 'Resultado de validação em rascunho entregue após o prazo máximo autorizado.',
            code: 'draft_validation_late_result',
          })
        }
        draftValidationCmd = {
          commandUid: activeCmd.commandUid,
          selectorConfigVersion: activeCmd.selectorConfigVersion,
          policyRevision: activeCmd.policyRevision,
          documentId: activeCmd.documentId,
        }
      } else if (
        activeCmd &&
        ((typeof b.commandUid === 'string' && b.commandUid !== activeCmd.commandUid) ||
          (typeof b.instanceId === 'string' && b.instanceId !== activeCmd.instanceId))
      ) {
        return rejectResult('identity_mismatch')
      } else if (!activeCmd && typeof b.commandUid === 'string' && b.commandUid) {
        const orphanDraft = findDraftValidationCmd(undefined, b.commandUid)
        if (orphanDraft) {
          if (hasIncomingUnexpectedPublish) {
            return fenceUnexpectedValidationPublish(
              orphanDraft.commandUid,
              {
                ...previousReport,
                published: b.published === true,
                publishAttempted: true,
                resultUrl: incomingResultUrl || undefined,
                unexpectedPublishDuringValidation: true,
              },
              true,
            )
          }
          return send(res, 409, {
            error: 'Comando de validação em rascunho não está mais ativo.',
            code: 'draft_validation_late_result',
          })
        }
      }
    }
    if (latePublished && openResultConflict(db, auth.organizationId, job.id))
      return rejectResult('result_conflict')
    const fillBuildMeta = sanitizeBuildIdentity(b)
    setRequestCorrelation({
      jobId: job.id,
      accountId: job.accountId,
      commandUid:
        draftValidationCmd?.commandUid ||
        (typeof b.commandUid === 'string' ? b.commandUid : undefined),
      buildFingerprint: fillBuildMeta.buildFingerprint || undefined,
    })
    const diagnostics = sanitizeExecutionDiagnostics(b.diagnostics)
    if (diagnostics.length) {
      recordJobEvent(auth.organizationId, job.id, 'execution_diagnostics', null, {
        accountId: job.accountId,
        attemptCount: job.attemptCount || 0,
        ...(draftValidationCmd?.commandUid
          ? { commandUid: draftValidationCmd.commandUid, commandPurpose: 'draft_validation' }
          : typeof b.commandUid === 'string' && b.commandUid
            ? { commandUid: b.commandUid.slice(0, 120), commandPurpose: 'publish' }
            : {}),
        ...(fillBuildMeta.buildFingerprint
          ? { buildFingerprint: fillBuildMeta.buildFingerprint }
          : {}),
        ...(fillBuildMeta.selectorConfigVersion
          ? { selectorConfigVersion: fillBuildMeta.selectorConfigVersion }
          : {}),
        diagnostics,
      })
    }
    const error = String(b.error || '').slice(0, 240)
    if (error && soldInterrupted) {
      db.exec('BEGIN IMMEDIATE')
      let inTx = true
      try {
        db.prepare(
          'UPDATE publication_jobs SET error_code=?,last_lease_token=lease_token,updated_at=CURRENT_TIMESTAMP WHERE id=? AND organization_id=?',
        ).run(error, job.id, auth.organizationId)
        recordJobEvent(auth.organizationId, job.id, 'fill_error', null, {
          error,
          saleInterrupted: true,
        })
        completeExecutionCommand(
          db,
          auth.organizationId,
          job.id,
          incomingLeaseToken,
          'fenced',
          'sale_interrupted_error',
        )
        releaseCampaignReservationsForJobInTx(db, auth.organizationId, job.id, 'fenced', {
          reason: 'sale_interrupted_error',
        })
        db.exec('COMMIT')
        inTx = false
      } catch (txError) {
        if (inTx) {
          try {
            db.exec('ROLLBACK')
          } catch {
            /* ignore rollback failure */
          }
        }
        throw txError
      }
      return send(res, 200, { ok: true, status: 'awaiting_confirmation' })
    }
    if (error) {
      // An unresolved conflict fences recovery even when this result has a valid lease.
      if (openResultConflict(db, auth.organizationId, job.id))
        return rejectResult('result_conflict')
      if (draftValidationCmd) {
        const unexpectedPublishOnError = Boolean(
          fullHistoryPublicationMayExist(db, auth.organizationId, job.id, job) ||
          hasIncomingUnexpectedPublish,
        )
        if (unexpectedPublishOnError) {
          return fenceUnexpectedValidationPublish(
            draftValidationCmd.commandUid,
            {
              ...previousReport,
              error,
              published: b.published === true,
              publishAttempted: true,
              resultUrl: incomingResultUrl || undefined,
              unexpectedPublishSignal:
                b.unexpectedPublishSignal === true || isPublicationResultUrl(incomingResultUrl),
              unexpectedPublishDuringValidation: true,
              diagnostics,
            },
            true,
          )
        }
        const preValidationStatus =
          job.recoveryState === 'validating_pending' ? 'pending' : 'awaiting_confirmation'
        const loadedSelectorVersion = sanitizeVersionToken(b.selectorConfigVersion)
        const failureVerdict = {
          passed: false,
          fieldsConfirmed: 0,
          fieldsTotal: 0,
          locationOk: false,
          optionsOk: false,
          dependenciesOk: false,
          photosOk: false,
          nativeFormValid: false,
          groupsStageRecognized: false,
          groupsSelectionConfirmed: false,
          groupsExpected: 0,
          groupsConfirmed: 0,
          groupsUnavailable: [],
          audienceStage: null,
          missingFields: [],
          failureReason: error,
        }
        let outcome: ReturnType<typeof completeDraftValidationInTx>
        db.exec('BEGIN IMMEDIATE')
        let inTx = true
        try {
          outcome = completeDraftValidationInTx(db, {
            organizationId: auth.organizationId,
            accountId: job.accountId,
            jobId: job.id,
            commandUid: draftValidationCmd.commandUid,
            leaseToken: incomingLeaseToken,
            loadedSelectorVersion,
            extensionVersion: String(b.extensionVersion || '').slice(0, 30),
            verdict: failureVerdict,
            report: {
              draftValidationError: error,
              diagnostics,
              selectorConfigVersion: loadedSelectorVersion,
              extensionVersion: String(b.extensionVersion || '').slice(0, 30),
              executionEngineVersion: fillBuildMeta.executionEngineVersion || '',
              evidenceContractVersion: fillBuildMeta.evidenceContractVersion || '',
              buildFingerprint: fillBuildMeta.buildFingerprint || '',
              buildCommit: fillBuildMeta.buildCommit || '',
              executionIdentity: {
                commandUid: draftValidationCmd.commandUid,
                jobId: job.id,
                accountId: job.accountId,
                documentId: draftValidationCmd.documentId,
                policyRevision: draftValidationCmd.policyRevision,
                commandPurpose: 'draft_validation',
              },
            },
            preValidationStatus,
            expectedPolicyRevision: draftValidationCmd.policyRevision,
            publicationDuplicateRisk,
            recordJobEvent,
          })
          completeExecutionCommand(
            db,
            auth.organizationId,
            job.id,
            incomingLeaseToken,
            'error',
            'draft_validation_error',
          )
          recordOrchestratorDecision(db, {
            organizationId: auth.organizationId,
            accountId: job.accountId,
            jobId: job.id,
            commandUid: draftValidationCmd.commandUid,
            decision: 'selector_recovery_failed',
            reason: outcome.summary,
            details: { error, loadedSelectorVersion, nextJobStatus: outcome.nextJobStatus },
          })
          db.exec('COMMIT')
          inTx = false
        } catch (txError) {
          if (inTx) {
            try {
              db.exec('ROLLBACK')
            } catch {
              /* ignore rollback failure */
            }
          }
          throw txError
        }
        return send(res, 200, {
          ok: true,
          status: outcome.nextJobStatus,
          draftValidation: { passed: false, failureReason: error },
        })
      }
      const orgSettings = db
        .prepare(
          'SELECT auto_retry autoRetry, max_retries maxRetries FROM organization_settings WHERE organization_id=?',
        )
        .get(auth.organizationId) as
        | {
            autoRetry?: number
            maxRetries?: number
          }
        | undefined
      if (
        fullHistoryPublicationMayExist(db, auth.organizationId, job.id, job) ||
        b.publishAttempted === true ||
        b.published === true
      ) {
        const report = {
          ...previousReport,
          error,
          diagnostics,
          extensionVersion: String(b.extensionVersion || '').slice(0, 30),
          selectorConfigVersion:
            fillBuildMeta.selectorConfigVersion || previousReport.selectorConfigVersion || '',
          ...(fillBuildMeta.executionEngineVersion
            ? { executionEngineVersion: fillBuildMeta.executionEngineVersion }
            : {}),
          ...(fillBuildMeta.evidenceContractVersion
            ? { evidenceContractVersion: fillBuildMeta.evidenceContractVersion }
            : {}),
          ...(fillBuildMeta.buildFingerprint
            ? { buildFingerprint: fillBuildMeta.buildFingerprint }
            : {}),
          publishAttempted: true,
          publishNotClicked: false,
          published: false,
          publishPhase: 'result_unknown',
        }
        db.exec('BEGIN IMMEDIATE')
        let inTx = true
        try {
          db.prepare(
            `UPDATE publication_jobs
             SET status='awaiting_confirmation',fill_report=?,error_code=?,
                 extension_version=CASE WHEN ?!='' THEN ? ELSE extension_version END,
                 selector_config_version=CASE WHEN ?!='' THEN ? ELSE selector_config_version END,
                 execution_engine_version=CASE WHEN ?!='' THEN ? ELSE execution_engine_version END,
                 evidence_contract_version=CASE WHEN ?!='' THEN ? ELSE evidence_contract_version END,
                 build_fingerprint=CASE WHEN ?!='' THEN ? ELSE build_fingerprint END,
                 last_lease_token=lease_token,
                 lease_token=NULL,lease_owner=NULL,lease_expires_at=NULL,updated_at=CURRENT_TIMESTAMP
             WHERE id=? AND organization_id=?`,
          ).run(
            JSON.stringify(report),
            error,
            String(b.extensionVersion || '').slice(0, 30),
            String(b.extensionVersion || '').slice(0, 30),
            fillBuildMeta.selectorConfigVersion || '',
            fillBuildMeta.selectorConfigVersion || '',
            fillBuildMeta.executionEngineVersion || '',
            fillBuildMeta.executionEngineVersion || '',
            fillBuildMeta.evidenceContractVersion || '',
            fillBuildMeta.evidenceContractVersion || '',
            fillBuildMeta.buildFingerprint || '',
            fillBuildMeta.buildFingerprint || '',
            job.id,
            auth.organizationId,
          )
          recordJobEvent(auth.organizationId, job.id, 'publish_result_unknown', null, {
            error,
            publishAttempted: true,
            ...(fillBuildMeta.buildFingerprint
              ? { buildFingerprint: fillBuildMeta.buildFingerprint }
              : {}),
          })
          completeExecutionCommand(
            db,
            auth.organizationId,
            job.id,
            incomingLeaseToken,
            'fenced',
            'publish_result_unknown',
          )
          releaseCampaignReservationsForJobInTx(db, auth.organizationId, job.id, 'fenced', {
            reason: 'publish_result_unknown',
          })
          db.exec('COMMIT')
          inTx = false
        } catch (txError) {
          if (inTx) {
            try {
              db.exec('ROLLBACK')
            } catch {
              /* ignore rollback failure */
            }
          }
          throw txError
        }
        return send(res, 200, {
          ok: true,
          status: 'awaiting_confirmation',
          publishResultUnknown: true,
        })
      }
      const autoRetryActive = Boolean(orgSettings?.autoRetry)
      const failure = classifyExtensionFailure(b.failureCode)
      const failureCode = failure.code || ''
      const maxRetries = Math.max(1, Number(job.maxRetries || orgSettings?.maxRetries || 3))
      const retriesUsed = Number(job.retryCount || 0)

      if (
        autoRetryActive &&
        failure.retryable &&
        retriesUsed < maxRetries &&
        activeLease &&
        job.paused === 0 &&
        job.extensionVisible === 1 &&
        job.accountPaused === 0 &&
        !jobsIncludeSoldVehicle([job.id], auth.organizationId)
      ) {
        const delayMs = calculateBackoff(retriesUsed + 1, 60000, 600000, true)
        const nextScheduledAt = new Date(Date.now() + delayMs).toISOString()
        // A partir da 2ª falha consecutiva, considera mover para uma conta mais saudável em vez
        // de insistir sempre na mesma — findBestAccountForVehicle já exclui a conta atual, pois
        // este job ainda está ativo (status='error') para o mesmo veículo no momento da checagem.
        let targetAccountId = job.accountId
        let nextPriority: number | null = null
        db.exec('BEGIN IMMEDIATE')
        let inTx = true
        try {
          if (retriesUsed >= 1) {
            const healthier = findBestAccountForVehicle(db, auth.organizationId, job.vehicleId)
            if (healthier && healthier.id !== job.accountId) {
              targetAccountId = healthier.id
              nextPriority =
                (
                  db
                    .prepare(
                      `SELECT COALESCE(MAX(queue_priority),0)+1 value FROM publication_jobs WHERE organization_id=? AND social_account_id=?
                  AND status IN ('pending','filling','error','awaiting_confirmation')`,
                    )
                    .get(auth.organizationId, targetAccountId) as { value: number }
                ).value || 1
            }
          }
          if (nextPriority !== null) {
            db.prepare(
              `UPDATE publication_jobs SET status='pending',scheduled_at=?,error_code=?,retry_count=retry_count+1,extension_version=?,last_lease_token=?,publish_attempt_at=NULL,social_account_id=?,queue_priority=?,lease_token=NULL,lease_owner=NULL,lease_expires_at=NULL,updated_at=CURRENT_TIMESTAMP WHERE id=? AND organization_id=?`,
            ).run(
              nextScheduledAt,
              error,
              String(b.extensionVersion || '').slice(0, 30),
              incomingLeaseToken,
              targetAccountId,
              nextPriority,
              job.id,
              auth.organizationId,
            )
            recordJobEvent(
              auth.organizationId,
              job.id,
              'reassigned',
              null,
              {
                auto: true,
                reason: 'repeated_failures',
                attempt: retriesUsed + 1,
                queuePriority: nextPriority,
              },
              job.accountId,
              targetAccountId,
            )
          } else {
            db.prepare(
              `UPDATE publication_jobs SET status='pending',scheduled_at=?,error_code=?,retry_count=retry_count+1,extension_version=?,last_lease_token=?,publish_attempt_at=NULL,lease_token=NULL,lease_owner=NULL,lease_expires_at=NULL,updated_at=CURRENT_TIMESTAMP WHERE id=? AND organization_id=?`,
            ).run(
              nextScheduledAt,
              error,
              String(b.extensionVersion || '').slice(0, 30),
              incomingLeaseToken,
              job.id,
              auth.organizationId,
            )
          }
          recordJobEvent(auth.organizationId, job.id, 'auto_retry_scheduled', null, {
            attempt: retriesUsed + 1,
            maxRetries,
            delaySeconds: Math.round(delayMs / 1000),
            scheduledAt: nextScheduledAt,
            error,
            failureCode,
            failureCategory: failure.category,
            failureDisposition: failure.disposition,
            extensionVersion: String(b.extensionVersion || '').slice(0, 30),
            rerouted: nextPriority !== null,
          })
          completeExecutionCommand(
            db,
            auth.organizationId,
            job.id,
            incomingLeaseToken,
            'retry_scheduled',
            failureCode || 'transient_retry',
          )
          releaseCampaignReservationsForJobInTx(
            db,
            auth.organizationId,
            job.id,
            'retry_scheduled',
            { reason: failureCode || 'transient_retry' },
          )
          recordOrchestratorDecision(db, {
            organizationId: auth.organizationId,
            accountId: targetAccountId,
            jobId: job.id,
            decision: 'recovered_transient',
            reason: `Falha transitória (${failureCode}) reagendada com backoff (${Math.round(delayMs / 1000)}s).`,
            details: {
              attempt: retriesUsed + 1,
              maxRetries,
              nextScheduledAt,
              rerouted: nextPriority !== null,
            },
          })
          db.exec('COMMIT')
          inTx = false
        } catch (txError) {
          if (inTx) {
            try {
              db.exec('ROLLBACK')
            } catch {
              /* ignore rollback failure */
            }
          }
          throw txError
        }
        return send(res, 200, {
          ok: true,
          status: 'pending',
          autoRetry: true,
          scheduledAt: nextScheduledAt,
          accountId: targetAccountId,
          failureCategory: failure.category,
        })
      }

      db.exec('BEGIN IMMEDIATE')
      let inTx = true
      try {
        db.prepare(
          `UPDATE publication_jobs SET status='error',error_code=?,extension_version=?,last_lease_token=lease_token,publish_attempt_at=NULL,lease_token=NULL,lease_owner=NULL,lease_expires_at=NULL,updated_at=CURRENT_TIMESTAMP WHERE id=? AND organization_id=?`,
        ).run(error, String(b.extensionVersion || '').slice(0, 30), job.id, auth.organizationId)
        recordJobEvent(auth.organizationId, job.id, 'fill_error', null, {
          error,
          failureCode: failureCode || null,
          failureCategory: failure.category,
          failureDisposition: failure.disposition,
          retryable: failure.retryable,
          extensionVersion: String(b.extensionVersion || '').slice(0, 30),
          retriesExhausted: retriesUsed >= maxRetries,
        })
        completeExecutionCommand(
          db,
          auth.organizationId,
          job.id,
          incomingLeaseToken,
          'error',
          failureCode || 'fill_error',
        )
        releaseCampaignReservationsForJobInTx(db, auth.organizationId, job.id, 'error', {
          reason: failureCode || 'fill_error',
        })
        db.exec('COMMIT')
        inTx = false
      } catch (txError) {
        if (inTx) {
          try {
            db.exec('ROLLBACK')
          } catch {
            /* ignore rollback failure */
          }
        }
        throw txError
      }
      void sendCriticalAlert(
        {
          jobId: job.id,
          accountLabel: job.accountLabel,
          type: 'fill_error',
          message: error,
          attemptCount: Number(job.attemptCount || 1),
        },
        getAlertCredentials(db, auth.organizationId),
      )
      return send(res, 200, {
        ok: true,
        status: 'error',
        retriesExhausted: retriesUsed >= maxRetries,
        failureCategory: failure.category,
        requiresIntervention: failure.disposition === 'intervention',
      })
    }
    const nestedReport =
      b.report && typeof b.report === 'object' && !Array.isArray(b.report)
        ? (b.report as Record<string, unknown>)
        : {}
    const reportInput = Object.keys(nestedReport).length ? { ...nestedReport, ...b } : b
    const validationInput =
      b.draftValidation &&
      typeof b.draftValidation === 'object' &&
      !Array.isArray(b.draftValidation)
        ? (b.draftValidation as Record<string, unknown>)
        : {}
    const reportArray = (key: string, fallback: unknown[] = []) =>
      Array.isArray(reportInput[key])
        ? reportInput[key]
        : draftValidationCmd && Array.isArray(validationInput[key])
          ? validationInput[key]
          : latePublished && Array.isArray(previousReport[key])
            ? previousReport[key]
            : fallback
    const incomingNotFoundFields = Array.isArray(reportInput.notFoundFields)
      ? reportInput.notFoundFields.map(String).slice(0, 20)
      : []
    const selectorHealth = sanitizeSelectorHealth(
      reportInput.selectorHealth,
      incomingNotFoundFields,
    )
    const incomingGroupOutcomes = reportArray('groupOutcomes')
    const incomingSelectedGroups = reportArray('selectedGroups')
    const incomingMissingGroups = reportArray('missingGroups')
    const incomingFlowIssues = reportArray('flowIssues')
    const groupsExpected = Math.max(
      0,
      Math.min(
        20,
        Math.trunc(
          Number(
            reportInput.groupsExpected ??
              validationInput.groupsExpected ??
              (latePublished ? previousReport.groupsExpected : 0),
          ) || 0,
        ),
      ),
    )
    const groupsConfirmed = Math.max(
      0,
      Math.min(
        20,
        Math.trunc(
          Number(
            reportInput.groupsConfirmed ??
              validationInput.groupsConfirmed ??
              (latePublished ? previousReport.groupsConfirmed : 0),
          ) || 0,
        ),
      ),
    )
    const incomingBuild = sanitizeBuildIdentity(reportInput)
    const rawPhotoEv =
      (reportInput.photoEvidence &&
      typeof reportInput.photoEvidence === 'object' &&
      !Array.isArray(reportInput.photoEvidence)
        ? (reportInput.photoEvidence as Record<string, unknown>)
        : null) ||
      (b.draftValidation &&
      typeof b.draftValidation === 'object' &&
      !Array.isArray(b.draftValidation) &&
      (b.draftValidation as Record<string, unknown>).photoEvidence &&
      typeof (b.draftValidation as Record<string, unknown>).photoEvidence === 'object'
        ? ((b.draftValidation as Record<string, unknown>).photoEvidence as Record<string, unknown>)
        : null)
    const rawPhotoBinding =
      rawPhotoEv?.executionBinding &&
      typeof rawPhotoEv.executionBinding === 'object' &&
      !Array.isArray(rawPhotoEv.executionBinding)
        ? (rawPhotoEv.executionBinding as Record<string, unknown>)
        : null
    const sanitizedPhotoEvidence = rawPhotoEv
      ? {
          expectedCount: Math.max(
            0,
            Math.min(20, Math.trunc(Number(rawPhotoEv.expectedCount) || 0)),
          ),
          selectedCount: Math.max(
            0,
            Math.min(20, Math.trunc(Number(rawPhotoEv.selectedCount) || 0)),
          ),
          acceptedCount: Math.max(
            0,
            Math.min(20, Math.trunc(Number(rawPhotoEv.acceptedCount) || 0)),
          ),
          cumulativeSelectedCount: Math.max(
            0,
            Math.min(20, Math.trunc(Number(rawPhotoEv.cumulativeSelectedCount) || 0)),
          ),
          cumulativeAcceptedCount: Math.max(
            0,
            Math.min(20, Math.trunc(Number(rawPhotoEv.cumulativeAcceptedCount) || 0)),
          ),
          currentInputFileCount: Math.max(
            0,
            Math.min(20, Math.trunc(Number(rawPhotoEv.currentInputFileCount) || 0)),
          ),
          completedImageCount: Math.max(
            0,
            Math.min(20, Math.trunc(Number(rawPhotoEv.completedImageCount) || 0)),
          ),
          pendingImageCount: Math.max(
            0,
            Math.min(20, Math.trunc(Number(rawPhotoEv.pendingImageCount) || 0)),
          ),
          uploadMode: String(rawPhotoEv.uploadMode || '').slice(0, 24),
          uploadCompleted: rawPhotoEv.uploadCompleted === true,
          verified: rawPhotoEv.verified === true,
          inputFound: rawPhotoEv.inputFound !== false,
          ...(rawPhotoBinding
            ? {
                executionBinding: {
                  ...(Number.isSafeInteger(Number(rawPhotoBinding.jobId))
                    ? { jobId: Number(rawPhotoBinding.jobId) }
                    : {}),
                  ...(typeof rawPhotoBinding.commandUid === 'string' && rawPhotoBinding.commandUid
                    ? { commandUid: rawPhotoBinding.commandUid.slice(0, 120) }
                    : {}),
                  ...(typeof rawPhotoBinding.documentId === 'string' && rawPhotoBinding.documentId
                    ? { documentId: rawPhotoBinding.documentId.slice(0, 120) }
                    : {}),
                },
              }
            : {}),
        }
      : undefined
    const rawAudienceObs =
      (reportInput.audienceObservationSummary &&
      typeof reportInput.audienceObservationSummary === 'object' &&
      !Array.isArray(reportInput.audienceObservationSummary)
        ? (reportInput.audienceObservationSummary as Record<string, unknown>)
        : null) ||
      (b.draftValidation &&
      typeof b.draftValidation === 'object' &&
      !Array.isArray(b.draftValidation) &&
      (b.draftValidation as Record<string, unknown>).audienceObservationSummary &&
      typeof (b.draftValidation as Record<string, unknown>).audienceObservationSummary === 'object'
        ? ((b.draftValidation as Record<string, unknown>).audienceObservationSummary as Record<
            string,
            unknown
          >)
        : null)
    const sanitizedAudienceObs = rawAudienceObs
      ? {
          visibleCheckboxCount: Math.max(
            0,
            Math.min(500, Math.trunc(Number(rawAudienceObs.visibleCheckboxCount) || 0)),
          ),
          scrollerFound: rawAudienceObs.scrollerFound === true,
          discoveryComplete: rawAudienceObs.discoveryComplete === true,
          discoveryStopReason: sanitizeAudienceScanStopReason(rawAudienceObs.discoveryStopReason),
          scrollSteps: Math.max(
            0,
            Math.min(200, Math.trunc(Number(rawAudienceObs.scrollSteps) || 0)),
          ),
          matchedByIdCount: Math.max(
            0,
            Math.min(50, Math.trunc(Number(rawAudienceObs.matchedByIdCount) || 0)),
          ),
          visibleWithoutIdCount: Math.max(
            0,
            Math.min(50, Math.trunc(Number(rawAudienceObs.visibleWithoutIdCount) || 0)),
          ),
          ambiguousCount: Math.max(
            0,
            Math.min(50, Math.trunc(Number(rawAudienceObs.ambiguousCount) || 0)),
          ),
          restrictedCount: Math.max(
            0,
            Math.min(50, Math.trunc(Number(rawAudienceObs.restrictedCount) || 0)),
          ),
          notFoundCount: Math.max(
            0,
            Math.min(50, Math.trunc(Number(rawAudienceObs.notFoundCount) || 0)),
          ),
        }
      : undefined
    const report = {
      ...(soldInterrupted ? { saleInterrupted: true } : {}),
      filledCount: Math.max(0, Number(reportInput.filledCount) || 0),
      totalCount: Math.max(0, Number(reportInput.totalCount) || 0),
      imageCount: Math.max(0, Number(reportInput.imageCount) || 0),
      ...(sanitizedPhotoEvidence ? { photoEvidence: sanitizedPhotoEvidence } : {}),
      ...(sanitizedAudienceObs ? { audienceObservationSummary: sanitizedAudienceObs } : {}),
      ...(incomingBuild.executionEngineVersion
        ? { executionEngineVersion: incomingBuild.executionEngineVersion }
        : {}),
      ...(incomingBuild.evidenceContractVersion
        ? { evidenceContractVersion: incomingBuild.evidenceContractVersion }
        : {}),
      ...(incomingBuild.buildFingerprint
        ? { buildFingerprint: incomingBuild.buildFingerprint }
        : {}),
      ...(incomingBuild.buildCommit ? { buildCommit: incomingBuild.buildCommit } : {}),
      missing: Array.isArray(reportInput.missing)
        ? reportInput.missing.map(String).slice(0, 30)
        : [],
      fields: Array.isArray(reportInput.fields) ? reportInput.fields.slice(0, 30) : [],
      advanced: Boolean(reportInput.advanced),
      selectedGroups: incomingSelectedGroups.map(String).slice(0, 20),
      groupOutcomes: incomingGroupOutcomes.slice(0, 20).map((item) => {
        const value = item && typeof item === 'object' ? (item as Record<string, unknown>) : {}
        const expected = typeof value.expected === 'string' ? value.expected : ''
        const targetKey = canonicalGroupTarget(expected)
        const hasId = targetKey.startsWith('id:')
        const observedName = typeof value.observedName === 'string' ? value.observedName : ''
        return {
          // Keep the complete identity when the display label would cut through the URL.
          expected:
            hasId && expected.length > 240
              ? 'https://www.facebook.com/groups/' + targetKey.slice(3)
              : expected,
          expectedGroupId: typeof value.expectedGroupId === 'string' ? value.expectedGroupId : '',
          observedGroupId: typeof value.observedGroupId === 'string' ? value.observedGroupId : '',
          status: String(value.status || '').slice(0, 32),
          identityMatched: value.identityMatched === true,
          identityMethod: groupOutcomeIdentityMethod(value),
          availability: String(value.availability || '').slice(0, 32),
          observedName: hasId ? observedName.slice(0, 240) : observedName,
          permission: String(value.permission || '').slice(0, 24),
          failureReason: String(value.failureReason || '').slice(0, 64),
          durationMs:
            typeof value.durationMs === 'number' && Number.isSafeInteger(value.durationMs)
              ? Math.max(0, Math.min(600000, value.durationMs))
              : null,
          scrollOperations:
            typeof value.scrollOperations === 'number' &&
            Number.isSafeInteger(value.scrollOperations)
              ? Math.max(0, Math.min(90, value.scrollOperations))
              : null,
        }
      }),
      missingGroups: incomingMissingGroups.map(String).slice(0, 20),
      groupsExpected,
      groupsConfirmed,
      groupsUnavailable: (Array.isArray(reportInput.groupsUnavailable)
        ? reportInput.groupsUnavailable
        : incomingMissingGroups
      )
        .map(String)
        .slice(0, 20),
      flowIssues: incomingFlowIssues.map((value) => String(value).slice(0, 240)).slice(0, 10),
      published: Boolean(reportInput.published),
      publishAttempted: Boolean(reportInput.publishAttempted) || publicationMayExist(job),
      ...(reportInput.clickDispatched === true ? { clickDispatched: true } : {}),
      ...(reportInput.publishNotClicked === true ? { publishNotClicked: true } : {}),
      ...(typeof reportInput.confirmationStatus === 'string' && reportInput.confirmationStatus
        ? { confirmationStatus: String(reportInput.confirmationStatus).slice(0, 48) }
        : {}),
      ...(typeof reportInput.listingState === 'string' &&
      ['active', 'under_review', 'submitted', 'uncertain'].includes(reportInput.listingState)
        ? { listingState: reportInput.listingState }
        : {}),
      ...(typeof reportInput.externalListingId === 'string' && reportInput.externalListingId
        ? { externalListingId: String(reportInput.externalListingId).slice(0, 200) }
        : {}),
      ...(typeof reportInput.externalConfirmationOrigin === 'string' &&
      ['content_dom_correlated', 'background_tab_verified', 'legacy_url'].includes(
        reportInput.externalConfirmationOrigin,
      )
        ? { externalConfirmationOrigin: reportInput.externalConfirmationOrigin }
        : {}),
      ...(Array.isArray(reportInput.matchedListingAttributes) &&
      reportInput.matchedListingAttributes.length
        ? {
            matchedListingAttributes: reportInput.matchedListingAttributes
              .map((item) => String(item || '').slice(0, 24))
              .filter(Boolean)
              .slice(0, 8),
          }
        : {}),
      publishGate: sanitizePublishGate(reportInput.publishGate),
      executionStage:
        typeof reportInput.executionStage === 'string' &&
        /^[a-z0-9_-]{1,40}$/.test(reportInput.executionStage.trim())
          ? reportInput.executionStage.trim()
          : extractLastObservedStage(diagnostics, ''),
      terminalStage:
        typeof reportInput.terminalStage === 'string' &&
        /^[a-z0-9_-]{1,40}$/.test(reportInput.terminalStage.trim())
          ? reportInput.terminalStage.trim()
          : reportInput.published === true
            ? 'published'
            : Boolean(reportInput.publishAttempted) && reportInput.publishNotClicked !== true
              ? 'publication_uncertain'
              : extractLastObservedStage(diagnostics, ''),
      layoutDriftSuspected: Boolean(reportInput.layoutDriftSuspected),
      notFoundFields: incomingNotFoundFields,
      selectorConfigVersion: String(
        reportInput.selectorConfigVersion || selectorHealth.configVersion || '',
      ).slice(0, 50),
      pageLocale: String(reportInput.pageLocale || selectorHealth.pageLocale || '').slice(0, 20),
      selectorHealth,
      diagnostics,
      fieldDiagnostics: sanitizeFieldDiagnostics(reportInput.fieldDiagnostics),
      fillQuality: sanitizeFillQuality(reportInput.fillQuality),
      fieldTimings: sanitizeFieldTimings(reportInput.fieldTimings),
      ...(incomingGroupOutcomes.length === 0 &&
      (groupsExpected > 0 || incomingSelectedGroups.length > 0 || incomingMissingGroups.length > 0)
        ? { groupOutcomesMissing: true }
        : {}),
      accountAutomationPaused: false,
      ...(latePublished ? { lateConfirmation: true } : {}),
    }
    const registeredGroups = marketplaceGroups(auth.organizationId)
    const applySelectorAndGroupTelemetry = () => {
      if (
        selectorHealth.criticalTotal > 0 ||
        selectorHealth.missingFields.length > 0 ||
        selectorHealth.configVersion
      )
        recordSelectorHealth(db, auth.organizationId, job.accountId, job.id, selectorHealth)
      let circuit: { reason: string } | undefined
      if (report.layoutDriftSuspected && selectorHealth.severe && !draftValidationCmd) {
        circuit = openSelectorCircuitBreaker(
          db,
          auth.organizationId,
          job.accountId,
          job.id,
          report.notFoundFields,
          report.selectorConfigVersion,
        )
        report.accountAutomationPaused = true
        recordJobEvent(auth.organizationId, job.id, 'selector_circuit_breaker_opened', null, {
          missingFields: report.notFoundFields,
          selectorConfigVersion: report.selectorConfigVersion,
          buildFingerprint: incomingBuild.buildFingerprint || '',
          pageLocale: report.pageLocale,
          scope: 'account',
        })
      }
      for (const target of latePublished ? [] : report.selectedGroups) {
        const parsed = parseGroupTarget(target),
          group = registeredGroups.find(
            (item) =>
              (parsed.groupKey && item.groupKey === parsed.groupKey) ||
              item.name.toLocaleLowerCase('pt-BR') === parsed.name.toLocaleLowerCase('pt-BR'),
          )
        if (group)
          db.prepare(
            'UPDATE marketplace_groups SET success_count=success_count+1,last_found_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP WHERE id=? AND organization_id=?',
          ).run(group.id, auth.organizationId)
      }
      const unobservableTargets = new Set(
        report.groupOutcomes
          .filter((item) => item.status === 'identity_unobservable')
          .map((item) => canonicalGroupTarget(item.expected))
          .filter(Boolean),
      )
      for (const target of latePublished ? [] : report.missingGroups) {
        // Do not penalize catalog failure_count when the group WAS visually present and only DOM ID
        // could not be observed (not proven absent or unavailable).
        if (unobservableTargets.has(canonicalGroupTarget(target))) continue
        const parsed = parseGroupTarget(target),
          group = registeredGroups.find(
            (item) =>
              (parsed.groupKey && item.groupKey === parsed.groupKey) ||
              item.name.toLocaleLowerCase('pt-BR') === parsed.name.toLocaleLowerCase('pt-BR'),
          )
        if (group)
          db.prepare(
            'UPDATE marketplace_groups SET failure_count=failure_count+1,updated_at=CURRENT_TIMESTAMP WHERE id=? AND organization_id=?',
          ).run(group.id, auth.organizationId)
      }
      return circuit
    }

    // Controlled post-update draft validation completion (NEVER publishes, NEVER falls through to completed).
    if (draftValidationCmd) {
      const unexpectedPublishInValidation = Boolean(
        report.published ||
        report.publishAttempted ||
        report.clickDispatched ||
        b.unexpectedPublishSignal === true ||
        isPublicationResultUrl(incomingResultUrl) ||
        fullHistoryPublicationMayExist(db, auth.organizationId, job.id, job),
      )
      if (unexpectedPublishInValidation) {
        return fenceUnexpectedValidationPublish(
          draftValidationCmd.commandUid,
          {
            ...report,
            resultUrl: incomingResultUrl || undefined,
            unexpectedPublishSignal:
              b.unexpectedPublishSignal === true || isPublicationResultUrl(incomingResultUrl),
            unexpectedPublishDuringValidation: true,
            publishAttempted: Boolean(
              report.publishAttempted ||
              report.published ||
              b.unexpectedPublishSignal === true ||
              isPublicationResultUrl(incomingResultUrl),
            ),
            publishPhase: 'unexpected_during_draft_validation',
          },
          true,
        )
      }
      const expectedPhotoCount = resolveExpectedJobPhotoCount(
        db,
        auth.organizationId,
        job.id,
        job.vehicleId,
        draftValidationCmd.commandUid,
      )
      const pendingVal = readPendingValidationRecord(
        db,
        auth.organizationId,
        draftValidationCmd.commandUid,
      )
      const executedSelectorVersion = sanitizeVersionToken(b.selectorConfigVersion)
      const audienceSnapshot = readCommandAudienceSnapshot(
        db,
        auth.organizationId,
        job.id,
        draftValidationCmd.commandUid,
      )
      const authorizedGroupTargets = Array.isArray(audienceSnapshot.authorizedGroupTargets)
        ? audienceSnapshot.authorizedGroupTargets.map(String).slice(0, 20)
        : []
      const verdict = evaluateDraftValidationReport(
        {
          ...report,
          selectorConfigVersion: executedSelectorVersion,
          resultUrl: incomingResultUrl,
          diagnostics,
        },
        selectorHealth,
        { ...validationInput, groupOutcomes: report.groupOutcomes },
        {
          expectedPhotoCount,
          vehicleType: job.vehicleType,
          expectedSelectorVersion: draftValidationCmd.selectorConfigVersion,
          previousSelectorVersion: pendingVal?.previousSelectorVersion || null,
          workerSelectorConfigVersion:
            typeof b.workerSelectorConfigVersion === 'string'
              ? b.workerSelectorConfigVersion
              : null,
          expectedBuildFingerprint: pendingVal?.buildFingerprint || null,
          workerBuildFingerprint:
            typeof b.workerBuildFingerprint === 'string' ? b.workerBuildFingerprint : null,
          allowRelevantBuildUpgrade: pendingVal?.allowRelevantBuildUpgrade === true,
          resultUrl: incomingResultUrl,
          unexpectedPublishSignal: b.unexpectedPublishSignal === true,
          diagnostics,
          commandPurpose: 'draft_validation',
          jobId: job.id,
          commandUid: draftValidationCmd.commandUid,
          documentId: draftValidationCmd.documentId,
          authorizedGroupTargets,
          marketplaceOnlyAuthorized:
            audienceSnapshot.audiencePlanSource === 'marketplace_only' &&
            Array.isArray(audienceSnapshot.authorizedGroupTargets) &&
            authorizedGroupTargets.length === 0,
        },
      )
      const preValidationStatus =
        job.recoveryState === 'validating_pending' ? 'pending' : 'awaiting_confirmation'
      const draftTerminalStage = report.terminalStage || report.executionStage
      let outcome: ReturnType<typeof completeDraftValidationInTx>
      db.exec('BEGIN IMMEDIATE')
      let inTx = true
      try {
        if (typeof audienceSnapshot.audienceTargetKey === 'string') {
          const livePlan = readJobAudiencePlan(db, auth.organizationId, job.accountId, job.id)
          if (livePlan.restriction || livePlan.targetKey !== audienceSnapshot.audienceTargetKey) {
            verdict.passed = false
            verdict.audienceOnlyFailure = false
            verdict.groupsSelectionConfirmed = false
            verdict.failureDomain = 'audience_availability'
            verdict.failureReason =
              'O plano de audiência mudou ou ganhou uma restrição durante a validação.'
          }
        }
        if (
          selectorHealth.criticalTotal > 0 ||
          selectorHealth.missingFields.length > 0 ||
          selectorHealth.configVersion
        )
          recordSelectorHealth(db, auth.organizationId, job.accountId, job.id, selectorHealth)
        outcome = completeDraftValidationInTx(db, {
          organizationId: auth.organizationId,
          accountId: job.accountId,
          jobId: job.id,
          commandUid: draftValidationCmd.commandUid,
          leaseToken: incomingLeaseToken,
          loadedSelectorVersion: executedSelectorVersion,
          extensionVersion: String(b.extensionVersion || '').slice(0, 30),
          verdict,
          report: {
            ...report,
            extensionVersion: String(b.extensionVersion || '').slice(0, 30),
            selectorConfigVersion: executedSelectorVersion,
            draftValidation: verdict,
            audiencePlan: {
              source: audienceSnapshot.audiencePlanSource,
              targetKey: audienceSnapshot.audienceTargetKey,
              requiredCount: authorizedGroupTargets.length,
            },
            executionIdentity: {
              commandUid: draftValidationCmd.commandUid,
              jobId: job.id,
              accountId: job.accountId,
              documentId: draftValidationCmd.documentId,
              policyRevision: draftValidationCmd.policyRevision,
              commandPurpose: 'draft_validation',
              ...(typeof b.instanceId === 'string' && b.instanceId
                ? { instanceId: b.instanceId.slice(0, 100) }
                : {}),
              ...(Number.isSafeInteger(Number(b.tabId)) ? { tabId: Number(b.tabId) } : {}),
            },
          },
          preValidationStatus,
          expectedPolicyRevision: draftValidationCmd.policyRevision,
          publicationDuplicateRisk,
          recordJobEvent,
        })
        if (!outcome.aborted && verdict.groupsStageRecognized)
          recordProfileAudienceOutcomes(
            db,
            auth.organizationId,
            job.accountId,
            authorizedGroupTargets,
            report.groupOutcomes,
          )
        completeExecutionCommand(
          db,
          auth.organizationId,
          job.id,
          incomingLeaseToken,
          outcome.aborted ? 'fenced' : outcome.passed ? 'completed' : 'error',
          outcome.aborted
            ? 'draft_validation_aborted'
            : outcome.passed
              ? 'draft_validation_passed'
              : 'draft_validation_failed',
          draftTerminalStage,
        )
        recordOrchestratorDecision(db, {
          organizationId: auth.organizationId,
          accountId: job.accountId,
          jobId: job.id,
          commandUid: draftValidationCmd.commandUid,
          decision: outcome.aborted
            ? 'selector_recovery_aborted'
            : outcome.passed
              ? 'selector_recovery_passed'
              : 'selector_recovery_failed',
          reason: outcome.summary,
          details: {
            loadedSelectorVersion: executedSelectorVersion,
            authorizedSelectorVersion: draftValidationCmd.selectorConfigVersion,
            expectedPhotoCount,
            fieldsConfirmed: verdict.fieldsConfirmed,
            fieldsTotal: verdict.fieldsTotal,
            locationOk: verdict.locationOk,
            photosOk: verdict.photosOk,
            groupsStageRecognized: verdict.groupsStageRecognized,
            groupsSelectionConfirmed: verdict.groupsSelectionConfirmed,
            failureDomain: verdict.failureDomain,
            circuitBreakerClosed: outcome.circuitBreakerClosed,
            recoveredJobIds: outcome.recoveredJobIds,
            aborted: Boolean(outcome.aborted),
            failureReason: verdict.failureReason || null,
          },
        })
        db.exec('COMMIT')
        inTx = false
      } catch (txError) {
        if (inTx) {
          try {
            db.exec('ROLLBACK')
          } catch {
            /* ignore rollback failure */
          }
        }
        throw txError
      }
      return send(res, 200, {
        ok: true,
        status: outcome.nextJobStatus,
        draftValidation: {
          passed: outcome.passed,
          aborted: Boolean(outcome.aborted),
          recoveredJobIds: outcome.recoveredJobIds,
          circuitBreakerClosed: outcome.circuitBreakerClosed,
          fieldsConfirmed: verdict.fieldsConfirmed,
          fieldsTotal: verdict.fieldsTotal,
          locationOk: verdict.locationOk,
          optionsOk: verdict.optionsOk,
          dependenciesOk: verdict.dependenciesOk,
          photosOk: verdict.photosOk,
          nativeFormValid: verdict.nativeFormValid,
          groupsStageRecognized: verdict.groupsStageRecognized,
          groupsSelectionConfirmed: verdict.groupsSelectionConfirmed,
          failureDomain: verdict.failureDomain || null,
          terminalStage: draftTerminalStage || null,
          failureReason: verdict.failureReason || null,
        },
      })
    }

    // Server-side verification against false or insufficient external confirmation (P0.1 + final contract):
    // Absence of an uncertainty flag is NEVER positive proof of publication.
    // Validates coherence across attempt/click, confirmation status, listing state, external listing ID
    // and confirmation origin while preserving compatibility with historical/legacy callers.
    if (report.published) {
      const reportRecord = report as Record<string, unknown>
      const incomingConfStatus = String(reportRecord.confirmationStatus || '').trim()
      const incomingListingState = String(reportRecord.listingState || '').trim()
      const rawResultUrl = String(b.resultUrl || '').trim()
      const incomingCanonical = canonicalMarketplaceListing(rawResultUrl)
      const reportedExternalId = String(reportRecord.externalListingId || '').trim()
      const resolvedExternalId = incomingCanonical.externalListingId || reportedExternalId
      const isGenericUrl =
        /^https:\/\/(?:www\.)?facebook\.com\/marketplace\/you\/(?:selling|dashboard)(?:\/|$|\?)/.test(
          rawResultUrl,
        )
      const isInvalidNonListingUrl = Boolean(
        rawResultUrl && !incomingCanonical.externalListingId && !isGenericUrl,
      )
      const positiveConfirmationStatuses = new Set([
        'confirmed_listing_url',
        'confirmed_correlated_selling_list',
        'confirmed_under_review',
        'confirmed_published_dom',
      ])
      const hasPositiveStatus = positiveConfirmationStatuses.has(incomingConfStatus)
      const explicitUncertainStatus =
        incomingConfStatus.startsWith('uncertain_') ||
        incomingConfStatus === 'navigation_without_click'
      const hasModernBuild = Boolean(
        incomingBuild.evidenceContractVersion || incomingBuild.buildFingerprint,
      )
      const hasModernProtocol = Boolean(
        hasModernBuild || (typeof b.commandUid === 'string' && b.commandUid.trim()),
      )
      const hasClickOrAttemptEvidence = Boolean(
        reportRecord.clickDispatched === true ||
        diagnostics.some((d) => d.code === 'publish_click_dispatched') ||
        job.publishAttemptAt ||
        latePublished,
      )

      let falseConfirmReason = ''
      let overrideConfirmationStatus = ''
      if (reportRecord.publishNotClicked === true || b.publishAttempted === false) {
        falseConfirmReason =
          'Contradição entre tentativa de publicação e confirmação reportada; resultado preservado como incerto.'
        overrideConfirmationStatus = 'uncertain_contradictory_attempt'
      } else if (b.clickDispatched === false) {
        falseConfirmReason =
          'Confirmação reportada com clickDispatched=false; resultado preservado como incerto.'
        overrideConfirmationStatus = 'uncertain_click_not_dispatched'
      } else if (explicitUncertainStatus || incomingListingState === 'uncertain') {
        falseConfirmReason =
          'Confirmação externa insuficiente: resultado preservado como incerto para reconciliação.'
        if (!explicitUncertainStatus) {
          overrideConfirmationStatus = 'uncertain_contradictory_state'
        }
      } else if (incomingConfStatus === 'confirmed_listing_url_navigation') {
        falseConfirmReason =
          'Navegação para URL de anúncio sem correlação positiva do conteúdo não comprova publicação; resultado preservado como incerto.'
        overrideConfirmationStatus = 'uncertain_uncorrelated_navigation'
      } else if (
        incomingCanonical.externalListingId &&
        reportedExternalId &&
        incomingCanonical.externalListingId !== reportedExternalId
      ) {
        falseConfirmReason = `Identificador externo conflitante (${reportedExternalId} vs ${incomingCanonical.externalListingId}); confirmação recusada.`
        overrideConfirmationStatus = 'uncertain_conflicting_listing_id'
      } else if (isInvalidNonListingUrl) {
        falseConfirmReason =
          'URL de resultado não corresponde a um anúncio válido do Facebook Marketplace; confirmação recusada.'
        overrideConfirmationStatus = 'uncertain_invalid_result_url'
      } else if (isGenericUrl && (!resolvedExternalId || !hasPositiveStatus)) {
        falseConfirmReason =
          'Navegação genérica no Marketplace sem identificação correlacionada do anúncio específico; confirmação automática recusada.'
        overrideConfirmationStatus = 'uncertain_generic_navigation'
      } else if (
        incomingConfStatus === 'confirmed_under_review' &&
        incomingListingState === 'active'
      ) {
        falseConfirmReason =
          'Contradição entre confirmação em análise (under_review) e estado externo active; resultado preservado como incerto.'
        overrideConfirmationStatus = 'uncertain_contradictory_state'
      } else if (
        ['confirmed_listing_url', 'confirmed_correlated_selling_list'].includes(
          incomingConfStatus,
        ) &&
        !resolvedExternalId
      ) {
        falseConfirmReason =
          'Confirmação de anúncio por URL/lista sem externalListingId verificável; resultado preservado como incerto.'
        overrideConfirmationStatus = 'uncertain_missing_listing_id'
      } else if (hasModernBuild && (!hasClickOrAttemptEvidence || !hasPositiveStatus)) {
        falseConfirmReason = !hasClickOrAttemptEvidence
          ? 'Execução moderna reportou publicação sem evidência de tentativa/clique; resultado preservado como incerto.'
          : 'Ausência de evidência externa positiva suficiente (confirmationStatus válido obrigatório nas execuções modernas); resultado preservado como incerto.'
        overrideConfirmationStatus = 'uncertain_insufficient_evidence'
      } else if (hasModernProtocol && !resolvedExternalId && !hasPositiveStatus) {
        falseConfirmReason =
          'Resultado reportado como publicado sem URL/identificador de anúncio nem confirmação externa positiva; resultado preservado como incerto.'
        overrideConfirmationStatus = 'uncertain_insufficient_evidence'
      } else if (resolvedExternalId) {
        const ownerRow = db
          .prepare(
            `SELECT publication_job_id jobId FROM publication_listing_ledger
             WHERE organization_id=? AND platform='facebook_marketplace' AND external_listing_id=?`,
          )
          .get(auth.organizationId, resolvedExternalId) as { jobId: number } | undefined
        if (ownerRow && ownerRow.jobId !== job.id) {
          falseConfirmReason = `URL do anúncio (${resolvedExternalId}) já pertence ao trabalho #${ownerRow.jobId}; confirmação recusada para reconciliação.`
          overrideConfirmationStatus = 'unrelated_listing_rejected'
        }
      }

      if (falseConfirmReason) {
        report.published = false
        report.publishAttempted = true
        reportRecord.publishPhase = 'result_unknown'
        reportRecord.listingState = 'uncertain'
        if (overrideConfirmationStatus) {
          reportRecord.confirmationStatus = overrideConfirmationStatus
        }
        report.terminalStage = 'publication_uncertain'
        if (!report.flowIssues.includes(falseConfirmReason)) {
          report.flowIssues = [...report.flowIssues, falseConfirmReason].slice(0, 10)
        }
      }
    }

    if (report.published) {
      const vehicleId = (
        db
          .prepare(
            'SELECT vehicle_id vehicleId FROM publication_jobs WHERE id=? AND organization_id=?',
          )
          .get(job.id, auth.organizationId) as { vehicleId: number }
      ).vehicleId
      let selectorCircuit: { reason: string } | undefined
      db.exec('BEGIN IMMEDIATE')
      let inTx = true
      try {
        selectorCircuit = applySelectorAndGroupTelemetry()
        db.prepare(
          `UPDATE publication_jobs
           SET status='completed',publish_attempt_at=NULL,fill_report=?,extension_version=?,selector_config_version=?,
               execution_engine_version=CASE WHEN ?!='' THEN ? ELSE execution_engine_version END,
               evidence_contract_version=CASE WHEN ?!='' THEN ? ELSE evidence_contract_version END,
               build_fingerprint=CASE WHEN ?!='' THEN ? ELSE build_fingerprint END,
               result_url=?,error_code=NULL,filled_at=CURRENT_TIMESTAMP,
               last_lease_token=COALESCE(lease_token,last_lease_token),lease_token=NULL,lease_owner=NULL,lease_expires_at=NULL,
               execution_stage='',execution_stage_updated_at=NULL,updated_at=CURRENT_TIMESTAMP
           WHERE id=? AND organization_id=?`,
        ).run(
          JSON.stringify(report),
          String(b.extensionVersion || '').slice(0, 30),
          report.selectorConfigVersion,
          incomingBuild.executionEngineVersion || '',
          incomingBuild.executionEngineVersion || '',
          incomingBuild.evidenceContractVersion || '',
          incomingBuild.evidenceContractVersion || '',
          incomingBuild.buildFingerprint || '',
          incomingBuild.buildFingerprint || '',
          String(b.resultUrl || '').slice(0, 500),
          job.id,
          auth.organizationId,
        )
        refreshVehiclePublicationStatus(vehicleId, auth.organizationId)
        const listing = recordConfirmedListing(db, {
          organizationId: auth.organizationId,
          vehicleId,
          publicationJobId: job.id,
          socialAccountId: job.accountId,
          resultUrl: b.resultUrl,
        })
        if (report.selectedGroups.length) {
          recordGroupConfirmedPublications(
            db,
            auth.organizationId,
            job.id,
            vehicleId,
            job.accountId,
            report.selectedGroups,
          )
        }
        recordJobEvent(
          auth.organizationId,
          job.id,
          latePublished ? 'late_publish_confirmed' : 'auto_published',
          null,
          {
            resultUrl: String(b.resultUrl || '').slice(0, 500),
            externalListingId: listing.externalListingId,
            canonicalUrl: listing.canonicalUrl,
            selectedGroups: report.selectedGroups.length,
            extensionVersion: String(b.extensionVersion || '').slice(0, 30),
          },
        )
        recordJobEvent(auth.organizationId, job.id, 'publication_result_persisted', null, {
          accountId: job.accountId,
          status: 'completed',
          published: true,
          publishAttempted: true,
          stage: 'published',
          externalListingId: listing.externalListingId,
          canonicalUrl: listing.canonicalUrl,
          ...(typeof b.commandUid === 'string' && b.commandUid ? { commandUid: b.commandUid } : {}),
          ...(incomingBuild.buildFingerprint
            ? { buildFingerprint: incomingBuild.buildFingerprint }
            : {}),
        })
        completeExecutionCommand(
          db,
          auth.organizationId,
          job.id,
          incomingLeaseToken,
          'completed',
          latePublished ? 'late_publish_confirmed' : 'published',
          'published',
        )
        releaseCampaignReservationsForJobInTx(db, auth.organizationId, job.id, 'completed', {
          selectedGroups: report.selectedGroups,
          reason: latePublished ? 'late_publish_confirmed' : 'published',
        })
        if (latePublished)
          recordOrchestratorDecision(db, {
            organizationId: auth.organizationId,
            accountId: job.accountId,
            jobId: job.id,
            decision: 'reconciled_confirmed',
            reason: `Publicação tardia do trabalho #${job.id} reconciliada automaticamente com evidência confiável.`,
            details: {
              externalListingId: listing.externalListingId,
              canonicalUrl: listing.canonicalUrl,
            },
          })
        db.exec('COMMIT')
        inTx = false
      } catch (txError) {
        if (inTx) {
          try {
            db.exec('ROLLBACK')
          } catch {
            /* ignore rollback failure */
          }
        }
        throw txError
      }
      if (report.layoutDriftSuspected) {
        void sendCriticalAlert(
          {
            jobId: job.id,
            accountLabel: job.accountLabel,
            type: 'layout_drift_suspected',
            message: selectorCircuit
              ? `Possível mudança de layout do Facebook: campos não localizados (${report.notFoundFields.join(', ') || 'diversos'}). A automação deste perfil foi pausada para impedir novas tentativas até revisão.`
              : `Possível mudança de layout do Facebook: campos não localizados (${report.notFoundFields.join(', ') || 'diversos'}). Verifique se o formulário do Marketplace mudou antes de repetir automaticamente.`,
            details: {
              notFoundFields: report.notFoundFields,
              selectorConfigVersion: report.selectorConfigVersion,
              pageLocale: report.pageLocale,
              accountAutomationPaused: Boolean(selectorCircuit),
            },
          },
          getAlertCredentials(db, auth.organizationId),
        )
      }
      return send(res, 200, { ok: true, status: 'completed' })
    }

    let selectorCircuit: { reason: string } | undefined
    let reviewKind: ReturnType<typeof publicationReviewKind>
    db.exec('BEGIN IMMEDIATE')
    let inTx = true
    try {
      selectorCircuit = applySelectorAndGroupTelemetry()
      db.prepare(
        `UPDATE publication_jobs
         SET status='awaiting_confirmation',fill_report=?,extension_version=?,selector_config_version=?,
             execution_engine_version=CASE WHEN ?!='' THEN ? ELSE execution_engine_version END,
             evidence_contract_version=CASE WHEN ?!='' THEN ? ELSE evidence_contract_version END,
             build_fingerprint=CASE WHEN ?!='' THEN ? ELSE build_fingerprint END,
             error_code=NULL,filled_at=CURRENT_TIMESTAMP,
             last_lease_token=COALESCE(lease_token,last_lease_token),lease_token=NULL,lease_owner=NULL,lease_expires_at=NULL,
             execution_stage='',execution_stage_updated_at=NULL,updated_at=CURRENT_TIMESTAMP
         WHERE id=? AND organization_id=?`,
      ).run(
        JSON.stringify(report),
        String(b.extensionVersion || '').slice(0, 30),
        report.selectorConfigVersion,
        incomingBuild.executionEngineVersion || '',
        incomingBuild.executionEngineVersion || '',
        incomingBuild.evidenceContractVersion || '',
        incomingBuild.evidenceContractVersion || '',
        incomingBuild.buildFingerprint || '',
        incomingBuild.buildFingerprint || '',
        job.id,
        auth.organizationId,
      )
      if (soldInterrupted)
        db.prepare(
          'UPDATE publication_jobs SET lease_token=? WHERE id=? AND organization_id=?',
        ).run(job.leaseToken!, job.id, auth.organizationId)
      reviewKind = publicationReviewKind({
        status: 'awaiting_confirmation',
        publishAttemptAt: job.publishAttemptAt,
        fillReport: report,
      })
      recordJobEvent(auth.organizationId, job.id, 'filled_waiting_confirmation', null, {
        reviewKind,
        filledCount: report.filledCount,
        totalCount: report.totalCount,
        imageCount: report.imageCount,
        advanced: report.advanced,
        publishAttempted: report.publishAttempted,
        missing: report.missing,
        missingGroups: report.missingGroups,
        flowIssues: report.flowIssues,
        extensionVersion: String(b.extensionVersion || '').slice(0, 30),
        leaseToken: incomingLeaseToken,
        ...(typeof b.commandUid === 'string' && b.commandUid ? { commandUid: b.commandUid } : {}),
        ...(incomingResultUrl ? { resultUrl: incomingResultUrl } : {}),
      })
      const waitingTerminalStage =
        report.terminalStage ||
        (report.publishAttempted
          ? 'publication_uncertain'
          : report.advanced
            ? 'selecting_groups'
            : report.executionStage || '')
      if (report.publishAttempted || report.publishNotClicked === true || report.publishGate) {
        recordJobEvent(auth.organizationId, job.id, 'publication_result_persisted', null, {
          accountId: job.accountId,
          status: 'awaiting_confirmation',
          reviewKind,
          published: false,
          publishAttempted: report.publishAttempted,
          stage: waitingTerminalStage,
          ...(typeof b.commandUid === 'string' && b.commandUid ? { commandUid: b.commandUid } : {}),
          ...(incomingBuild.buildFingerprint
            ? { buildFingerprint: incomingBuild.buildFingerprint }
            : {}),
        })
      }
      completeExecutionCommand(
        db,
        auth.organizationId,
        job.id,
        incomingLeaseToken,
        'awaiting_confirmation',
        reviewKind || 'awaiting_confirmation',
        waitingTerminalStage,
      )
      releaseCampaignReservationsForJobInTx(
        db,
        auth.organizationId,
        job.id,
        report.publishAttempted ? 'fenced' : 'awaiting_confirmation',
        { reason: reviewKind || 'awaiting_confirmation' },
      )
      db.exec('COMMIT')
      inTx = false
    } catch (txError) {
      if (inTx) {
        try {
          db.exec('ROLLBACK')
        } catch {
          /* ignore rollback failure */
        }
      }
      throw txError
    }
    if (report.layoutDriftSuspected) {
      void sendCriticalAlert(
        {
          jobId: job.id,
          accountLabel: job.accountLabel,
          type: 'layout_drift_suspected',
          message: selectorCircuit
            ? `Possível mudança de layout do Facebook: campos não localizados (${report.notFoundFields.join(', ') || 'diversos'}). A automação deste perfil foi pausada para impedir novas tentativas até revisão.`
            : `Possível mudança de layout do Facebook: campos não localizados (${report.notFoundFields.join(', ') || 'diversos'}). Verifique se o formulário do Marketplace mudou antes de repetir automaticamente.`,
          details: {
            notFoundFields: report.notFoundFields,
            selectorConfigVersion: report.selectorConfigVersion,
            pageLocale: report.pageLocale,
            accountAutomationPaused: Boolean(selectorCircuit),
          },
        },
        getAlertCredentials(db, auth.organizationId),
      )
    }
    return send(res, 200, { ok: true, status: 'awaiting_confirmation', reviewKind })
  }
}
