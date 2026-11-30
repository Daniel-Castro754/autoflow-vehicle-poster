import { handleIntegrationMonthlyReport } from './integration-reports.ts'
import { handleIntegrationPhotoUpload } from './integration-photos.ts'
import {
  applyReviewedStockAction,
  applyStockDrafts,
  previewStockSync,
  StockSyncInputError,
} from '../services/stock-sync-preview.ts'
import { applyVehicleDefaults, validateVehicleBody } from '../services/vehicle-input.ts'
import {
  findVehicleIdentifierConflict,
  normalizeInventoryIdentifier,
  validateInventoryIdentifiers,
} from '../services/vehicle-import.ts'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { DatabaseSync } from 'node:sqlite'
import {
  integrationHasScope,
  readIntegrationAuth,
  type IntegrationAuth,
  type IntegrationScope,
} from '../services/integration-auth.ts'

type Dependencies = {
  db: DatabaseSync
  send: (res: ServerResponse, status: number, data: unknown) => void
  requestIdFor?: (value: string | string[] | undefined) => string
  jsonBody: (req: IncomingMessage, maxBytes?: number) => Promise<unknown>
  uploadsDir: string
}

function audit(
  db: DatabaseSync,
  auth: IntegrationAuth,
  req: IncomingMessage,
  action: string,
  outcome: 'allowed' | 'denied' | 'error',
) {
  db.prepare(
    `INSERT INTO integration_audit_events
      (organization_id,credential_id,actor_user_id,action,outcome,request_id)
     VALUES (?,?,?,?,?,?)`,
  ).run(
    auth.organizationId,
    auth.credentialId,
    auth.createdBy,
    action,
    outcome,
    String(req.headers['x-request-id'] || '').slice(0, 200),
  )
}

function requireScope(
  db: DatabaseSync,
  req: IncomingMessage,
  res: ServerResponse,
  send: Dependencies['send'],
  auth: IntegrationAuth,
  scope: IntegrationScope,
) {
  if (integrationHasScope(auth, scope)) return true
  audit(db, auth, req, scope, 'denied')
  send(res, 403, {
    error: 'A credencial da integração não possui este escopo.',
    requiredScope: scope,
  })
  return false
}

export function isIntegrationRoute(url: URL) {
  return url.pathname === '/api/integration/v1' || url.pathname.startsWith('/api/integration/v1/')
}

export async function handleIntegrationRoute(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  dependencies: Dependencies,
) {
  const { db, send } = dependencies
  if (!isIntegrationRoute(url)) return false
  const auth = readIntegrationAuth(db, req)
  if (!auth) {
    send(res, 401, { error: 'Credencial de integração inválida, expirada ou revogada.' })
    return true
  }
  if (handleIntegrationMonthlyReport(req, res, url, auth, dependencies)) return true
  if (await handleIntegrationPhotoUpload(req, res, url, auth, dependencies)) return true
  if (url.pathname === '/api/integration/v1/stock/preview' && req.method === 'POST') {
    if (!requireScope(db, req, res, send, auth, 'vehicles:read')) return true
    const input = await dependencies.jsonBody(req, 1024 * 1024)
    // The body may arrive after a credential is revoked. Revalidate scope
    // and organization before reading the inventory.
    const current = readIntegrationAuth(db, req)
    if (
      !current ||
      current.credentialId !== auth.credentialId ||
      current.organizationId !== auth.organizationId
    ) {
      send(res, 401, { error: 'Credencial de integração inválida, expirada ou revogada.' })
      return true
    }
    if (!requireScope(db, req, res, send, current, 'vehicles:read')) return true
    try {
      const preview = previewStockSync(db, current.organizationId, input)
      audit(db, current, req, 'stock:preview', 'allowed')
      send(res, 200, preview)
    } catch (error) {
      if (!(error instanceof StockSyncInputError)) throw error
      audit(db, current, req, 'stock:preview', 'error')
      send(res, 400, { error: error.message })
    }
    return true
  }
  if (url.pathname === '/api/integration/v1/stock/reviewed-action' && req.method === 'POST') {
    if (!requireScope(db, req, res, send, auth, 'vehicles:read')) return true
    const input = await dependencies.jsonBody(req, 1024 * 1024)
    const body =
      input && typeof input === 'object' && !Array.isArray(input)
        ? (input as Record<string, unknown>)
        : {}
    const scope =
      body.action === 'record_sale'
        ? 'stock:sell'
        : body.action === 'update_price_km'
          ? 'stock:update'
          : null
    if (!scope) {
      send(res, 400, { error: 'Ação de estoque inválida.' })
      return true
    }
    db.exec('BEGIN IMMEDIATE')
    let response: { status: number; data: unknown }
    try {
      const current = readIntegrationAuth(db, req)
      if (
        !current ||
        current.credentialId !== auth.credentialId ||
        current.organizationId !== auth.organizationId
      )
        response = {
          status: 401,
          data: { error: 'Credencial de integração inválida, expirada ou revogada.' },
        }
      else if (
        !integrationHasScope(current, 'vehicles:read') ||
        !integrationHasScope(current, scope)
      ) {
        audit(db, current, req, scope, 'denied')
        response = { status: 403, data: { error: 'Escopo específico de operação obrigatório.' } }
      } else {
        const result = applyReviewedStockAction(db, current.organizationId, input)
        if (result.applied) {
          db.prepare(
            `INSERT INTO integration_audit_events
            (organization_id,credential_id,actor_user_id,action,resource_type,resource_id,outcome,details)
            VALUES (?,?,?,?,'vehicle',?,'allowed',?)`,
          ).run(
            current.organizationId,
            current.credentialId,
            current.createdBy,
            scope,
            String(result.vehicleId),
            JSON.stringify({ before: result.before, after: result.after }),
          )
        } else audit(db, current, req, scope, 'denied')
        response = { status: result.applied ? 200 : 409, data: result }
      }
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      if (!(error instanceof StockSyncInputError)) throw error
      audit(db, auth, req, scope, 'error')
      response = { status: 400, data: { error: error.message } }
    }
    send(res, response.status, response.data)
    return true
  }
  if (url.pathname === '/api/integration/v1/stock/apply-drafts' && req.method === 'POST') {
    const scopes = ['stock:apply', 'vehicles:read', 'vehicles:create'] as const
    for (const scope of scopes) if (!requireScope(db, req, res, send, auth, scope)) return true
    const input = await dependencies.jsonBody(req, 1024 * 1024)
    db.exec('BEGIN IMMEDIATE')
    let response: { status: number; data: unknown }
    try {
      const current = readIntegrationAuth(db, req)
      if (
        !current ||
        current.credentialId !== auth.credentialId ||
        current.organizationId !== auth.organizationId
      )
        response = {
          status: 401,
          data: { error: 'Credencial de integração inválida, expirada ou revogada.' },
        }
      else if (!scopes.every((scope) => integrationHasScope(current, scope))) {
        audit(db, current, req, 'stock:apply', 'denied')
        response = { status: 403, data: { error: 'Escopos de aplicação de estoque obrigatórios.' } }
      } else {
        const result = applyStockDrafts(db, current.organizationId, current.createdBy, input)
        audit(db, current, req, 'stock:apply', result.applied ? 'allowed' : 'denied')
        response = { status: result.applied ? 200 : 409, data: result }
      }
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      if (!(error instanceof StockSyncInputError)) throw error
      audit(db, auth, req, 'stock:apply', 'error')
      response = { status: 400, data: { error: error.message } }
    }
    send(res, response.status, response.data)
    return true
  }
  if (url.pathname === '/api/integration/v1/vehicles' && req.method === 'POST') {
    if (!requireScope(db, req, res, send, auth, 'vehicles:create')) return true
    const input = await dependencies.jsonBody(req)
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      send(res, 400, { error: 'Informe os dados do veículo.' })
      return true
    }
    const body = input as Record<string, unknown>
    const vehicle = applyVehicleDefaults(db, { ...body, status: 'Rascunho' }, auth.organizationId)
    const stockCode = normalizeInventoryIdentifier(vehicle.stockCode)
    const vin = normalizeInventoryIdentifier(vehicle.vin)
    const error = validateInventoryIdentifiers(stockCode, vin) || validateVehicleBody(vehicle)
    if (error) {
      send(res, 400, { error })
      return true
    }
    const conflict = findVehicleIdentifierConflict(db, auth.organizationId, stockCode, vin)
    if (conflict) {
      send(res, 409, {
        error: 'Identificador de estoque ou chassi já cadastrado.',
        duplicateVehicleId: conflict.id,
      })
      return true
    }
    const created = db
      .prepare(
        `INSERT INTO vehicles
       (organization_id,year,make,model,trim,price,km,stock_code,vin,status,assigned_user_id,
        vehicle_type,location,transmission,fuel_type,body_type,exterior_color,interior_color,
        vehicle_condition,description)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        auth.organizationId,
        Number(vehicle.year),
        String(vehicle.make),
        String(vehicle.model).trim(),
        String(vehicle.trim || ''),
        Number(vehicle.price),
        Number(vehicle.km),
        stockCode,
        vin,
        'Rascunho',
        auth.createdBy,
        String(vehicle.vehicleType),
        String(vehicle.location).trim(),
        String(vehicle.transmission),
        String(vehicle.fuelType),
        String(vehicle.bodyType),
        String(vehicle.exteriorColor),
        String(vehicle.interiorColor),
        String(vehicle.condition),
        String(vehicle.description).trim(),
      )
    const id = Number(created.lastInsertRowid)
    db.prepare(
      `INSERT INTO integration_audit_events
       (organization_id,credential_id,actor_user_id,action,resource_type,resource_id,outcome)
       VALUES (?,?,?,'vehicles:create','vehicle',?,'allowed')`,
    ).run(auth.organizationId, auth.credentialId, auth.createdBy, id)
    send(res, 201, { id, status: 'Rascunho', requiresReview: true })
    return true
  }
  if (req.method !== 'GET') {
    send(res, 405, { error: 'Método não permitido nesta rota.' })
    return true
  }
  if (url.pathname === '/api/integration/v1' || url.pathname === '/api/integration/v1/status') {
    if (!requireScope(db, req, res, send, auth, 'status:read')) return true
    audit(db, auth, req, 'status:read', 'allowed')
    send(res, 200, {
      status: 'ready',
      apiVersion: 'v1',
      integration: auth.name,
      readOnly:
        !integrationHasScope(auth, 'vehicles:create') &&
        !integrationHasScope(auth, 'photos:write') &&
        !integrationHasScope(auth, 'stock:apply') &&
        !integrationHasScope(auth, 'stock:update') &&
        !integrationHasScope(auth, 'stock:sell'),
      scopes: [...auth.scopes].sort(),
    })
    return true
  }
  if (url.pathname === '/api/integration/v1/vehicles') {
    if (!requireScope(db, req, res, send, auth, 'vehicles:read')) return true
    const vehicles = db
      .prepare(
        `SELECT v.id,v.stock_code stockCode,v.year,v.make,v.model,v.trim,v.price,v.km,
          v.status,v.location,v.updated_at updatedAt,
          (SELECT COUNT(*) FROM vehicle_images i
           WHERE i.organization_id=v.organization_id AND i.vehicle_id=v.id) photoCount
         FROM vehicles v WHERE v.organization_id=? ORDER BY v.updated_at DESC,v.id DESC LIMIT 250`,
      )
      .all(auth.organizationId)
    audit(db, auth, req, 'vehicles:read', 'allowed')
    send(res, 200, { vehicles })
    return true
  }
  if (url.pathname === '/api/integration/v1/publications') {
    if (!requireScope(db, req, res, send, auth, 'publications:read')) return true
    const jobs = db
      .prepare(
        `SELECT j.id,j.vehicle_id vehicleId,j.social_account_id accountId,j.status,
          j.retry_count retryCount,j.max_retries maxRetries,j.scheduled_at scheduledAt,
          j.result_url resultUrl,j.created_at createdAt,j.updated_at updatedAt
         FROM publication_jobs j WHERE j.organization_id=?
         ORDER BY j.updated_at DESC,j.id DESC LIMIT 250`,
      )
      .all(auth.organizationId)
    audit(db, auth, req, 'publications:read', 'allowed')
    send(res, 200, { jobs })
    return true
  }
  if (url.pathname === '/api/integration/v1/accounts') {
    if (!requireScope(db, req, res, send, auth, 'accounts:read')) return true
    const accounts = db
      .prepare(
        `SELECT id,label,connected,last_seen lastSeen,automation_paused automationPaused,
          daily_limit_override dailyLimitOverride,
          execution_interval_minutes_override executionIntervalMinutesOverride
         FROM social_accounts WHERE organization_id=? ORDER BY label,id`,
      )
      .all(auth.organizationId)
    audit(db, auth, req, 'accounts:read', 'allowed')
    send(res, 200, { accounts })
    return true
  }
  audit(db, auth, req, 'route:not_found', 'denied')
  send(res, 404, { error: 'Recurso não encontrado na Integration API.' })
  return true
}
