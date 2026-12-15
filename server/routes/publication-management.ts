import { randomInt } from 'node:crypto'
import { publicationMayExist } from '../services/publication-evidence.ts'
import { openResultConflict } from '../services/result-conflicts.ts'
import { organizationScheduleHistory } from '../services/schedule-history.ts'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { DatabaseSync } from 'node:sqlite'
import { centralManaged } from '../services/autonomy-guard.ts'
import { readJobAudiencePlan } from '../services/audience-plan.ts'
import { calculateOptimalSchedule } from '../services/smart-scheduler.ts'
import { profileCapacity } from '../services/profile-capacity.ts'
import { findBestAccountForVehicle } from '../modules/accounts.ts'
import { publicationReadinessIssues } from '../services/publication-policy.ts'
import { markListingRemoved, recordConfirmedListing } from '../services/publication-ledger.ts'
import {
  calculateListingHash,
  listingSnapshotForVehicle,
  reserveListingHash,
  releaseUnpublishedHash,
  DuplicateListingHashError,
} from '../services/duplicate-checker.ts'
import { releaseCampaignReservationsForJobInTx } from '../services/campaign-distribution.ts'

type AuthContext = { userId: number; organizationId: number }
type Dependencies = {
  db: DatabaseSync
  send: (res: ServerResponse, status: number, data: unknown) => void
  jsonBody: (req: IncomingMessage) => Promise<unknown>
  userById: (id: number) => unknown
  canWriteVehicle: (vehicleId: number, auth: AuthContext) => boolean
  canManageJobs: (ids: number[], auth: AuthContext) => boolean
  jobsIncludeSoldVehicle: (ids: number[], organizationId: number) => boolean
  allowedExtensionAccount: (accountId: number, auth: AuthContext) => unknown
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
}

const manualPublicationTransitions: Record<string, ReadonlySet<string>> = {
  pending: new Set(['canceled']),
  error: new Set(['pending', 'canceled']),
  awaiting_confirmation: new Set(['pending', 'completed', 'canceled']),
  completed: new Set(['removed']),
  filling: new Set(),
  canceled: new Set(),
  removed: new Set(),
}

export function isPublicationManagementRoute(req: IncomingMessage, url: URL) {
  if (req.method === 'POST' && url.pathname === '/api/publications') return true
  if (
    req.method === 'PATCH' &&
    [
      '/api/publications/extension-visibility',
      '/api/publications/queue-state',
      '/api/publications/reassign',
      '/api/publications/reprocess-batch',
      '/api/publications/schedule-batch',
    ].includes(url.pathname)
  )
    return true
  if (req.method !== 'PATCH') return false
  return (
    /^\/api\/publications\/\d+$/.test(url.pathname) ||
    /^\/api\/publications\/\d+\/(?:priority|schedule)$/.test(url.pathname)
  )
}

export async function handlePublicationManagementRoute(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  auth: AuthContext,
  dependencies: Dependencies,
): Promise<void> {
  const {
    db,
    send,
    jsonBody,
    userById,
    canWriteVehicle,
    canManageJobs,
    jobsIncludeSoldVehicle,
    allowedExtensionAccount,
    publicationDuplicateRisk,
    recordJobEvent,
    refreshVehiclePublicationStatus,
  } = dependencies
  if (req.method === 'POST' && url.pathname === '/api/publications') {
    const b = (await jsonBody(req)) as Record<string, unknown>
    if (b.audienceMode !== undefined && b.audienceMode !== 'marketplace_only')
      return send(res, 400, { error: 'Modo de audiência desconhecido.' })
    const marketplaceOnly = b.audienceMode === 'marketplace_only'
    if (marketplaceOnly && !centralManaged(db, auth.organizationId))
      return send(res, 409, { error: 'O plano por trabalho exige gerenciamento central.' })
    const vehicle = db
      .prepare(
        `SELECT id,year,make,model,price,km,location,description,status,sold_at soldAt,vehicle_type vehicleType,
        transmission,fuel_type fuelType,body_type bodyType,exterior_color exteriorColor,interior_color interiorColor,vehicle_condition condition
        FROM vehicles WHERE id=? AND organization_id=?`,
      )
      .get(Number(b.vehicleId), auth.organizationId) as
      | {
          id: number
          year: number
          make: string
          model: string
          price: number
          km: number
          status: string
          soldAt: string | null
          location: string
          description: string
          vehicleType: string
          transmission: string
          fuelType: string
          bodyType: string
          exteriorColor: string
          interiorColor: string
          condition: string
        }
      | undefined
    if (!vehicle) return send(res, 400, { error: 'Veículo inválido.' })
    const variantSeed = randomInt(1, 2_147_483_646)
    if (vehicle.status === 'Vendido' || vehicle.soldAt)
      return send(res, 409, { error: 'Veículos vendidos não podem ser publicados.' })
    if (!canWriteVehicle(vehicle.id, auth))
      return send(res, 403, { error: 'Você não pode publicar este veículo.' })
    const imageCount = (
      db
        .prepare('SELECT COUNT(*) c FROM vehicle_images WHERE vehicle_id=? AND organization_id=?')
        .get(vehicle.id, auth.organizationId) as { c: number }
    ).c
    const missing = publicationReadinessIssues(vehicle, imageCount)
    if (missing.length) {
      db.prepare(
        "UPDATE vehicles SET status='Atenção',updated_at=CURRENT_TIMESTAMP WHERE id=? AND organization_id=?",
      ).run(vehicle.id, auth.organizationId)
      return send(res, 422, { error: 'Complete os dados obrigatórios antes de publicar.', missing })
    }
    let accountId = Number(b.accountId)
    if (
      (!b.accountId || b.accountId === 'auto' || b.autoAssign === true) &&
      (!Number.isInteger(accountId) || accountId <= 0)
    ) {
      const best = findBestAccountForVehicle(db, auth.organizationId, vehicle.id)
      if (best) accountId = best.id
    }
    const selectedAccount = Number.isInteger(accountId)
      ? (db
          .prepare(
            'SELECT id,automation_paused automationPaused,automation_pause_reason automationPauseReason, automation_pause_source pauseSource FROM social_accounts WHERE id=? AND organization_id=?',
          )
          .get(accountId, auth.organizationId) as
          | {
              id: number
              automationPaused: number
              automationPauseReason?: string
              pauseSource?: string
            }
          | undefined)
      : undefined
    if (!selectedAccount)
      return send(res, 400, { error: 'Selecione o perfil do Brave que publicará este veículo.' })
    // A managed, new Marketplace-only job can supply a complete draft to a selector
    // breaker. Poll still requires validation before releasing any publish command.
    if (
      selectedAccount.automationPaused &&
      !(marketplaceOnly && selectedAccount.pauseSource === 'selector_circuit_breaker')
    )
      return send(res, 423, {
        error:
          selectedAccount.automationPauseReason ||
          'A automação deste perfil está pausada até revisão do formulário do Marketplace.',
        accountPaused: true,
      })
    if (!allowedExtensionAccount(accountId, auth))
      return send(res, 403, { error: 'Você não pode criar trabalhos para este perfil.' })
    const duplicateRisk = publicationDuplicateRisk(auth.organizationId, vehicle.id)
    if (duplicateRisk)
      return send(res, 409, { error: duplicateRisk.message, duplicate: duplicateRisk })
    const listingContent = listingSnapshotForVehicle(
      db,
      auth.organizationId,
      vehicle.id,
      variantSeed,
    )
    if (!listingContent) return send(res, 404, { error: 'Veículo não encontrado.' })
    const listingHash = calculateListingHash(listingContent)
    const settings = db
      .prepare('SELECT max_retries maxRetries FROM organization_settings WHERE organization_id=?')
      .get(auth.organizationId) as { maxRetries?: number } | undefined
    const capacity = profileCapacity(db, auth.organizationId, accountId)
    if (capacity.queuedToday >= capacity.dailyLimit)
      return send(res, 429, {
        error: 'O perfil atingiu o limite operacional de trabalhos criados hoje.',
        capacity,
      })
    const nextPriority =
      (
        db
          .prepare(
            `SELECT COALESCE(MAX(queue_priority),0)+1 value FROM publication_jobs
        WHERE organization_id=? AND social_account_id=? AND status IN ('pending','filling','error','awaiting_confirmation')`,
          )
          .get(auth.organizationId, accountId) as { value: number }
      ).value || 1
    let scheduledAt: string | null = null
    if (String(b.scheduledAt || '').trim()) {
      const timestamp = Date.parse(String(b.scheduledAt))
      if (!Number.isFinite(timestamp) || timestamp < Date.now() - 60000)
        return send(res, 400, { error: 'Selecione uma data e hora futura para o agendamento.' })
      scheduledAt = new Date(timestamp).toISOString()
    } else if (b.smartSchedule === true) {
      const existing = db
        .prepare(
          `SELECT scheduled_at scheduledAt FROM publication_jobs WHERE organization_id=? AND social_account_id=? AND scheduled_at IS NOT NULL AND datetime(scheduled_at)>CURRENT_TIMESTAMP`,
        )
        .all(auth.organizationId, accountId) as Array<{ scheduledAt: string }>
      const existingTimestamps = existing
        .map((s) => Date.parse(s.scheduledAt))
        .filter(Number.isFinite)
      const optimal = calculateOptimalSchedule({
        existingTimestamps,
        accountId,
        historicalData: organizationScheduleHistory(db, auth.organizationId),
        spacingMinutes: capacity.intervalMinutes,
      })
      scheduledAt = optimal.isoString
    }
    const maxRetries = Math.max(
      1,
      Math.min(10, Number(b.maxRetries) || Number(settings?.maxRetries) || 3),
    )
    // Serialize capacity and per-job hash reservation with job creation.
    // A failed insert must never leave an orphaned pending job.
    let publicationJobId: number
    db.exec('BEGIN IMMEDIATE')
    try {
      const concurrentRisk = publicationDuplicateRisk(auth.organizationId, vehicle.id)
      if (concurrentRisk) {
        db.exec('ROLLBACK')
        return send(res, 409, { error: concurrentRisk.message, duplicate: concurrentRisk })
      }
      const currentCapacity = profileCapacity(db, auth.organizationId, accountId)
      if (currentCapacity.queuedToday >= currentCapacity.dailyLimit) {
        db.exec('ROLLBACK')
        return send(res, 429, {
          error: 'O perfil atingiu o limite operacional de trabalhos criados hoje.',
          capacity: currentCapacity,
        })
      }
      const currentListing = listingSnapshotForVehicle(
        db,
        auth.organizationId,
        vehicle.id,
        variantSeed,
      )
      if (!currentListing || calculateListingHash(currentListing) !== listingHash)
        throw new Error('O veículo foi atualizado durante a preparação. Revise o anúncio.')
      const result = db
        .prepare(
          'INSERT INTO publication_jobs (organization_id,vehicle_id,social_account_id,status,queue_priority,scheduled_at,max_retries,variant_seed) VALUES (?,?,?,?,?,?,?,?)',
        )
        .run(
          auth.organizationId,
          vehicle.id,
          accountId,
          'pending',
          nextPriority,
          scheduledAt,
          maxRetries,
          variantSeed,
        )
      publicationJobId = Number(result.lastInsertRowid)
      reserveListingHash(db, auth.organizationId, vehicle.id, publicationJobId, listingHash)
      recordJobEvent(auth.organizationId, publicationJobId, 'created', auth.userId, {
        accountId,
        scheduledAt,
        queuePriority: nextPriority,
        maxRetries,
        smartSchedule: Boolean(b.smartSchedule),
        ...(marketplaceOnly ? { audienceMode: 'marketplace_only' } : {}),
      })
      db.prepare(
        "UPDATE vehicles SET status=CASE WHEN status='Publicado' THEN status ELSE 'Pronto' END,updated_at=CURRENT_TIMESTAMP WHERE id=? AND organization_id=?",
      ).run(vehicle.id, auth.organizationId)
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      if (error instanceof DuplicateListingHashError)
        return send(res, 409, {
          error: error.message,
          duplicate: { type: 'listing_hash', jobId: error.conflictingJobId },
        })
      throw error
    }
    return send(res, 201, { id: publicationJobId, accountId, scheduledAt })
  }
  if (req.method === 'PATCH' && url.pathname === '/api/publications/extension-visibility') {
    const b = (await jsonBody(req)) as Record<string, unknown>
    const ids = Array.isArray(b.ids) ? [...new Set(b.ids.map(Number).filter(Number.isInteger))] : []
    if (!ids.length) return send(res, 400, { error: 'Selecione pelo menos um trabalho.' })
    const placeholders = ids.map(() => '?').join(',')
    const owned = db
      .prepare(
        `SELECT id FROM publication_jobs WHERE organization_id=? AND id IN (${placeholders})`,
      )
      .all(auth.organizationId, ...ids) as Array<{ id: number }>
    if (owned.length !== ids.length)
      return send(res, 400, { error: 'Um ou mais trabalhos não pertencem a esta empresa.' })
    if (!canManageJobs(ids, auth))
      return send(res, 403, { error: 'Você não pode alterar trabalhos de outro perfil.' })
    const visible = b.visible === true ? 1 : 0
    if (visible && jobsIncludeSoldVehicle(ids, auth.organizationId))
      return send(res, 409, { error: 'Veículos vendidos não podem voltar à extensão.' })
    db.prepare(
      `UPDATE publication_jobs SET extension_visible=?,updated_at=CURRENT_TIMESTAMP WHERE organization_id=? AND id IN (${placeholders})`,
    ).run(visible, auth.organizationId, ...ids)
    for (const id of ids)
      recordJobEvent(
        auth.organizationId,
        id,
        visible ? 'shown_in_extension' : 'hidden_from_extension',
        auth.userId,
      )
    return send(res, 200, { updated: ids.length, visible: Boolean(visible) })
  }
  if (req.method === 'PATCH' && url.pathname === '/api/publications/reprocess-batch') {
    const b = (await jsonBody(req)) as Record<string, unknown>
    const ids = Array.isArray(b.ids)
      ? [...new Set(b.ids.map(Number).filter(Number.isInteger))].slice(0, 100)
      : []
    if (!ids.length) return send(res, 400, { error: 'Selecione pelo menos um trabalho com erro.' })
    const placeholders = ids.map(() => '?').join(',')
    const jobs = db
      .prepare(
        `SELECT j.id,j.status,j.vehicle_id vehicleId,j.social_account_id accountId,
          j.retry_count retryCount,COALESCE(j.max_retries,3) maxRetries,
          COALESCE(a.automation_paused,0) automationPaused,
          COALESCE(a.automation_pause_reason,'') automationPauseReason
        FROM publication_jobs j
        LEFT JOIN social_accounts a ON a.id=j.social_account_id AND a.organization_id=j.organization_id
        WHERE j.organization_id=? AND j.id IN (${placeholders})`,
      )
      .all(auth.organizationId, ...ids) as Array<{
      id: number
      status: string
      vehicleId: number
      accountId?: number
      retryCount: number
      maxRetries: number
      automationPaused: number
      automationPauseReason: string
    }>
    if (jobs.length !== ids.length)
      return send(res, 400, { error: 'Um ou mais trabalhos não pertencem a esta empresa.' })
    if (!canManageJobs(ids, auth))
      return send(res, 403, { error: 'Você não pode reprocessar trabalhos de outro perfil.' })
    if (ids.some((id) => openResultConflict(db, auth.organizationId, id)))
      return send(res, 409, {
        error: 'Há resultados em conflito. Reconcilie antes de reprocessar.',
      })
    if (jobs.some((job) => job.status !== 'error'))
      return send(res, 409, {
        error: 'O reprocessamento em lote aceita somente trabalhos no estado Erro.',
      })
    if (jobsIncludeSoldVehicle(ids, auth.organizationId))
      return send(res, 409, { error: 'Veículos vendidos não podem voltar à fila.' })
    const pausedAccount = jobs.find((job) => job.automationPaused)
    if (pausedAccount)
      return send(res, 423, {
        error:
          pausedAccount.automationPauseReason ||
          'Um dos perfis selecionados está com a automação pausada até revisão do Marketplace.',
        accountPaused: true,
      })
    const exhaustedJob = jobs.find((job) => job.retryCount >= job.maxRetries)
    if (exhaustedJob)
      return send(res, 409, {
        error: `O trabalho #${exhaustedJob.id} esgotou o limite de recuperações (${exhaustedJob.retryCount}/${exhaustedJob.maxRetries}). Revise-o antes de criar um novo trabalho.`,
        retryBudgetExhausted: true,
        jobId: exhaustedJob.id,
      })
    for (const job of jobs) {
      const duplicateRisk = publicationDuplicateRisk(auth.organizationId, job.vehicleId, job.id)
      if (duplicateRisk)
        return send(res, 409, {
          error: duplicateRisk.message,
          duplicate: duplicateRisk,
          jobId: job.id,
        })
    }

    db.exec('BEGIN IMMEDIATE')
    try {
      if (ids.some((id) => openResultConflict(db, auth.organizationId, id))) {
        db.exec('ROLLBACK')
        return send(res, 409, {
          error: 'Há resultados em conflito. Reconcilie antes de reprocessar.',
        })
      }
      db.prepare(
        `UPDATE publication_jobs SET status='pending',paused=0,extension_visible=1,
          error_code=NULL,fill_report='',publish_attempt_at=NULL,last_lease_token=NULL,
          started_at=NULL,filled_at=NULL,removed_at=NULL,retry_count=retry_count+1,
          lease_token=NULL,lease_owner=NULL,lease_expires_at=NULL,updated_at=CURRENT_TIMESTAMP
        WHERE organization_id=? AND id IN (${placeholders})`,
      ).run(auth.organizationId, ...ids)
      for (const id of ids)
        recordJobEvent(auth.organizationId, id, 'retry_requested', auth.userId, {
          status: 'pending',
          batch: true,
          retryConsumed: true,
        })
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    return send(res, 200, { ok: true, updated: ids.length })
  }

  if (req.method === 'PATCH' && url.pathname === '/api/publications/queue-state') {
    const b = (await jsonBody(req)) as Record<string, unknown>
    const ids = Array.isArray(b.ids) ? [...new Set(b.ids.map(Number).filter(Number.isInteger))] : []
    if (!ids.length) return send(res, 400, { error: 'Selecione pelo menos um trabalho.' })
    if (!['pause', 'resume'].includes(String(b.action)))
      return send(res, 400, { error: 'Ação de fila inválida.' })
    const placeholders = ids.map(() => '?').join(',')
    const owned = db
      .prepare(
        `SELECT id,status FROM publication_jobs WHERE organization_id=? AND id IN (${placeholders})`,
      )
      .all(auth.organizationId, ...ids) as Array<{ id: number; status: string }>
    if (owned.length !== ids.length)
      return send(res, 400, { error: 'Um ou mais trabalhos não pertencem a esta empresa.' })
    if (!canManageJobs(ids, auth))
      return send(res, 403, { error: 'Você não pode alterar trabalhos de outro perfil.' })
    if (owned.some((job) => !['pending', 'error', 'awaiting_confirmation'].includes(job.status)))
      return send(res, 409, {
        error: 'Trabalhos em preenchimento ou encerrados não podem ser pausados.',
      })
    const paused = String(b.action) === 'pause' ? 1 : 0
    if (!paused && jobsIncludeSoldVehicle(ids, auth.organizationId))
      return send(res, 409, { error: 'Veículos vendidos não podem voltar à fila.' })
    if (paused)
      db.prepare(
        `UPDATE publication_jobs SET paused=1,updated_at=CURRENT_TIMESTAMP WHERE organization_id=? AND id IN (${placeholders})`,
      ).run(auth.organizationId, ...ids)
    else
      db.prepare(
        `UPDATE publication_jobs SET paused=0,extension_visible=1,updated_at=CURRENT_TIMESTAMP WHERE organization_id=? AND id IN (${placeholders})`,
      ).run(auth.organizationId, ...ids)
    for (const id of ids)
      recordJobEvent(auth.organizationId, id, paused ? 'paused' : 'resumed', auth.userId)
    return send(res, 200, { updated: ids.length, paused: Boolean(paused) })
  }
  if (req.method === 'PATCH' && url.pathname === '/api/publications/reassign') {
    const currentUser = userById(auth.userId) as { role?: string } | undefined
    if (currentUser?.role !== 'admin')
      return send(res, 403, {
        error: 'Somente administradores podem redistribuir trabalhos entre perfis.',
      })
    const b = (await jsonBody(req)) as Record<string, unknown>
    const ids = Array.isArray(b.ids) ? [...new Set(b.ids.map(Number).filter(Number.isInteger))] : []
    const accountId = Number(b.accountId)
    if (!ids.length) return send(res, 400, { error: 'Selecione pelo menos um trabalho.' })
    const target = db
      .prepare(
        'SELECT id,automation_paused automationPaused,automation_pause_reason automationPauseReason FROM social_accounts WHERE id=? AND organization_id=?',
      )
      .get(accountId, auth.organizationId) as
      { id: number; automationPaused: number; automationPauseReason?: string } | undefined
    if (!target) return send(res, 400, { error: 'Selecione um perfil de destino válido.' })
    if (target.automationPaused)
      return send(res, 423, {
        error:
          target.automationPauseReason ||
          'O perfil de destino está com a automação pausada até revisão do Marketplace.',
        accountPaused: true,
      })
    const placeholders = ids.map(() => '?').join(',')
    const jobs = db
      .prepare(
        `SELECT id,vehicle_id vehicleId,social_account_id accountId,status,queue_priority priority FROM publication_jobs
        WHERE organization_id=? AND id IN (${placeholders}) ORDER BY queue_priority,id`,
      )
      .all(auth.organizationId, ...ids) as Array<{
      id: number
      vehicleId: number
      accountId: number
      status: string
      priority: number
    }>
    if (jobs.length !== ids.length)
      return send(res, 400, { error: 'Um ou mais trabalhos não pertencem a esta empresa.' })
    if (jobs.some((job) => !['pending', 'error', 'awaiting_confirmation'].includes(job.status)))
      return send(res, 409, {
        error: 'Trabalhos em preenchimento ou encerrados não podem ser redistribuídos.',
      })
    if (jobs.some((job) => job.accountId === accountId))
      return send(res, 400, { error: 'Escolha um perfil diferente do perfil atual.' })
    if (jobsIncludeSoldVehicle(ids, auth.organizationId))
      return send(res, 409, {
        error: 'Trabalhos de veículos vendidos devem ser reconciliados no perfil original.',
      })
    const targetCapacity = profileCapacity(db, auth.organizationId, accountId)
    if (targetCapacity.queuedToday + jobs.length > targetCapacity.dailyLimit)
      return send(res, 429, {
        error: 'A transferência ultrapassaria o limite operacional do perfil de destino.',
        capacity: targetCapacity,
      })
    let nextPriority =
      (
        db
          .prepare(
            `SELECT COALESCE(MAX(queue_priority),0)+1 value FROM publication_jobs WHERE organization_id=? AND social_account_id=?
        AND status IN ('pending','filling','error','awaiting_confirmation')`,
          )
          .get(auth.organizationId, accountId) as { value: number }
      ).value || 1
    db.exec('BEGIN')
    try {
      for (const job of jobs) {
        db.prepare(
          `UPDATE publication_jobs SET social_account_id=?,queue_priority=?,extension_visible=1,paused=0,updated_at=CURRENT_TIMESTAMP
            WHERE id=? AND organization_id=?`,
        ).run(accountId, nextPriority++, job.id, auth.organizationId)
        recordJobEvent(
          auth.organizationId,
          job.id,
          'reassigned',
          auth.userId,
          { queuePriority: nextPriority - 1 },
          job.accountId,
          accountId,
        )
      }
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    return send(res, 200, { updated: jobs.length, accountId })
  }
  const queuePriority = url.pathname.match(/^\/api\/publications\/(\d+)\/priority$/)
  if (req.method === 'PATCH' && queuePriority) {
    const b = (await jsonBody(req)) as Record<string, unknown>,
      direction = String(b.direction)
    if (!['up', 'down'].includes(direction)) return send(res, 400, { error: 'Direção inválida.' })
    const current = db
      .prepare(
        `SELECT id,social_account_id accountId,queue_priority priority,status FROM publication_jobs
        WHERE id=? AND organization_id=?`,
      )
      .get(Number(queuePriority[1]), auth.organizationId) as
      { id: number; accountId: number; priority: number; status: string } | undefined
    if (!current) return send(res, 404, { error: 'Trabalho não encontrado.' })
    if (!canManageJobs([current.id], auth))
      return send(res, 403, { error: 'Você não pode alterar trabalhos de outro perfil.' })
    if (!['pending', 'error', 'awaiting_confirmation'].includes(current.status))
      return send(res, 409, { error: 'Este trabalho não pode ser reordenado agora.' })
    const comparator = direction === 'up' ? '<' : '>'
    const order = direction === 'up' ? 'DESC' : 'ASC'
    const neighbor = db
      .prepare(
        `SELECT id,queue_priority priority FROM publication_jobs WHERE organization_id=? AND social_account_id=?
        AND status IN ('pending','error','awaiting_confirmation') AND queue_priority ${comparator} ? ORDER BY queue_priority ${order},id ${order} LIMIT 1`,
      )
      .get(auth.organizationId, current.accountId, current.priority) as
      { id: number; priority: number } | undefined
    if (!neighbor) return send(res, 200, { ok: true, moved: false })
    db.exec('BEGIN')
    try {
      db.prepare(
        'UPDATE publication_jobs SET queue_priority=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND organization_id=?',
      ).run(neighbor.priority, current.id, auth.organizationId)
      db.prepare(
        'UPDATE publication_jobs SET queue_priority=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND organization_id=?',
      ).run(current.priority, neighbor.id, auth.organizationId)
      recordJobEvent(auth.organizationId, current.id, 'priority_changed', auth.userId, {
        direction,
        from: current.priority,
        to: neighbor.priority,
      })
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    return send(res, 200, { ok: true, moved: true })
  }
  const publicationSchedule = url.pathname.match(/^\/api\/publications\/(\d+)\/schedule$/)
  if (req.method === 'PATCH' && publicationSchedule) {
    const b = (await jsonBody(req)) as Record<string, unknown>
    const job = db
      .prepare('SELECT id,status FROM publication_jobs WHERE id=? AND organization_id=?')
      .get(Number(publicationSchedule[1]), auth.organizationId) as
      { id: number; status: string } | undefined
    if (!job) return send(res, 404, { error: 'Trabalho não encontrado.' })
    if (!canManageJobs([job.id], auth))
      return send(res, 403, { error: 'Você não pode alterar trabalhos de outro perfil.' })
    if (!['pending', 'error', 'awaiting_confirmation'].includes(job.status))
      return send(res, 409, { error: 'Este trabalho não pode ser agendado agora.' })
    let scheduledAt: string | null = null
    if (String(b.scheduledAt || '').trim()) {
      const timestamp = Date.parse(String(b.scheduledAt))
      if (!Number.isFinite(timestamp) || timestamp < Date.now() + 60000)
        return send(res, 400, {
          error: 'Escolha um horário com pelo menos um minuto de antecedência.',
        })
      scheduledAt = new Date(timestamp).toISOString()
    }
    db.prepare(
      'UPDATE publication_jobs SET scheduled_at=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND organization_id=?',
    ).run(scheduledAt, job.id, auth.organizationId)
    recordJobEvent(
      auth.organizationId,
      job.id,
      scheduledAt ? 'scheduled' : 'schedule_removed',
      auth.userId,
      { scheduledAt },
    )
    return send(res, 200, { ok: true, scheduledAt })
  }
  if (req.method === 'PATCH' && url.pathname === '/api/publications/schedule-batch') {
    const b = (await jsonBody(req)) as Record<string, unknown>
    const ids = Array.isArray(b.ids)
      ? [...new Set(b.ids.map(Number).filter(Number.isInteger))].slice(0, 50)
      : []
    if (ids.length < 2)
      return send(res, 400, {
        error: 'Selecione pelo menos dois trabalhos para criar uma sequência.',
      })
    const startTimestamp = Date.parse(String(b.startAt || '')),
      intervalMinutes = Math.floor(Number(b.intervalMinutes))
    if (!Number.isFinite(startTimestamp) || startTimestamp < Date.now() + 60000)
      return send(res, 400, {
        error: 'Escolha um primeiro horário com pelo menos um minuto de antecedência.',
      })
    if (!Number.isInteger(intervalMinutes) || intervalMinutes < 1 || intervalMinutes > 1440)
      return send(res, 400, { error: 'O intervalo deve ficar entre 1 minuto e 24 horas.' })
    const placeholders = ids.map(() => '?').join(',')
    const rows = db
      .prepare(
        `SELECT id,status,social_account_id accountId FROM publication_jobs WHERE organization_id=? AND id IN (${placeholders})`,
      )
      .all(auth.organizationId, ...ids) as Array<{ id: number; status: string; accountId: number }>
    if (rows.length !== ids.length)
      return send(res, 400, { error: 'Um ou mais trabalhos não pertencem a esta empresa.' })
    if (!canManageJobs(ids, auth))
      return send(res, 403, { error: 'Você não pode alterar trabalhos de outro perfil.' })
    if (rows.some((job) => !['pending', 'error', 'awaiting_confirmation'].includes(job.status)))
      return send(res, 409, {
        error: 'Trabalhos em preenchimento ou encerrados não podem ser agendados.',
      })
    const byId = new Map(rows.map((job) => [job.id, job])),
      intervalMs = intervalMinutes * 60000
    const existing = db
      .prepare(
        `SELECT social_account_id accountId,scheduled_at scheduledAt FROM publication_jobs WHERE organization_id=? AND scheduled_at IS NOT NULL
        AND datetime(scheduled_at)>CURRENT_TIMESTAMP AND id NOT IN (${placeholders}) AND status IN ('pending','error','awaiting_confirmation')`,
      )
      .all(auth.organizationId, ...ids) as Array<{ accountId: number; scheduledAt: string }>
    const occupied = new Map<number, number[]>()
    for (const item of existing) {
      const timestamp = Date.parse(item.scheduledAt)
      if (Number.isFinite(timestamp))
        occupied.set(item.accountId, [...(occupied.get(item.accountId) || []), timestamp])
    }
    const assignments = ids.map((id, index) => {
      const job = byId.get(id)!,
        profileTimes = occupied.get(job.accountId) || []
      let timestamp = startTimestamp + index * intervalMs
      while (profileTimes.some((value) => Math.abs(value - timestamp) < intervalMs))
        timestamp += intervalMs
      profileTimes.push(timestamp)
      occupied.set(job.accountId, profileTimes)
      return {
        id,
        accountId: job.accountId,
        scheduledAt: new Date(timestamp).toISOString(),
        position: index + 1,
      }
    })
    db.exec('BEGIN')
    try {
      for (const assignment of assignments) {
        db.prepare(
          'UPDATE publication_jobs SET scheduled_at=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND organization_id=?',
        ).run(assignment.scheduledAt, assignment.id, auth.organizationId)
        recordJobEvent(auth.organizationId, assignment.id, 'batch_scheduled', auth.userId, {
          scheduledAt: assignment.scheduledAt,
          intervalMinutes,
          position: assignment.position,
          total: assignments.length,
        })
      }
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    return send(res, 200, { ok: true, updated: assignments.length, intervalMinutes, assignments })
  }
  const publication = url.pathname.match(/^\/api\/publications\/(\d+)$/)
  if (req.method === 'PATCH' && publication) {
    const b = (await jsonBody(req)) as Record<string, unknown>
    const allowed = [
      'pending',
      'filling',
      'awaiting_confirmation',
      'completed',
      'error',
      'canceled',
      'removed',
    ]
    if (!allowed.includes(String(b.status))) return send(res, 400, { error: 'Status inválido.' })
    const job = db
      .prepare(
        'SELECT vehicle_id vehicleId,social_account_id accountId,result_url resultUrl,status,fill_report fillReport,publish_attempt_at publishAttemptAt,retry_count retryCount,COALESCE(max_retries,3) maxRetries FROM publication_jobs WHERE id=? AND organization_id=?',
      )
      .get(Number(publication[1]), auth.organizationId) as
      | {
          vehicleId: number
          accountId: number | null
          resultUrl?: string
          status: string
          fillReport?: string
          publishAttemptAt?: string
          retryCount: number
          maxRetries: number
        }
      | undefined
    if (!job) return send(res, 404, { error: 'Publicação não encontrada.' })
    if (!canManageJobs([Number(publication[1])], auth))
      return send(res, 403, { error: 'Você não pode alterar trabalhos de outro perfil.' })
    const nextStatus = String(b.status)
    const unresolvedConflict = openResultConflict(db, auth.organizationId, Number(publication[1]))
    if (unresolvedConflict && nextStatus === 'pending')
      return send(res, 409, {
        error:
          'Trabalho com conflito não pode voltar à fila. Verifique o anúncio e encerre o conflito.',
      })
    if (
      nextStatus === 'pending' &&
      jobsIncludeSoldVehicle([Number(publication[1])], auth.organizationId)
    )
      return send(res, 409, { error: 'Veículos vendidos não podem voltar à fila.' })
    if (!manualPublicationTransitions[job.status]?.has(nextStatus))
      return send(res, 409, {
        error: `A transição de ${job.status} para ${nextStatus} não é permitida por esta operação.`,
      })
    if (
      (nextStatus === 'pending' || nextStatus === 'canceled') &&
      (job.status === 'awaiting_confirmation' || publicationMayExist(job) || unresolvedConflict) &&
      b.confirmNoPublication !== true
    )
      return send(res, 409, {
        error:
          'Antes de repetir, verifique em “Seus classificados” se o anúncio foi criado. Confirme no painel que ele NÃO foi publicado para liberar uma nova tentativa.',
      })
    if (nextStatus === 'pending' && job.retryCount >= job.maxRetries)
      return send(res, 409, {
        error: `O limite de recuperações deste trabalho foi esgotado (${job.retryCount}/${job.maxRetries}). Revise o caso e crie um novo trabalho somente se for seguro.`,
        retryBudgetExhausted: true,
      })
    if (nextStatus === 'pending') {
      const duplicateRisk = publicationDuplicateRisk(
        auth.organizationId,
        job.vehicleId,
        Number(publication[1]),
      )
      if (duplicateRisk)
        return send(res, 409, { error: duplicateRisk.message, duplicate: duplicateRisk })
    }
    db.exec('BEGIN IMMEDIATE')
    try {
      const conflictNow = openResultConflict(db, auth.organizationId, Number(publication[1]))
      if (
        conflictNow &&
        (nextStatus === 'pending' || (nextStatus === 'canceled' && b.confirmNoPublication !== true))
      ) {
        db.exec('ROLLBACK')
        return send(res, 409, {
          error: 'Há resultado em conflito. Verifique o Facebook antes de alterar o trabalho.',
        })
      }
      const priorAudience =
        nextStatus === 'pending'
          ? readJobAudiencePlan(db, auth.organizationId, job.accountId, Number(publication[1]))
          : null
      if (nextStatus === 'pending')
        db.prepare(
          "UPDATE publication_jobs SET status='pending',paused=0,extension_visible=1,error_code=NULL,fill_report='',publish_attempt_at=NULL,last_lease_token=NULL,started_at=NULL,filled_at=NULL,removed_at=NULL,retry_count=retry_count+1,lease_token=NULL,lease_owner=NULL,lease_expires_at=NULL,updated_at=CURRENT_TIMESTAMP WHERE id=? AND organization_id=?",
        ).run(Number(publication[1]), auth.organizationId)
      else if (nextStatus === 'removed')
        db.prepare(
          "UPDATE publication_jobs SET status='removed',removed_at=CURRENT_TIMESTAMP,lease_token=NULL,lease_owner=NULL,lease_expires_at=NULL,updated_at=CURRENT_TIMESTAMP WHERE id=? AND organization_id=?",
        ).run(Number(publication[1]), auth.organizationId)
      else
        db.prepare(
          'UPDATE publication_jobs SET status=?,lease_token=NULL,lease_owner=NULL,lease_expires_at=NULL,updated_at=CURRENT_TIMESTAMP WHERE id=? AND organization_id=?',
        ).run(nextStatus, Number(publication[1]), auth.organizationId)
      if (nextStatus === 'completed' || nextStatus === 'removed')
        refreshVehiclePublicationStatus(job.vehicleId, auth.organizationId)
      if (nextStatus === 'completed')
        recordConfirmedListing(db, {
          organizationId: auth.organizationId,
          vehicleId: job.vehicleId,
          publicationJobId: Number(publication[1]),
          socialAccountId: job.accountId,
          resultUrl: job.resultUrl,
        })
      if (nextStatus === 'removed')
        markListingRemoved(db, auth.organizationId, Number(publication[1]))
      if (nextStatus === 'canceled') {
        releaseUnpublishedHash(db, auth.organizationId, Number(publication[1]))
        releaseCampaignReservationsForJobInTx(
          db,
          auth.organizationId,
          Number(publication[1]),
          'canceled',
          { reason: 'manual_canceled' },
        )
      } else if (nextStatus === 'completed') {
        releaseCampaignReservationsForJobInTx(
          db,
          auth.organizationId,
          Number(publication[1]),
          'completed',
          { reason: 'manual_confirmed' },
        )
      } else if (nextStatus === 'error') {
        releaseCampaignReservationsForJobInTx(
          db,
          auth.organizationId,
          Number(publication[1]),
          'error',
          { reason: 'manual_error' },
        )
      }
      const eventType: Record<string, string> = {
        pending: 'retry_requested',
        filling: 'filling_started',
        awaiting_confirmation: 'filled_waiting_confirmation',
        completed: 'confirmed_published',
        error: 'fill_error',
        canceled: 'canceled',
        removed: 'marked_removed',
      }
      recordJobEvent(
        auth.organizationId,
        Number(publication[1]),
        eventType[nextStatus] || 'status_changed',
        auth.userId,
        {
          status: nextStatus,
          retryConsumed: nextStatus === 'pending',
          confirmedNoPublication: b.confirmNoPublication === true,
          ...(priorAudience
            ? {
                audiencePlanSource: priorAudience.source,
                authorizedGroupTargets: priorAudience.requiredTargets,
                requiredTargetsIncomplete:
                  priorAudience.restriction === 'incomplete_historical_targets',
              }
            : {}),
          ...(nextStatus === 'completed'
            ? { confirmationSource: 'manual_admin', automaticPublication: false }
            : {}),
        },
      )
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    return send(res, 200, { ok: true })
  }
  return
}
