import type { IncomingMessage, ServerResponse } from 'node:http'
import type { DatabaseSync } from 'node:sqlite'
import {
  CampaignError,
  cancelCampaign,
  getCampaignDetail,
  getCampaignsOverview,
  launchImmediateCampaign,
  previewCampaignLaunch,
  reconcileCampaignReservations,
  saveCampaignSettings,
  type CampaignLaunchDeps,
} from '../services/campaign-distribution.ts'

type AuthContext = { userId: number; organizationId: number }

type CampaignRouteDeps = CampaignLaunchDeps & {
  db: DatabaseSync
  send: (res: ServerResponse, status: number, data: unknown) => void
  jsonBody: (req: IncomingMessage, maxBytes?: number) => Promise<unknown>
}

function parseQueryIntList(raw: string | null): number[] | undefined {
  if (!raw || !raw.trim()) return undefined
  const list = raw
    .split(',')
    .map((part) => Number(part.trim()))
    .filter((id) => Number.isSafeInteger(id) && id > 0)
  return list.length ? [...new Set(list)] : undefined
}

export async function handleCampaignsRoute(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  auth: AuthContext,
  deps: CampaignRouteDeps,
): Promise<boolean> {
  const { db, send, jsonBody } = deps

  try {
    if (req.method === 'GET' && url.pathname === '/api/campaigns/overview') {
      const overview = getCampaignsOverview(db, auth.organizationId, {
        groupTarget: deps.groupTarget,
      })
      send(res, 200, { ok: true, ...overview })
      return true
    }

    if (req.method === 'GET' && url.pathname === '/api/campaigns/preview') {
      const accountIds = parseQueryIntList(url.searchParams.get('accountIds'))
      const vehicleIds = parseQueryIntList(url.searchParams.get('vehicleIds'))
      const strategy = url.searchParams.get('strategy') || undefined
      const maxRaw = url.searchParams.get('maxGroupsPerJob')
      const maxGroupsPerJob = maxRaw !== null && maxRaw !== '' ? Number(maxRaw) : undefined
      const triggerSource = url.searchParams.get('triggerSource') || undefined
      const preview = previewCampaignLaunch(
        db,
        auth,
        { accountIds, vehicleIds, strategy, maxGroupsPerJob, triggerSource },
        deps,
      )
      send(res, 200, { ok: true, preview })
      return true
    }

    if (req.method === 'POST' && url.pathname === '/api/campaigns/launch') {
      const raw = (await jsonBody(req, 65536)) as Record<string, unknown>
      const result = launchImmediateCampaign(db, auth, raw || {}, deps)
      send(res, result.idempotent ? 200 : 201, result)
      return true
    }

    if (req.method === 'PATCH' && url.pathname === '/api/campaigns/settings') {
      if (!deps.isAdmin(auth)) {
        send(res, 403, {
          error: 'Somente administradores podem alterar pesos e estratégia de campanha.',
        })
        return true
      }
      const raw = await jsonBody(req, 16384)
      const settings = saveCampaignSettings(db, auth.organizationId, auth.userId, raw)
      send(res, 200, { ok: true, settings })
      return true
    }

    if (req.method === 'POST' && url.pathname === '/api/campaigns/reconcile') {
      if (!deps.isAdmin(auth)) {
        send(res, 403, {
          error: 'Somente administradores podem reconciliar reservas de campanhas.',
        })
        return true
      }
      const summary = reconcileCampaignReservations(db, auth.organizationId)
      send(res, 200, { ok: true, ...summary })
      return true
    }

    const cancelMatch = url.pathname.match(/^\/api\/campaigns\/(\d+)\/cancel$/)
    if (req.method === 'POST' && cancelMatch) {
      const campaignId = Number(cancelMatch[1])
      const result = cancelCampaign(db, auth, campaignId, deps)
      send(res, 200, result)
      return true
    }

    const detailMatch = url.pathname.match(/^\/api\/campaigns\/(\d+)$/)
    if (req.method === 'GET' && detailMatch) {
      const campaignId = Number(detailMatch[1])
      const campaign = getCampaignDetail(db, auth.organizationId, campaignId)
      if (!campaign) {
        send(res, 404, { error: 'Campanha não encontrada.' })
        return true
      }
      send(res, 200, { ok: true, campaign })
      return true
    }
  } catch (error) {
    if (error instanceof CampaignError) {
      send(res, error.status, {
        error: error.message,
        code: error.code,
        ...(error.details || {}),
      })
      return true
    }
    throw error
  }

  return false
}
