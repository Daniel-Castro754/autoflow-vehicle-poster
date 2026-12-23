import type { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { businessDate, localInstant, SCHEDULE_TIMEZONE } from '../lib/timezone.ts'
import { logger } from '../lib/logger.ts'
import {
  ChannelError,
  channels,
  createProviders,
  stockSnapshot,
  type ChannelConfig,
  type Channel,
  type ExternalTask,
} from './channel-providers.ts'
import { publicationWebhooks } from './publication-webhooks.ts'

type Job = Omit<ExternalTask, 'media'> & {
  id: number
  vehicle_id: number
  authorized_by: number
  status: string
  snapshot_hash: string
  scheduled_at: number
  media: string
  attempts: number
}
type Approval = {
  provider: Channel
  destination: string
  vehicleId: number
  scheduledAt: number
  confirmed: boolean
  snapshot: string
}
const leaseMs = 90000

export function createChannelManager(
  db: DatabaseSync,
  cfg: ChannelConfig,
  request = fetch,
  clock = Date.now,
) {
  const { org } = cfg
  const providers = createProviders(db, cfg, request)
  let webhook: ReturnType<typeof publicationWebhooks>
  let timer: ReturnType<typeof setInterval> | undefined
  let stopped = false
  const policy = () =>
    db
      .prepare(
        `SELECT s.daily_limit cap FROM autonomy_policies p JOIN organization_settings s ON s.organization_id=p.organization_id
    WHERE p.organization_id=? AND p.central_managed=1 AND p.enabled=1 AND s.auto_publish=1 AND s.daily_limit>0`,
      )
      .get(org)
  function admin(userId: number) {
    if (
      !org ||
      !db
        .prepare(
          "SELECT 1 FROM users WHERE id=? AND organization_id=? AND role='admin' AND active=1",
        )
        .get(userId, org)
    )
      throw new ChannelError('permission_missing')
  }
  function approvedStock(vehicle: number, provider: Channel, hash: string) {
    const data = stockSnapshot(db, org, vehicle, provider)
    if (!hash || hash !== data.hash) throw new ChannelError('stock_changed')
    return data
  }
  function schedule(userId: number, b: Approval) {
    admin(userId)
    if (!b.confirmed || !channels.includes(b.provider) || !policy())
      throw new ChannelError('approval_required')
    const now = clock()
    if (
      !Number.isSafeInteger(b.scheduledAt) ||
      b.scheduledAt < now ||
      b.scheduledAt > now + 366 * 86400000
    )
      throw new ChannelError('invalid_date')
    approvedStock(b.vehicleId, b.provider, b.snapshot)
    const result = db
      .prepare(
        `INSERT OR IGNORE INTO channel_publications
      (organization_id,vehicle_id,provider,destination,authorized_by,snapshot_hash,scheduled_at,next_at,updated_at,created_at)
      VALUES(?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        org,
        b.vehicleId,
        b.provider,
        b.destination,
        userId,
        b.snapshot,
        b.scheduledAt,
        b.scheduledAt,
        now,
        now,
      )
    if (!result.changes) throw new ChannelError('duplicate')
    return Number(result.lastInsertRowid)
  }
  function modify(userId: number, id: number, action: 'cancel' | 'recheck') {
    admin(userId)
    const now = clock()
    const result =
      action === 'cancel'
        ? db
            .prepare(
              `UPDATE channel_publications SET status='canceled',owner='',updated_at=?
        WHERE organization_id=? AND id=? AND status IN ('scheduled','preparing') AND sent_at IS NULL`,
            )
            .run(now, org, id)
        : db
            .prepare(
              `UPDATE channel_publications SET status='confirming',updated_at=?,next_at=?,owner='',attempts=0
        WHERE organization_id=? AND id=? AND status='review' AND remote_id<>'' AND provider<>'telegram' AND workflow_version=1`,
            )
            .run(now, now, org, id)
    if (!result.changes) throw new ChannelError('state_changed')
  }
  async function advance(provider: Channel) {
    if (!org || stopped) return
    const now = clock()
    // A crash in this state is ambiguous even if we did not receive a remote ID.
    db.prepare(
      `UPDATE channel_publications SET status='review',owner='',reason='delivery_unknown',updated_at=?
      WHERE organization_id=? AND provider=? AND status='sending' AND heartbeat<=?`,
    ).run(now, org, provider, now - leaseMs)
    const owner = randomUUID()
    const claimed = db
      .prepare(
        `UPDATE channel_publications SET owner=?,heartbeat=?,updated_at=?,
      status=CASE WHEN status='scheduled' THEN 'preparing' ELSE status END
      WHERE id=(SELECT id FROM channel_publications WHERE organization_id=? AND provider=? AND workflow_version=1
        AND next_at<=? AND (owner='' OR heartbeat<=?) AND (status='confirming' OR (status IN ('scheduled','preparing') AND sent_at IS NULL AND ?=1))
        ORDER BY next_at,id LIMIT 1) RETURNING *`,
      )
      .get(owner, now, now, org, provider, now, now - leaseMs, policy() ? 1 : 0) as Job | undefined
    if (!claimed) return
    const job = claimed
    const confirming = job.status === 'confirming'
    let sending = false
    function revalidate() {
      const live = policy()
      if (stopped || !live) throw new ChannelError('paused')
      admin(job.authorized_by)
      if (clock() > job.scheduled_at + 3600000) throw new ChannelError('schedule_expired')
      return approvedStock(job.vehicle_id, provider, job.snapshot_hash)
    }
    const beforeUpload = () => {
      revalidate()
      if (
        !db
          .prepare(
            "SELECT 1 FROM channel_publications WHERE organization_id=? AND id=? AND owner=? AND status='preparing' AND heartbeat>? AND sent_at IS NULL",
          )
          .get(org, job.id, owner, clock() - leaseMs)
      )
        throw new ChannelError('state_changed')
    }
    const fence = () => {
      if (confirming || sending) throw new ChannelError('delivery_unknown')
      db.exec('BEGIN IMMEDIATE')
      try {
        revalidate()
        const sent = db
          .prepare(
            `SELECT COUNT(*) n FROM channel_publications WHERE organization_id=? AND provider=? AND destination=?
          AND sent_at IS NOT NULL AND autoflow_day(datetime(sent_at/1000,'unixepoch'))=?`,
          )
          .get(org, provider, job.destination, businessDate(clock()))
        if (Number(sent?.n) >= Number(policy()?.cap)) throw new ChannelError('limit_reached')
        const check = db
          .prepare(
            `UPDATE channel_publications SET status='sending',sent_at=?,heartbeat=?,updated_at=?
          WHERE organization_id=? AND id=? AND owner=? AND status='preparing' AND sent_at IS NULL AND heartbeat>?`,
          )
          .run(clock(), clock(), clock(), org, job.id, owner, clock() - leaseMs)
        if (!check.changes) throw new ChannelError('state_changed')
        db.exec('COMMIT')
        sending = true
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    }
    try {
      if (confirming && !job.remote_id) throw new ChannelError('delivery_unknown')
      const stock = confirming ? null : revalidate()
      const result = await providers.step(
        { ...job, media: JSON.parse(job.media) as string[] },
        stock,
        fence,
        beforeUpload,
      )
      if (!confirming && result.status !== 'preparing' && !sending)
        throw new ChannelError('delivery_unknown')
      const end = clock()
      db.prepare(
        `UPDATE channel_publications SET status=?,media=?,container=?,remote_id=?,permalink=?,owner='',heartbeat=?,
        updated_at=?,next_at=?,attempts=0,reason='' WHERE organization_id=? AND id=? AND owner=?`,
      ).run(
        result.status,
        result.media ? JSON.stringify(result.media) : job.media,
        result.container ?? job.container,
        result.remote ?? job.remote_id,
        result.link ?? '',
        end,
        end,
        end + (result.status === 'confirming' ? 15000 : 0),
        org,
        job.id,
        owner,
      )
    } catch (error) {
      const reason = error instanceof ChannelError ? error.message : 'provider_unavailable'
      const tries = job.attempts + 1
      const retry =
        !sending &&
        (confirming || ['provider_unavailable', 'processing', 'paused'].includes(reason)) &&
        tries < (confirming ? 6 : 4)
      const state = retry
        ? job.status
        : sending || confirming || reason === 'delivery_unknown'
          ? 'review'
          : 'failed'
      db.prepare(
        `UPDATE channel_publications SET status=?,reason=?,attempts=?,next_at=?,heartbeat=?,updated_at=?,owner=''
        WHERE organization_id=? AND id=? AND owner=?`,
      ).run(
        state,
        reason,
        tries,
        clock() + 30000 * 2 ** (tries - 1),
        clock(),
        clock(),
        org,
        job.id,
        owner,
      )
    }
  }
  function calendar(scope: number, month: string) {
    if (!/^20\d\d-(0[1-9]|1[0-2])$/.test(month)) throw new ChannelError('invalid_date')
    const day = new Date(month + '-01T00:00:00Z')
    const start = localInstant(day, 0).getTime()
    day.setUTCMonth(day.getUTCMonth() + 1)
    const end = localInstant(day, 0).getTime()
    const entries = db
      .prepare(
        `SELECT c.id,c.provider,c.destination,c.scheduled_at atMs,c.status,c.reason,c.permalink,
      c.remote_id remoteId,COALESCE(v.make||' '||v.model||' '||v.year,'Veículo removido') vehicle
      FROM channel_publications c LEFT JOIN vehicles v ON v.id=c.vehicle_id AND v.organization_id=c.organization_id
      WHERE c.organization_id=? AND c.scheduled_at>=? AND c.scheduled_at<?
      UNION ALL SELECT j.id,'marketplace',COALESCE(a.label,''),unixepoch(COALESCE(j.scheduled_at,j.created_at))*1000,
        CASE WHEN j.status='completed' AND EXISTS(SELECT 1 FROM publication_listing_ledger l
           WHERE l.publication_job_id=j.id AND l.organization_id=j.organization_id AND l.status='active' AND l.external_listing_id IS NOT NULL)
           AND CASE WHEN json_valid(j.fill_report) THEN
             json_extract(j.fill_report,'$.listingState')='active'
             AND json_extract(j.fill_report,'$.clickDispatched')=1
             AND json_extract(j.fill_report,'$.published')=1
           ELSE 0 END
           THEN 'confirmed' ELSE j.status END,'','','',v.make||' '||v.model||' '||v.year
        FROM publication_jobs j JOIN vehicles v ON v.id=j.vehicle_id AND v.organization_id=j.organization_id
        LEFT JOIN social_accounts a ON a.id=j.social_account_id AND a.organization_id=j.organization_id
        WHERE j.organization_id=? AND unixepoch(COALESCE(j.scheduled_at,j.created_at))*1000>=? AND unixepoch(COALESCE(j.scheduled_at,j.created_at))*1000<?
        ORDER BY atMs,1`,
      )
      .all(scope, start, end, scope, start, end)
    const metrics = ['marketplace', ...channels].map((provider) => {
      const jobs = entries.filter((e) => e.provider === provider)
      const count = (...states: string[]) =>
        jobs.filter((e) => states.includes(String(e.status))).length
      return {
        provider,
        total: jobs.length,
        confirmed: count('confirmed'),
        pending: count('scheduled', 'preparing', 'sending', 'confirming', 'pending', 'filling'),
        review: count('review', 'awaiting_confirmation', 'completed'),
        failed: count('failed', 'error'),
        canceled: count('canceled'),
      }
    })
    const configured = org === scope
    const inventory = configured
      ? db
          .prepare(
            "SELECT id,year,make,model,trim FROM vehicles WHERE organization_id=? AND status='Pronto' AND sold_at IS NULL AND price>0 ORDER BY id DESC",
          )
          .all(scope)
      : []
    const webhooks =
      configured && cfg.hook
        ? db
            .prepare(
              'SELECT count(*) total, count(delivered_at) delivered, COUNT(CASE WHEN delivered_at IS NULL AND attempts>=6 THEN 1 END) exhausted FROM publication_webhooks WHERE organization_id=?',
            )
            .get(scope)
        : null
    return {
      entries,
      month,
      metrics,
      inventory,
      timezone: SCHEDULE_TIMEZONE,
      configured,
      enabled: configured && !!policy(),
      webhooks,
    }
  }
  function start() {
    if (!org || timer) return
    webhook = publicationWebhooks(db, cfg, request)
    const busy = new Set<string>()
    const tick = async (key: string, run: () => Promise<unknown>) => {
      if (busy.has(key) || stopped) return
      busy.add(key)
      try {
        await run()
      } catch {
        logger.warn('Channels', 'Falha no monitor de canais. A fila será reavaliada.', {
          channel: key,
        })
      } finally {
        busy.delete(key)
      }
    }
    timer = setInterval(() => {
      for (const provider of channels) void tick(provider, () => advance(provider))
      if (webhook) void tick('webhook', webhook)
    }, 15000)
    timer.unref()
  }
  function stop() {
    stopped = true
    if (timer) clearInterval(timer)
  }
  return {
    start,
    stop,
    advance,
    calendar,
    schedule,
    modify,
    destinations: providers.destinations,
    org,
  }
}
