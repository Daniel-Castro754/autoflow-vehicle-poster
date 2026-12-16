import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { validateTelegramDestination, validateWebhookAddress } from './alert-secrets.ts'
import { encryptCredential, decryptCredential, isEncryptedCredential } from './credential-vault.ts'
import { selectedPublicationPhotoIds } from './photo-curation.ts'

export const channels = ['facebook_page', 'instagram', 'telegram'] as const
export type Channel = (typeof channels)[number]
export type Target = { provider: Channel; destination: string; label: string }
export type ChannelConfig = {
  org: number
  uploads: string
  pages: string[]
  appId: string
  appSecret: string
  userToken: string
  publicMedia: string
  bot: string
  chat: string
  hook: string
  signingKey: string
}

export function channelConfig(uploads: string, env = process.env): ChannelConfig {
  const org = Number(env.AUTOFLOW_CHANNEL_ORG_ID)
  const base = {
    org: Number.isSafeInteger(org) && org > 0 ? org : 0,
    uploads,
    pages: [
      ...new Set(
        (env.AUTOFLOW_META_PAGE_IDS || '')
          .split(',')
          .map((v) => v.trim())
          .filter((v) => /^[1-9]\d{0,24}$/.test(v)),
      ),
    ],
    appId: env.AUTOFLOW_META_APP_ID || '',
    appSecret: env.AUTOFLOW_META_APP_SECRET || '',
    userToken: env.AUTOFLOW_META_USER_TOKEN || '',
    publicMedia: '',
    bot: env.AUTOFLOW_CHANNEL_BOT_TOKEN || '',
    chat: env.AUTOFLOW_CHANNEL_CHAT_ID || '',
    hook: '',
    signingKey: env.AUTOFLOW_PUBLICATION_WEBHOOK_KEY || '',
  }
  try {
    validateTelegramDestination(base.bot, base.chat)
    if (!/^-?[1-9]\d{0,18}$/.test(base.chat)) base.chat = ''
  } catch {
    base.chat = ''
  }
  try {
    const origin = validateWebhookAddress(env.AUTOFLOW_INSTAGRAM_MEDIA_ORIGIN || '')
    if (origin && new URL(origin).origin + '/' === origin) base.publicMedia = origin
  } catch {
    base.publicMedia = ''
  }
  try {
    if (base.signingKey.length >= 32)
      base.hook = validateWebhookAddress(env.AUTOFLOW_PUBLICATION_WEBHOOK || '')
  } catch {
    base.hook = ''
  }
  return base
}
export class ChannelError extends Error {}
export function digest(value: string | Uint8Array) {
  return createHash('sha256').update(value).digest('hex')
}
type Photo = { id: number; name: string; mime: string; hash: string }
export function stockSnapshot(db: DatabaseSync, org: number, vehicleId: number, provider: Channel) {
  const row = db
    .prepare(
      `SELECT year,make,model,trim,price,km,updated_at FROM vehicles
    WHERE organization_id=? AND id=? AND status='Pronto' AND sold_at IS NULL AND price>0`,
    )
    .get(org, vehicleId)
  if (!row) throw new ChannelError('stock_unavailable')
  let selected: number[]
  try {
    selected = selectedPublicationPhotoIds(db, org, vehicleId)
  } catch {
    throw new ChannelError('photos_unavailable')
  }
  if (!selected.length) throw new ChannelError('photos_unavailable')
  const find = db.prepare(
    'SELECT id,file_name name,mime_type mime,content_hash hash FROM vehicle_images WHERE organization_id=? AND vehicle_id=? AND id=?',
  )
  const photos = selected.slice(0, provider === 'telegram' ? 1 : 10).map((id) => {
    const photo = find.get(org, vehicleId, id) as Photo | undefined
    if (
      !photo ||
      !/^[a-f0-9]{24}\.(?:jpe?g|png|webp)$/.test(photo.name) ||
      !/^[a-f0-9]{64}$/.test(photo.hash)
    )
      throw new ChannelError('photos_unavailable')
    if (provider === 'instagram' && photo.mime !== 'image/jpeg')
      throw new ChannelError('jpeg_required')
    return photo
  })
  const caption =
    [row.make, row.model, row.trim, row.year].filter(Boolean).join(' ') +
    '\n' +
    Number(row.price).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }) +
    ' · ' +
    Number(row.km).toLocaleString('pt-BR') +
    ' km'
  if (caption.length > 1024) throw new ChannelError('stock_unavailable')
  return { photos, caption, hash: digest(JSON.stringify({ row, photos, caption })) }
}
type Stock = ReturnType<typeof stockSnapshot>
export type ExternalTask = {
  provider: Channel
  destination: string
  media: string[]
  container: string
  remote_id: string
}
type Page = {
  id: string
  name: string
  access_token: string
  tasks: string[]
  instagram_business_account?: { id: string }
}
type GraphResult = {
  id?: string
  owner?: { id: string }
  from?: { id: string }
  permalink?: string
  permalink_url?: string
  is_published?: boolean
  status_code?: string
  data?: Page[]
  paging?: { next?: string; cursors?: { after?: string } }
  access_token?: string
  expires_in?: number
  error?: { code?: number }
  ok?: boolean
  result?: { message_id?: number; chat?: { id?: number } }
}
const graph = 'https://graph.facebook.com/v27.0/'
const expectId = (value?: string) => {
  if (!value || !/^[1-9]\d{0,32}$/.test(value)) throw new ChannelError('unverified_response')
  return value
}
function safeLink(value: string | undefined, domain: string) {
  if (!value) throw new ChannelError('unverified_response')
  const url = new URL(value)
  if (
    url.protocol !== 'https:' ||
    ![domain, 'www.' + domain].includes(url.hostname) ||
    url.username ||
    url.password ||
    url.port
  )
    throw new ChannelError('unverified_response')
  const publicLink = new URL(url.origin + url.pathname)
  for (const field of ['story_fbid', 'id', 'fbid']) {
    const val = url.searchParams.get(field)
    if (val && /^[a-zA-Z0-9]+$/.test(val)) publicLink.searchParams.set(field, val)
  }
  return publicLink.toString()
}

export function createProviders(db: DatabaseSync, cfg: ChannelConfig, request = fetch) {
  async function call(
    url: string,
    token: string,
    body?: FormData | URLSearchParams,
  ): Promise<GraphResult> {
    const response = await request(url, {
      method: body ? 'POST' : 'GET',
      headers: token ? { Authorization: 'Bearer ' + token } : {},
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(20000),
    })
    const data = (await response.json()) as GraphResult
    if (response.status === 401 || data.error?.code === 190)
      throw new ChannelError('reauthenticate')
    if (!response.ok || data.error || data.ok === false) throw new ChannelError('provider_rejected')
    return data
  }
  let refreshing: Promise<string> | undefined
  async function resolveToken() {
    if (!cfg.appId || !cfg.userToken || !cfg.appSecret || !cfg.pages.length)
      throw new ChannelError('provider_disabled')
    const source = digest(JSON.stringify([cfg.appId, cfg.userToken]))
    const cached = db
      .prepare(
        'SELECT encrypted_token token,expires_at expiry FROM channel_meta_credentials WHERE organization_id=? AND source_hash=?',
      )
      .get(cfg.org, source)
    if (
      cached &&
      Number(cached.expiry) > Date.now() + 86400000 &&
      isEncryptedCredential(String(cached.token))
    ) {
      return decryptCredential(String(cached.token), cfg.org, 'channel_meta_token')
    }
    // Exchange only an operator-provisioned User token. Never try to renew a revoked grant.
    const params = new URLSearchParams({
      grant_type: 'fb_exchange_token',
      client_id: cfg.appId,
      client_secret: cfg.appSecret,
      fb_exchange_token: cfg.userToken,
    })
    const token = await call(graph + 'oauth/access_token?' + params, '')
    if (
      !token.access_token ||
      !Number.isSafeInteger(token.expires_in) ||
      Number(token.expires_in) <= 0
    )
      throw new ChannelError('reauthenticate')
    db.prepare(
      `INSERT INTO channel_meta_credentials(organization_id,source_hash,encrypted_token,expires_at) VALUES(?,?,?,?)
      ON CONFLICT(organization_id) DO UPDATE SET source_hash=excluded.source_hash,encrypted_token=excluded.encrypted_token,expires_at=excluded.expires_at`,
    ).run(
      cfg.org,
      source,
      encryptCredential(token.access_token, cfg.org, 'channel_meta_token'),
      Date.now() + Number(token.expires_in) * 1000,
    )
    return token.access_token
  }
  async function pages() {
    const token = await (refreshing ??= resolveToken().finally(() => {
      refreshing = undefined
    }))
    const eligible: Page[] = []
    let cursor = ''
    for (let i = 0; i < 10; i++) {
      const params = new URLSearchParams({
        fields:
          'id,name,tasks,access_token' + (cfg.publicMedia ? ',instagram_business_account' : ''),
        limit: '100',
      })
      if (cursor) params.set('after', cursor)
      const result = await call(graph + 'me/accounts?' + params, token)
      for (const page of result.data || []) {
        if (
          cfg.pages.includes(page.id) &&
          page.access_token &&
          Array.isArray(page.tasks) &&
          ['CREATE_CONTENT', 'MANAGE', 'MODERATE'].every((task) => page.tasks.includes(task))
        )
          eligible.push(page)
      }
      cursor = result.paging?.cursors?.after || ''
      if (!cursor || !result.paging?.next) break
    }
    return { eligible, token }
  }
  async function destinations() {
    const targets: Target[] = []
    let metaIssue = ''
    if (cfg.bot && cfg.chat)
      targets.push({ provider: 'telegram', destination: cfg.chat, label: 'Telegram ' + cfg.chat })
    if (cfg.pages.length) {
      try {
        const { eligible } = await pages()
        if (!eligible.length) metaIssue = 'permission_missing'
        for (const page of eligible) {
          targets.push({ provider: 'facebook_page', destination: page.id, label: page.name })
          const ig = page.instagram_business_account?.id
          if (cfg.publicMedia && ig && /^[1-9]\d+$/.test(ig))
            targets.push({ provider: 'instagram', destination: ig, label: page.name + ' · ' + ig })
        }
      } catch (error) {
        metaIssue = error instanceof ChannelError ? error.message : 'provider_unavailable'
      }
    }
    return { targets, metaIssue }
  }
  async function photoForm(photo: Photo, field: string) {
    const bytes = await readFile(join(cfg.uploads, photo.name))
    if (digest(bytes) !== photo.hash) throw new ChannelError('stock_changed')
    const form = new FormData()
    form.set(field, new Blob([new Uint8Array(bytes)], { type: photo.mime }), photo.name)
    return form
  }
  // A step has at most one external write. The caller must checkpoint the stage
  // before a final effect. Uploading unpublished photos does not submit a post.
  async function step(
    job: ExternalTask,
    stock: Stock | null,
    beforeSend: () => void,
    beforeUpload: () => void,
  ) {
    const { provider, destination, media, container, remote_id: remote } = job
    if (provider === 'telegram') {
      if (!cfg.bot || !cfg.chat || cfg.chat !== destination || !stock || remote)
        throw new ChannelError('provider_disabled')
      const form = await photoForm(stock.photos[0], 'photo')
      form.set('caption', stock.caption)
      form.set('chat_id', destination)
      beforeSend()
      const data = await call('https://api.telegram.org/bot' + cfg.bot + '/sendPhoto', '', form)
      if (!data.ok || String(data.result?.chat?.id) !== destination)
        throw new ChannelError('unverified_response')
      return { status: 'confirmed', remote: expectId(String(data.result?.message_id)) }
    }
    const ig = provider === 'instagram'
    const { eligible, token } = await pages()
    const page = eligible.find(
      (p) => (ig ? p.instagram_business_account?.id : p.id) === destination,
    )
    if (!page || (ig && !cfg.publicMedia)) throw new ChannelError('permission_missing')
    const auth = ig ? token : page.access_token
    if (remote) {
      const result = await call(
        graph +
          remote +
          '?fields=' +
          (ig ? 'id,permalink,owner' : 'id,permalink_url,from,is_published'),
        auth,
      )
      if (
        result.id !== remote ||
        (ig
          ? result.owner?.id !== destination
          : result.is_published !== true || result.from?.id !== destination)
      )
        throw new ChannelError('unverified_response')
      return {
        status: 'confirmed',
        remote,
        link: safeLink(
          ig ? result.permalink : result.permalink_url,
          ig ? 'instagram.com' : 'facebook.com',
        ),
      }
    }
    if (!stock) throw new ChannelError('stock_unavailable')
    const { photos, caption } = stock
    if (media.length < photos.length) {
      const photo = photos[media.length]
      let body: URLSearchParams | FormData
      if (ig) {
        body = new URLSearchParams({ image_url: cfg.publicMedia + 'uploads/' + photo.name })
        if (photos.length > 1) body.set('is_carousel_item', 'true')
        else body.set('caption', caption)
      } else {
        body = await photoForm(photo, 'source')
        body.set('published', 'false')
      }
      beforeUpload()
      const result = await call(graph + destination + (ig ? '/media' : '/photos'), auth, body)
      const id = expectId(result.id)
      if (media.includes(id)) throw new ChannelError('unverified_response')
      return { status: 'preparing', media: [...media, id] }
    }
    if (ig) {
      const id = container || media[0]
      for (const ref of container ? [container] : media) {
        const state = await call(graph + expectId(ref) + '?fields=status_code', auth)
        if (state.id !== ref || state.status_code !== 'FINISHED')
          throw new ChannelError(
            state.status_code === 'IN_PROGRESS' ? 'processing' : 'media_unavailable',
          )
      }
      if (!container && photos.length > 1) {
        beforeUpload()
        const data = await call(
          graph + destination + '/media',
          auth,
          new URLSearchParams({ media_type: 'CAROUSEL', children: media.join(','), caption }),
        )
        return { status: 'preparing', container: expectId(data.id) }
      }
      beforeSend()
      const result = await call(
        graph + destination + '/media_publish',
        auth,
        new URLSearchParams({ creation_id: id }),
      )
      return { status: 'confirming', remote: expectId(result.id) }
    }
    const body = new URLSearchParams({
      message: caption,
      attached_media: JSON.stringify(media.map((media_fbid) => ({ media_fbid }))),
    })
    beforeSend()
    const result = await call(graph + destination + '/feed', auth, body)
    if (!result.id?.startsWith(destination + '_') || result.id.split('_').length !== 2)
      throw new ChannelError('unverified_response')
    expectId(result.id.split('_')[1])
    return { status: 'confirming', remote: result.id }
  }
  return { destinations, step }
}
