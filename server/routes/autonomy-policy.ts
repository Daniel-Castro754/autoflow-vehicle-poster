import type { IncomingMessage, ServerResponse } from 'node:http'
import type { DatabaseSync } from 'node:sqlite'
import {
  activateCentralManagement,
  autonomyAudit,
  autonomyPolicyReport,
  autonomyProfilePolicy,
  AutonomyPolicyError,
  updateAutonomyPolicy,
  requestVoluntaryPauseRelease,
} from '../services/autonomy-policy.ts'
import {
  issueManualExecutionCommand,
  listCentralOrchestratorHistory,
} from '../services/central-orchestrator.ts'

type Auth = { userId: number; organizationId: number; sessionId?: string }
type Dependencies = {
  db: DatabaseSync
  send: (res: ServerResponse, status: number, body: unknown) => void
  jsonBody: (req: IncomingMessage, maxBytes?: number) => Promise<unknown>
  isAdmin: (auth: Auth) => boolean
  activeSession: () => boolean
  allowedExtensionAccount: (accountId: number, auth: Auth) => unknown
  jobsIncludeSoldVehicle: (ids: number[], organizationId: number) => boolean
  publicationDuplicateRisk: (
    organizationId: number,
    vehicleId: number,
    excludeJobId?: number,
  ) => (Record<string, unknown> & { message: string }) | null
}

export async function handleAutonomyPolicyRoute(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  auth: Auth,
  {
    db,
    send,
    jsonBody,
    isAdmin,
    activeSession,
    allowedExtensionAccount,
    jobsIncludeSoldVehicle,
    publicationDuplicateRisk,
  }: Dependencies,
) {
  const path = url.pathname
  const base = '/api/operations/autonomy'
  const extensionPath = '/api/extension/autonomy-policy'
  if (
    ![
      base,
      base + '/audit',
      base + '/activate',
      base + '/resume',
      base + '/dispatch',
      base + '/history',
      extensionPath,
    ].includes(path)
  )
    return false
  res.setHeader('Cache-Control', 'no-store')
  try {
    if (
      !activeSession() ||
      !db
        .prepare('SELECT id FROM users WHERE id=? AND organization_id=? AND active=1')
        .get(auth.userId, auth.organizationId)
    ) {
      send(res, 401, { error: 'Sessão ou vínculo organizacional inválido.' })
      return true
    }
    if (path === extensionPath) {
      if (req.method !== 'GET') {
        send(res, 405, { error: 'Método não permitido.' })
        return true
      }
      const raw = url.searchParams.get('accountId')
      const id = Number(raw)
      if (
        !raw ||
        !/^[1-9]\d*$/.test(raw) ||
        !Number.isSafeInteger(id) ||
        url.searchParams.getAll('accountId').length !== 1
      ) {
        send(res, 400, { error: 'Identificador de perfil inválido.' })
        return true
      }
      if (!allowedExtensionAccount(id, auth)) {
        send(res, 403, { error: 'Perfil não autorizado.' })
        return true
      }
      send(res, 200, autonomyProfilePolicy(db, auth.organizationId, id))
      return true
    }
    if (!isAdmin(auth)) {
      send(res, 403, { error: 'Somente administradores podem gerenciar a política de autonomia.' })
      return true
    }
    if (path === base + '/resume') {
      if (req.method !== 'POST') {
        send(res, 405, { error: 'Método não permitido.' })
        return true
      }
      const raw = await jsonBody(req, 32768)
      if (!activeSession()) {
        send(res, 401, { error: 'Sessão encerrada ou revogada.' })
        return true
      }
      send(
        res,
        200,
        requestVoluntaryPauseRelease(
          db,
          auth.organizationId,
          auth.userId,
          auth.sessionId,
          raw,
          () => activeSession() && isAdmin(auth),
        ),
      )
      return true
    }
    if (path === base + '/dispatch') {
      if (req.method !== 'POST') {
        send(res, 405, { error: 'Método não permitido.' })
        return true
      }
      const raw = await jsonBody(req, 4096)
      if (!activeSession()) {
        send(res, 401, { error: 'Sessão encerrada ou revogada.' })
        return true
      }
      send(
        res,
        200,
        issueManualExecutionCommand(
          db,
          auth.organizationId,
          auth.userId,
          auth.sessionId,
          raw,
          () => activeSession() && isAdmin(auth),
          { jobsIncludeSoldVehicle, publicationDuplicateRisk },
        ),
      )
      return true
    }
    if (path === base + '/history') {
      if (req.method !== 'GET') {
        send(res, 405, { error: 'Método não permitido.' })
        return true
      }
      const limit = Number(url.searchParams.get('limit') || 40)
      send(
        res,
        200,
        listCentralOrchestratorHistory(
          db,
          auth.organizationId,
          Number.isFinite(limit) ? limit : 40,
        ),
      )
      return true
    }
    if (path === base + '/activate') {
      if (req.method !== 'POST') {
        send(res, 405, { error: 'Método não permitido.' })
        return true
      }
      const raw = await jsonBody(req, 2048)
      if (!activeSession()) {
        send(res, 401, { error: 'Sessão encerrada ou revogada.' })
        return true
      }
      send(
        res,
        200,
        activateCentralManagement(
          db,
          auth.organizationId,
          auth.userId,
          raw,
          () => activeSession() && isAdmin(auth),
        ),
      )
      return true
    }
    if (req.method === 'GET') {
      send(
        res,
        200,
        path === base
          ? autonomyPolicyReport(db, auth.organizationId)
          : autonomyAudit(db, auth.organizationId),
      )
      return true
    }
    if (req.method === 'PATCH' && path === base) {
      const raw = await jsonBody(req, 32768)
      if (!activeSession()) {
        send(res, 401, { error: 'Sessão encerrada ou revogada.' })
        return true
      }
      send(
        res,
        200,
        updateAutonomyPolicy(
          db,
          auth.organizationId,
          auth.userId,
          raw,
          () => activeSession() && isAdmin(auth),
        ),
      )
      return true
    }
    send(res, 405, { error: 'Método não permitido.' })
    return true
  } catch (error) {
    if (!(error instanceof AutonomyPolicyError)) throw error
    send(res, error.status, { error: error.message })
    return true
  }
}
