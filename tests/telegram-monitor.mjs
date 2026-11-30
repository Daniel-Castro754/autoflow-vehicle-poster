import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { initializeBaseSchema } from '../server/database/schema.ts'
import { applyMigrations } from '../server/database/migrations.ts'
import {
  saveTelegramMonitorSettings,
  telegramMonitorSettings,
  runTelegramMonitor,
} from '../server/services/telegram-monitor.ts'
const db = new DatabaseSync(':memory:')
initializeBaseSchema(db)
applyMigrations(db)
db.exec(
  "INSERT INTO organizations(id,name) VALUES(1,'One'),(2,'Two'); INSERT INTO organization_settings(organization_id) VALUES(1),(2); INSERT INTO users(id,organization_id,name,email,password_hash) VALUES(1,1,'Owner','one@local','fixture'),(2,2,'Owner','two@local','fixture'); INSERT INTO social_accounts(id,organization_id,user_id,label,status,last_seen_at) VALUES(1,1,1,'Mae','connected',CURRENT_TIMESTAMP),(2,2,2,'Other','connected',CURRENT_TIMESTAMP); INSERT INTO vehicles(id,organization_id,year,make,model) VALUES(1,1,2022,'VW','Nivus'),(2,2,2022,'Private','Other'); INSERT INTO publication_jobs(id,organization_id,vehicle_id,social_account_id) VALUES(1,1,1,1),(2,2,2,2); INSERT INTO publication_job_events(organization_id,publication_job_id,event_type) VALUES(1,1,'created');",
)
assert.deepEqual(telegramMonitorSettings(db, 1).categories, [])
assert.throws(() => saveTelegramMonitorSettings(db, 1, ['unknown']))
saveTelegramMonitorSettings(db, 1, ['schedule', 'review', 'profiles', 'daily'])
const now = Date.now()
db.exec(
  "INSERT INTO publication_job_events(organization_id,publication_job_id,event_type,details) VALUES(1,1,'filled_waiting_confirmation','{\"missing\":[\"Localização\",\"secret-token\"]}'),(2,2,'created','{}')",
)
const messages = []
const sender = async (text, config) => {
  messages.push({ text, chat: config.telegramChatId })
  return true
}
const credentials = (_db, org) => ({
  telegramBotToken: 'test',
  telegramChatId: String(org),
  webhookUrl: '',
})
await runTelegramMonitor(db, now, sender, credentials)
assert(messages.some((m) => m.text.includes('Localização')))
assert(
  !messages.some(
    (m) =>
      m.text.includes('secret-token') ||
      m.text.includes('Private') ||
      m.text.includes('Trabalho criado'),
  ),
)
const count = messages.length
await runTelegramMonitor(db, now + 1000, sender, credentials)
assert.equal(messages.length, count)
db.exec("UPDATE social_accounts SET status='disconnected' WHERE id=1")
await runTelegramMonitor(db, now + 2000, sender, credentials)
assert(messages.some((m) => m.text.includes('sem presença recente')))
db.exec("UPDATE social_accounts SET status='connected',last_seen_at=CURRENT_TIMESTAMP WHERE id=1")
await runTelegramMonitor(db, now + 3000, sender, credentials)
assert(messages.some((m) => m.text.includes('reconectado')))
// Recovery notifications are opt-in and use only bounded event metadata.
saveTelegramMonitorSettings(db, 1, ['schedule', 'review', 'recovery', 'profiles', 'daily'])
const event = db.prepare(
  'INSERT INTO publication_job_events(organization_id,publication_job_id,event_type,details) VALUES(?,?,?,?)',
)
event.run(
  1,
  1,
  'stalled_recovered',
  JSON.stringify({ retryCount: 1, maxRetries: 3, remainingRetries: 999, error: 'secret-recovery' }),
)
event.run(1, 1, 'stalled_exhausted', JSON.stringify({ retryCount: 3, maxRetries: 3 }))
event.run(
  1,
  1,
  'stalled_publish_ambiguous',
  JSON.stringify({ reason: 'open_result_conflict', token: 'secret-recovery' }),
)
event.run(1, 1, 'stalled_publish_ambiguous', JSON.stringify({ reason: 'publication_uncertain' }))
event.run(
  1,
  1,
  'auto_retry_scheduled',
  JSON.stringify({ retryCount: 'secret-recovery', maxRetries: 3 }),
)
event.run(2, 2, 'stalled_recovered', JSON.stringify({ retryCount: 1, maxRetries: 3 }))
const beforeRecovery = messages.length
await runTelegramMonitor(db, now + 4000, sender, credentials)
const recoveryMessages = messages.slice(beforeRecovery)
assert.equal(recoveryMessages.length, 5)
assert(
  recoveryMessages.some(
    (m) =>
      m.text.includes('Execução recuperada') &&
      m.text.includes('1/3') &&
      m.text.includes('Restantes: 2') &&
      m.text.includes('publicação ainda não confirmada'),
  ),
)
assert(
  recoveryMessages.some(
    (m) =>
      m.text.includes('Limite de recuperação atingido') &&
      m.text.includes('3/3') &&
      m.text.includes('Restantes: 0'),
  ),
)
assert(recoveryMessages.some((m) => m.text.includes('Conflito de resultado em aberto')))
assert(recoveryMessages.some((m) => m.text.includes('A publicação pode já existir')))
assert(
  !recoveryMessages.some(
    (m) =>
      m.text.includes('secret-recovery') || m.text.includes('999') || m.text.includes('Private'),
  ),
)
const afterRecovery = messages.length
await runTelegramMonitor(db, now + 5000, sender, credentials)
assert.equal(messages.length, afterRecovery)
saveTelegramMonitorSettings(db, 1, ['schedule', 'review', 'profiles', 'daily'])
event.run(1, 1, 'stalled_exhausted', JSON.stringify({ retryCount: 3, maxRetries: 3 }))
await runTelegramMonitor(db, now + 6000, sender, credentials)
assert.equal(messages.length, afterRecovery, 'Recovery reports remain opt-in')
db.exec(
  "UPDATE vehicles SET status='Pronto',description='private-supervisor-data' WHERE id=1; UPDATE publication_jobs SET status='awaiting_confirmation' WHERE id=1",
)
const evening = Date.parse('2026-11-27T00:31:00Z')
await runTelegramMonitor(db, evening, sender, credentials)
await runTelegramMonitor(db, evening + 60000, sender, credentials)
assert.equal(
  messages.filter((m) => m.text.includes('resumo até') && m.text.includes('26/11/2026')).length,
  1,
)
const daily = messages.find((m) => m.text.includes('resumo até') && m.text.includes('26/11/2026'))
assert(daily.text.includes('supervisão operacional'))
assert(daily.text.includes('Perfis supervisionados: 1'))
assert(daily.text.includes('Execução/revisão: 1'))
assert(daily.text.includes('Monitor Windows:'))
assert(daily.text.includes('Presença não confirma login Facebook.'))
assert(daily.text.length <= 3900)
assert(daily.text.includes('Publicação incerta'))
assert(daily.text.includes('Nenhuma ação foi executada.'))
assert(!daily.text.includes('private-supervisor-data') && !daily.text.includes('Private'))
assert(messages.every((m) => m.chat === '1'))
db.close()
console.log(
  'Telegram: scoped configuration, event baseline, deduplication, presence and Brasília daily summary.',
)
