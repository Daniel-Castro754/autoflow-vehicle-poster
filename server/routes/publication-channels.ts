import type { IncomingMessage, ServerResponse } from 'node:http'
import type { DatabaseSync } from 'node:sqlite'
import {
  ChannelError,
  channels,
  stockSnapshot,
  type Channel,
} from '../services/channel-providers.ts'
import type { createChannelManager } from '../services/channel-manager.ts'
import { businessDate } from '../lib/timezone.ts'

export async function handlePublicationChannels(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  auth: { organizationId: number; userId: number },
  deps: {
    db: DatabaseSync
    channelsManager: ReturnType<typeof createChannelManager>
    admin: boolean
    session: () => boolean
    send: (res: ServerResponse, status: number, data: unknown) => void
    jsonBody: (req: IncomingMessage, max?: number) => Promise<unknown>
  },
) {
  const match = url.pathname.match(
    /^\/api\/publication-channels\/(calendar|targets|preview|schedule|cancel|recheck)$/,
  )
  if (!match) return false
  const { db, channelsManager: manager, admin, session, jsonBody, send } = deps
  const reply = (status: number, value: unknown) => {
    send(res, status, value)
    return true
  }
  res.setHeader('Cache-Control', 'no-store')
  const org = auth.organizationId
  if (!admin || !session()) return reply(403, { error: 'Acesso restrito à administração.' })
  try {
    const route = match[1]
    if (route === 'calendar' && req.method === 'GET') {
      return reply(
        200,
        manager.calendar(
          org,
          url.searchParams.get('month') || businessDate(Date.now())!.slice(0, 7),
        ),
      )
    }
    if (manager.org !== org) return reply(403, { error: 'Os canais externos estão desativados.' })
    if (route === 'targets' && req.method === 'GET') return reply(200, await manager.destinations())
    if (req.method !== 'POST') return reply(405, { error: 'Método inválido.' })
    const input = await jsonBody(req, 4096)
    if (!input || typeof input !== 'object') throw new ChannelError('invalid_input')
    const body = input as Record<string, unknown>
    if (!session()) return reply(403, { error: 'Sessão encerrada.' })
    if (route === 'cancel' || route === 'recheck') {
      manager.modify(auth.userId, Number(body.id), route)
      return reply(200, { ok: true })
    }
    const provider = String(body.provider) as Channel
    const vehicleId = Number(body.vehicleId)
    if (!channels.includes(provider) || !Number.isSafeInteger(vehicleId))
      throw new ChannelError('invalid_input')
    if (route === 'preview') {
      const data = stockSnapshot(db, org, vehicleId, provider)
      return reply(200, {
        caption: data.caption,
        snapshot: data.hash,
        photos: data.photos.map((photo) => '/uploads/' + photo.name),
      })
    }
    if (route === 'schedule' && body.confirm === true && typeof body.destination === 'string') {
      const { targets } = await manager.destinations()
      if (!targets.some((t) => t.provider === provider && t.destination === body.destination))
        throw new ChannelError('permission_missing')
      if (!session()) return reply(403, { error: 'Sessão encerrada.' })
      const id = manager.schedule(auth.userId, {
        provider,
        destination: body.destination,
        vehicleId,
        scheduledAt: Number(body.scheduledAt),
        snapshot: String(body.snapshot || ''),
        confirmed: true,
      })
      return reply(201, { id })
    }
    throw new ChannelError('approval_required')
  } catch (error) {
    if (!(error instanceof ChannelError)) throw error
    const messages: Record<string, string> = {
      duplicate: 'Este veículo já tem uma divulgação neste destino.',
      approval_required: 'A central precisa estar habilitada e o agendamento exige autorização.',
      stock_changed: 'Os dados ou as fotos mudaram. Confira a prévia novamente.',
      jpeg_required: 'Selecione fotos em JPEG para o Instagram.',
      invalid_date: 'Escolha um horário futuro nos próximos 366 dias.',
      permission_missing: 'O destino não está autorizado.',
      state_changed: 'A situação do envio mudou. Atualize a agenda.',
      photos_unavailable: 'Confira as fotos selecionadas para este veículo.',
      stock_unavailable: 'O veículo precisa estar pronto, disponível e com preço.',
    }
    return reply(409, {
      code: error.message,
      error: messages[error.message] || 'Não foi possível efetuar a operação.',
    })
  }
}
