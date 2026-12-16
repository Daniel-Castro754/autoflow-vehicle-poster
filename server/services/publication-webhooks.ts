import { createHmac } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { digest, type ChannelConfig } from './channel-providers.ts'

// TEMP triggers are local to this server connection and participate in the transaction
// producing the event. No retroactive export when the operator enables a destination.
export function publicationWebhooks(db: DatabaseSync, cfg: ChannelConfig, request = fetch) {
  if (!cfg.org || !cfg.hook || cfg.signingKey.length < 32) return
  const endpoint = digest(cfg.hook)
  if (!Number.isSafeInteger(cfg.org) || cfg.org < 1) return
  const emit = (provider: string, id: string, event: string) => `INSERT INTO publication_webhooks
    (organization_id,endpoint_hash,event_id,provider,publication_id,event,created_at,next_at)
    VALUES(NEW.organization_id,'${endpoint}',lower(hex(randomblob(16))),${provider},${id},${event},unixepoch()*1000,unixepoch()*1000);`
  db.exec(`CREATE TEMP TRIGGER IF NOT EXISTS webhook_on_marketplace AFTER INSERT ON main.publication_job_events
      WHEN NEW.organization_id=${cfg.org} AND NEW.event_type IN ('publish_intent_persisted','publication_result_persisted','workflow_watchdog')
      BEGIN ${emit(
        "'marketplace'",
        'NEW.publication_job_id',
        `CASE WHEN NEW.event_type='publication_result_persisted' THEN
        CASE WHEN json_valid(NEW.details) THEN
          CASE json_extract(NEW.details,'$.status') WHEN 'completed' THEN 'publication_completed'
          WHEN 'awaiting_confirmation' THEN 'publication_review' ELSE 'publication_result_persisted' END
        ELSE 'publication_result_persisted' END
        ELSE NEW.event_type END`,
      )} END;
    CREATE TEMP TRIGGER IF NOT EXISTS webhook_on_channel AFTER UPDATE OF status ON main.channel_publications
      WHEN NEW.organization_id=${cfg.org} AND OLD.status<>NEW.status AND NEW.status IN ('confirmed','failed','review','canceled','confirming')
      BEGIN ${emit('NEW.provider', 'NEW.id', 'NEW.status')} END;`)
  return async function deliver(now = Date.now()) {
    const row = db
      .prepare(
        `UPDATE publication_webhooks SET attempts=attempts+1,next_at=? WHERE id=(
      SELECT id FROM publication_webhooks WHERE organization_id=? AND endpoint_hash=? AND delivered_at IS NULL AND attempts<6 AND next_at<=?
      ORDER BY next_at,id LIMIT 1) RETURNING id,event_id eventId,provider,publication_id publicationId,event,created_at createdAt,attempts`,
      )
      .get(now + 60000, cfg.org, endpoint, now)
    if (!row) return
    const { id, attempts, ...event } = row
    const body = JSON.stringify(event)
    const signature = createHmac('sha256', cfg.signingKey)
      .update(now + '.' + body)
      .digest('hex')
    try {
      const response = await request(cfg.hook, {
        method: 'POST',
        body,
        redirect: 'error',
        signal: AbortSignal.timeout(10000),
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': String(event.eventId),
          'X-AutoFlow-Signature': 'sha256=' + signature,
          'X-AutoFlow-Timestamp': String(now),
        },
      })
      await response.body?.cancel()
      if (!response.ok) throw new Error()
      db.prepare(
        'UPDATE publication_webhooks SET delivered_at=? WHERE id=? AND organization_id=?',
      ).run(now, id, cfg.org)
    } catch {
      db.prepare(
        'UPDATE publication_webhooks SET next_at=? WHERE id=? AND organization_id=? AND delivered_at IS NULL',
      ).run(now + 30000 * 2 ** Number(attempts), id, cfg.org)
    }
  }
}
