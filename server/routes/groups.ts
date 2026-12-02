import {
  applyGroupCuration,
  previewGroupCuration,
  undoLastGroupCuration,
} from '../services/group-curation-worker.ts'
import {
  exportGroupsIntelligenceCsv,
  getGroupHistory,
  getGroupsIntelligence,
  updateGroupMetadata,
  type GroupsIntelligenceFilter,
} from '../services/group-intelligence.ts'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { DatabaseSync } from 'node:sqlite'

type AuthContext = { userId: number; organizationId: number }
type Group = {
  id: number
  name: string
  url: string
  groupKey: string
  active: number
  priority: number
  successCount: number
  failureCount: number
  lastFoundAt?: string
}
type Dependencies = {
  db: DatabaseSync
  send: (res: ServerResponse, status: number, data: unknown) => void
  jsonBody?: (req: IncomingMessage, maxBytes?: number) => Promise<unknown>
  isAdmin: (auth: AuthContext) => boolean
  marketplaceGroups: (organizationId: number, activeOnly?: boolean) => Group[]
  groupTarget: (group: Pick<Group, 'name' | 'url'>) => string
}

function parseIntelligenceFilters(url: URL): GroupsIntelligenceFilter {
  const allowedSorts = new Set([
    'members_desc',
    'members_asc',
    'growth_30d_desc',
    'publications_desc',
    'updated_desc',
    'priority_asc',
    'name_asc',
  ])
  const rawSort = String(url.searchParams.get('sortBy') || 'members_desc')
  const rawProfile = Number(url.searchParams.get('profileId'))
  const rawStaleDays = Number(url.searchParams.get('staleDays'))
  return {
    search: url.searchParams.get('search') || '',
    category: url.searchParams.get('category') || 'all',
    region: url.searchParams.get('region') || 'all',
    profileId: Number.isSafeInteger(rawProfile) && rawProfile > 0 ? rawProfile : null,
    staleOnly:
      url.searchParams.get('staleOnly') === '1' || url.searchParams.get('staleOnly') === 'true',
    sortBy: (allowedSorts.has(rawSort)
      ? rawSort
      : 'members_desc') as GroupsIntelligenceFilter['sortBy'],
    staleThresholdDays:
      Number.isSafeInteger(rawStaleDays) && rawStaleDays >= 1 && rawStaleDays <= 365
        ? rawStaleDays
        : undefined,
  }
}

export async function handleGroupsRoute(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  auth: AuthContext,
  { db, send, jsonBody, isAdmin }: Dependencies,
): Promise<boolean> {
  if (req.method === 'GET' && url.pathname === '/api/groups/intelligence') {
    const data = getGroupsIntelligence(db, auth.organizationId, parseIntelligenceFilters(url))
    send(res, 200, { ok: true, ...data })
    return true
  }
  if (req.method === 'GET' && url.pathname === '/api/groups/export.csv') {
    const data = getGroupsIntelligence(db, auth.organizationId, parseIntelligenceFilters(url))
    const csv = exportGroupsIntelligenceCsv(data)
    res.writeHead(200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': 'attachment; filename="autoflow-grupos.csv"',
      'Cache-Control': 'no-store',
    })
    res.end(csv)
    return true
  }
  const historyMatch = url.pathname.match(/^\/api\/groups\/(\d+)\/history$/)
  if (req.method === 'GET' && historyMatch) {
    const groupId = Number(historyMatch[1])
    const days = Number(url.searchParams.get('days')) || 90
    const history = getGroupHistory(db, auth.organizationId, groupId, days)
    if (!history) {
      send(res, 404, { error: 'Grupo não encontrado nesta empresa.' })
      return true
    }
    send(res, 200, { ok: true, ...history })
    return true
  }
  const metadataMatch = url.pathname.match(/^\/api\/groups\/(\d+)\/metadata$/)
  if (req.method === 'PATCH' && metadataMatch) {
    if (!isAdmin(auth)) {
      send(res, 403, { error: 'Somente administradores podem editar metadados de grupos.' })
      return true
    }
    if (!jsonBody) {
      send(res, 500, { error: 'Leitor de corpo JSON indisponível.' })
      return true
    }
    const groupId = Number(metadataMatch[1])
    const raw = (await jsonBody(req, 8192)) as Record<string, unknown> | null
    const updated = updateGroupMetadata(db, auth.organizationId, groupId, {
      category: raw?.category,
      city: raw?.city,
      state: raw?.state,
      active: raw?.active,
    })
    if (!updated) {
      send(res, 404, { error: 'Grupo não encontrado nesta empresa.' })
      return true
    }
    send(res, 200, { ok: true, group: updated })
    return true
  }
  if (req.method === 'GET' && url.pathname === '/api/groups/curated') {
    // Ignore caller-supplied locations: only the company default is authoritative.
    const preview = previewGroupCuration(db, auth.organizationId)
    send(res, 200, { ok: true, ...preview })
    return true
  }
  if (req.method === 'POST' && url.pathname === '/api/groups/auto-curate') {
    if (!isAdmin(auth)) {
      send(res, 403, { error: 'Somente administradores podem reorganizar grupos.' })
      return true
    }
    const digest = url.searchParams.get('previewDigest')
    if (!digest || !/^[a-f0-9]{64}$/.test(digest)) {
      send(res, 428, { error: 'Consulte e confirme a prévia antes de reorganizar.' })
      return true
    }
    try {
      const result = applyGroupCuration(db, auth.organizationId, digest)
      send(res, 200, { ok: true, ...result })
    } catch (error) {
      send(res, 409, {
        error: error instanceof Error ? error.message : 'A prévia está desatualizada.',
      })
    }
    return true
  }
  if (req.method === 'POST' && url.pathname === '/api/groups/undo-curation') {
    if (!isAdmin(auth)) {
      send(res, 403, { error: 'Somente administradores podem desfazer reorganizações.' })
      return true
    }
    try {
      send(res, 200, undoLastGroupCuration(db, auth.organizationId))
    } catch (error) {
      send(res, 409, { error: error instanceof Error ? error.message : 'Não é possível desfazer.' })
    }
    return true
  }
  return false
}
