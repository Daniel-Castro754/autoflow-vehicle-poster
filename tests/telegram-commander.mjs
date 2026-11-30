import { saveCommanderPermissionSettings } from '../server/services/commander-permissions.ts'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { initializeBaseSchema } from '../server/database/schema.ts'
import { applyMigrations } from '../server/database/migrations.ts'
import {
  telegramCommanderSettings,
  saveTelegramCommanderSettings,
  sweepTelegramCommander,
} from '../server/services/telegram-commander.ts'
import {
  formatCommanderReply,
  sendCommanderReply,
} from '../server/services/commander-telegram-reply.ts'
import {
  buildCommanderMenu,
  verifyCommanderMenu,
} from '../server/services/commander-inline-menu.ts'
const db = new DatabaseSync(':memory:')
initializeBaseSchema(db)
applyMigrations(db)
db.exec(
  "INSERT INTO organizations(id,name) VALUES(1,'One'),(2,'Other'); INSERT INTO organization_settings(organization_id) VALUES(1),(2); INSERT INTO users(id,organization_id,name,email,password_hash) VALUES(1,1,'Owner','one@local','fixture'),(2,2,'Owner','two@local','fixture'); INSERT INTO social_accounts(id,organization_id,user_id,label,status,last_seen_at) VALUES(1,1,1,'Mae','connected',CURRENT_TIMESTAMP),(2,2,2,'Foreign profile','connected',CURRENT_TIMESTAMP); INSERT INTO vehicles(id,organization_id,year,make,model) VALUES(1,1,2022,'VW','Nivus'),(2,2,2022,'Private','Other');",
)
const c = { telegramBotToken: '123:fake_fixture', telegramChatId: '-123', webhookUrl: '' }
let dest = c
const credentials = () => dest
let now = Date.now()
const settings = () => telegramCommanderSettings(db, 1, credentials)
const save = (userIds, enabled = true) =>
  saveTelegramCommanderSettings(
    db,
    1,
    { enabled, userIds, acknowledgeGroup: true },
    credentials,
    now,
  )
assert.equal(settings().enabled, false)
assert.throws(() => save(['bad']))
save([])
assert.throws(() =>
  saveTelegramCommanderSettings(
    db,
    2,
    { enabled: true, userIds: ['100'], acknowledgeGroup: true },
    credentials,
    now,
  ),
)
const messages = []
let updates = []
let lastOffset = 0
const callbacks = []
const request = async (_token, method, payload) => {
  if (method === 'getMe')
    return { ok: true, result: { is_bot: true, username: 'AutoFlowVeiculosBot', id: 123 } }
  if (method === 'answerCallbackQuery') {
    callbacks.push(payload)
    return { ok: true, result: true }
  }
  assert.deepEqual(payload.allowed_updates, ['message', 'callback_query'])
  lastOffset = payload.offset
  return { ok: true, result: updates }
}
const send = async (text, config, options) => {
  messages.push({ text, chat: config.telegramChatId, options })
  return true
}
const sweep = () => sweepTelegramCommander(db, { credentials, request, send, now: () => now })
const update = (id, text, user = 100, chat = -123, date = Math.floor(now / 1000), extra = {}) => ({
  update_id: id,
  message: {
    date,
    text,
    from: { id: user, is_bot: false },
    chat: { id: chat, type: 'group' },
    ...extra,
  },
})
updates = [
  update(1, '/status'),
  update(2, '/meu_id@AutoFlowVeiculosBot'),
  update(3, '/meu_id', 100, -999),
]
await sweep()
assert.equal(messages.length, 1)
assert(messages[0].text.includes('100'))
save(['100'])
now += 2000
updates = [
  update(4, '/status@OtherBot'),
  update(5, '/status', 101),
  update(6, '/status', 100, -999),
  update(7, '/status', 100, -123, Math.floor(now / 1000) - 180),
  update(8, '/status', 100, -123, Math.floor(now / 1000), { sender_chat: { id: -123 } }),
  update(9, '/status@AutoFlowVeiculosBot'),
  update(10, 'publique tudo'),
]
await sweep()
assert.equal(lastOffset, 4)
assert.equal(messages.length, 2)
assert(messages[1].text.includes('Mae') && !messages[1].text.includes('Foreign profile'))
assert(messages[1].text.includes('não marcados como vendidos: 1'))
await sweep()
assert.equal(messages.length, 2)
assert.equal(lastOffset, 11)
assert.throws(() =>
  saveTelegramCommanderSettings(
    db,
    1,
    { enabled: true, userIds: ['100'], acknowledgeGroup: true, aiEnabled: true },
    credentials,
    now,
  ),
)
saveTelegramCommanderSettings(
  db,
  1,
  {
    enabled: true,
    userIds: ['100'],
    acknowledgeGroup: true,
    aiEnabled: true,
    acknowledgeDeepseek: true,
  },
  credentials,
  now,
)
let aiCalls = 0
const answer = async (_db, org, question, guard) => {
  assert.equal(org, 1)
  assert(guard())
  assert.equal(question, 'Como está o estoque?')
  aiCalls++
  return { text: 'Resposta de teste', tools: ['resumo_operacional'], status: 'answered' }
}
now += 2000
updates = [
  update(11, '/ia pergunta', 101),
  update(12, '/ia@OtherBot pergunta'),
  update(13, '/ia@AutoFlowVeiculosBot Como está o estoque?'),
]
await sweepTelegramCommander(db, { credentials, request, send, now: () => now, answer })
assert.equal(aiCalls, 1)
assert.equal(messages.at(-1).text, 'Resposta de teste')
await sweepTelegramCommander(db, { credentials, request, send, now: () => now, answer })
assert.equal(aiCalls, 1)
messages.pop()
// Natural requests keep the same allowlist, destination, bot identity and time checks.
const natural = []
const naturalAnswer = async (_db, org, question, guard) => {
  assert.equal(org, 1)
  assert(guard())
  natural.push(question)
  return { text: '**Resposta**', tools: ['resumo_operacional'], status: 'answered' }
}
const naturalSweep = () =>
  sweepTelegramCommander(db, { credentials, request, send, now: () => now, answer: naturalAnswer })
const ownReply = { reply_to_message: { from: { id: 123, is_bot: true } } }
const otherReply = { reply_to_message: { from: { id: 999, is_bot: true } } }
updates = [
  update(14, 'Como está o estoque?'),
  update(15, '@OtherBot estoque'),
  update(16, '@AutoFlowVeiculosBot estoque', 101),
  update(17, '@AutoFlowVeiculosBot estoque', 100, -999),
  update(18, 'estoque', 100, -123, Math.floor(now / 1000), otherReply),
  update(19, '/desconhecido', 100, -123, Math.floor(now / 1000), ownReply),
  update(20, '@AutoFlowVeiculosBot Como está o estoque?'),
]
await naturalSweep()
assert.deepEqual(natural, ['Como está o estoque?'])
assert.equal(messages.at(-1).options.format, true)
messages.pop()
updates = [update(21, 'E os perfis?', 100, -123, Math.floor(now / 1000), ownReply)]
await naturalSweep()
assert.deepEqual(natural, ['Como está o estoque?', 'E os perfis?'])
messages.pop()
updates = [
  update(22, '/menu', 101),
  update(23, '/menu', 100, -999),
  update(24, '/menu@OtherBot'),
  update(25, '/menu@AutoFlowVeiculosBot', 100, -123, Math.floor(now / 1000), { message_id: 42 }),
]
await naturalSweep()
assert.equal(messages.length, 3)
const keyboard = messages.at(-1).options.menu.keyboard
assert.equal(messages.at(-1).options.menu.messageId, 42)
assert.equal(keyboard.flat().length, 10)
assert(
  keyboard
    .flat()
    .every(
      (button) => Buffer.byteLength(button.callback_data) <= 64 && !button.text.startsWith('/'),
    ),
)
const data = (action) =>
  keyboard.flat().find((button) => button.callback_data.startsWith('ac1:' + action + ':'))
    .callback_data
messages.pop()
const scope = {
  organizationId: 1,
  chatId: '-123',
  userId: '100',
  revision: db.prepare('SELECT revision FROM telegram_commander WHERE organization_id=1').get()
    .revision,
  token: c.telegramBotToken,
}
assert.equal(verifyCommanderMenu(data('status'), scope, true, now).action, 'status')
for (const changed of [
  { userId: '101' },
  { organizationId: 2 },
  { chatId: '-999' },
  { revision: scope.revision + 1 },
  { token: 'different' },
]) {
  assert.equal(verifyCommanderMenu(data('status'), { ...scope, ...changed }, true, now), null)
}
assert.equal(verifyCommanderMenu(data('stock'), scope, false, now), null)
assert.equal(verifyCommanderMenu(data('status'), scope, true, now + 300001), null)
assert.equal(
  verifyCommanderMenu(data('status').replace(':status:', ':cancel:'), scope, true, now),
  null,
)
assert.equal(buildCommanderMenu(scope, false, now).flat().length, 4)
assert.equal(verifyCommanderMenu(data('supervisao'), scope, false, now).action, 'supervisao')
const menuDate = Math.floor(now / 1000)
const click = (id, action, user = 100, chat = -123, bot = 123, extra = {}) => ({
  update_id: id,
  callback_query: {
    id: 'click-' + id,
    data: data(action),
    from: { id: user, is_bot: false },
    message: {
      message_id: 43,
      date: menuDate,
      from: { id: bot, is_bot: true },
      chat: { id: chat, type: 'group' },
    },
    ...extra,
  },
})
updates = [
  click(26, 'status', 101),
  click(27, 'status', 100, -999),
  click(28, 'status', 100, -123, 999),
  click(29, 'status', 100, -123, 123, { data: 'cancel:1' }),
  click(30, 'status'),
]
await naturalSweep()
assert.equal(callbacks.length, 5)
assert(callbacks.slice(0, 4).every((x) => x.text.includes('não autorizado')))
assert.equal(messages.length, 3)
assert(messages.at(-1).text.includes('não marcados como vendidos: 1'))
messages.pop()
await naturalSweep()
assert.equal(callbacks.length, 5)
assert.equal(messages.length, 2)
updates = [click(31, 'stock')]
await naturalSweep()
assert.equal(natural.at(-1), 'Quantos veículos estão em estoque? Resuma os disponíveis.')
assert.equal(messages.at(-1).options.format, true)
messages.pop()
updates = [click(32, 'chat'), click(33, 'memory')]
await naturalSweep()
assert(messages.at(-2).text.includes('Responder nesta mensagem'))
assert(messages.at(-1).text.includes('Nenhuma alteração'))
messages.splice(-2)
now += 301000
updates = [click(34, 'status')]
await naturalSweep()
assert.equal(messages.length, 2)
assert(callbacks.at(-1).text.includes('vencido'))
const escaped = formatCommanderReply(
  '**A < B & C** e <a href="https://example.test">link</a> e ' +
    String.fromCharCode(96) +
    'x>y' +
    String.fromCharCode(96),
)
assert.equal(
  escaped.html,
  '<b>A &lt; B &amp; C</b> e &lt;a href="https://example.test"&gt;link&lt;/a&gt; e <code>x&gt;y</code>',
)
assert.equal(escaped.plain, 'A < B & C e <a href="https://example.test">link</a> e x>y')
const originalFetch = globalThis.fetch
const sent = []
try {
  globalThis.fetch = async (_url, init) => {
    sent.push(JSON.parse(init.body))
    return new Response(
      JSON.stringify(
        sent.length === 1
          ? { ok: false, description: "Bad Request: can't parse entities" }
          : { ok: true },
      ),
      { status: sent.length === 1 ? 400 : 200 },
    )
  }
  assert.equal(await sendCommanderReply('**Teste**', c, { format: true }), true)
  assert.equal(sent[0].parse_mode, 'HTML')
  assert.equal(sent[0].text, '<b>Teste</b>')
  assert.equal(sent[1].parse_mode, undefined)
  assert.equal(sent[1].text, 'Teste')
  await sendCommanderReply('Menu', c, { menu: { messageId: 42, keyboard } })
  const menu = sent.at(-1)
  assert.equal(menu.reply_markup.keyboard, undefined)
  assert.equal(menu.reply_parameters.message_id, 42)
  assert.deepEqual(menu.reply_markup.inline_keyboard, keyboard)
  let networkAttempts = 0
  globalThis.fetch = async () => {
    networkAttempts++
    throw new Error('network failure')
  }
  assert.equal(await sendCommanderReply('**Teste**', c, { format: true }), false)
  assert.equal(networkAttempts, 1)
} finally {
  globalThis.fetch = originalFetch
}
assert.equal(settings().memoryEnabled, false)
assert.throws(() =>
  saveTelegramCommanderSettings(
    db,
    1,
    {
      enabled: true,
      userIds: ['100'],
      acknowledgeGroup: true,
      aiEnabled: true,
      acknowledgeDeepseek: true,
      memoryEnabled: true,
    },
    credentials,
    now,
  ),
)
// Local supervision remains available without DeepSeek and never mutates jobs.
save(['100'])
db.exec(
  "UPDATE vehicles SET status='Pronto',description='private-supervision-secret' WHERE id=1; INSERT INTO publication_jobs(id,organization_id,vehicle_id,social_account_id,status) VALUES(1,1,1,1,'awaiting_confirmation'),(2,2,2,2,'error')",
)
const supervisorBefore = messages.length
const jobsBefore = db
  .prepare('SELECT id,status,paused,attempt_count FROM publication_jobs ORDER BY id')
  .all()
updates = [
  update(35, '/supervisao', 101),
  update(36, '/supervisao', 100, -999),
  update(37, '/supervisao@OtherBot'),
  update(38, '/supervisao@AutoFlowVeiculosBot'),
]
await naturalSweep()
assert.equal(messages.length, supervisorBefore + 1)
const report = messages.at(-1).text
assert(
  report.includes('supervisão operacional') &&
    report.includes('Publicação incerta') &&
    report.includes('trabalho(s) (#1)'),
)
assert(report.includes('Orientação:') && report.includes('Nenhuma ação foi executada.'))
assert(report.includes('Perfis supervisionados: 1'))
assert(report.includes('Execução/revisão: 1'))
assert(report.includes('Perfil #1:'))
assert(report.includes('Monitor Windows:'))
assert(report.includes('Presença não confirma login Facebook.'))
assert(report.length <= 3900)
assert(
  !report.includes('private-supervision-secret') &&
    !report.includes('Foreign') &&
    !report.includes('(#2)'),
)
assert.deepEqual(
  db.prepare('SELECT id,status,paused,attempt_count FROM publication_jobs ORDER BY id').all(),
  jobsBefore,
)
assert.equal(natural.length, 3)
messages.pop()
updates = [update(39, '/menu', 100, -123, Math.floor(now / 1000), { message_id: 45 })]
await naturalSweep()
const localKeyboard = messages.at(-1).options.menu.keyboard
const supervisorButton = localKeyboard
  .flat()
  .find((button) => button.callback_data.startsWith('ac1:supervisao:'))
assert(supervisorButton)
messages.pop()
updates = [
  {
    update_id: 40,
    callback_query: {
      id: 'supervisor-click',
      data: supervisorButton.callback_data,
      from: { id: 100, is_bot: false },
      message: {
        message_id: 46,
        date: Math.floor(now / 1000),
        from: { id: 123, is_bot: true },
        chat: { id: -123, type: 'group' },
      },
    },
  },
]
await naturalSweep()
assert.equal(messages.length, supervisorBefore + 1)
assert(messages.at(-1).text.includes('supervisão operacional'))
assert.equal(natural.length, 3)
messages.pop()
// Central pause is a separate capability, never a job mutation.
db.exec(
  "UPDATE users SET role='admin',active=1 WHERE id=1; UPDATE autonomy_policies SET central_managed=1,enabled=1 WHERE organization_id=1",
)
const controlBefore = messages.length
updates = [
  update(41, '/autonomia', 101),
  update(42, '/autonomia', 100, -999),
  update(43, '/autonomia@OtherBot'),
  update(44, '/autonomia'),
  update(45, '/pausar_autonomia'),
]
await naturalSweep()
assert.equal(messages.length, controlBefore + 2)
assert(messages.at(-2).text.includes('Controle central: autorizado'))
assert(messages.at(-2).text.includes('protocolo 3'))
assert(messages.at(-2).text.includes('Modos: full'))
assert(!messages.at(-2).text.includes('Foreign'))
assert(messages.at(-1).text.includes('não habilitada'))
messages.splice(controlBefore)

// Read-only /fila command reports queue, active commands, failures, recoveries and autonomy without DeepSeek or foreign leakage.
updates = [
  update(46, '/fila', 101),
  update(47, '/fila', 100, -999),
  update(48, '/fila@OtherBot'),
  update(49, '/fila@AutoFlowVeiculosBot'),
]
await naturalSweep()
assert.equal(messages.length, controlBefore + 1)
assert(messages.at(-1).text.includes('fila e execuções'))
assert(messages.at(-1).text.includes('Recuperações (24h):'))
assert(messages.at(-1).text.includes('Controle central: autorizado'))
assert(messages.at(-1).text.includes('Nenhuma ação foi executada.'))
assert(!messages.at(-1).text.includes('Foreign'))
assert(!messages.at(-1).text.includes('private-supervision-secret'))
messages.splice(controlBefore)
const grant = { userId: '100', action: 'pausar_autonomia_central' }
const saveControl = (grants = [grant]) =>
  saveCommanderPermissionSettings(
    db,
    1,
    1,
    { enabled: true, grants, acknowledge: true, acknowledgeLive: true },
    credentials,
    now,
  )
assert.throws(() =>
  saveCommanderPermissionSettings(
    db,
    1,
    1,
    { enabled: true, grants: [grant], acknowledge: true },
    credentials,
    now,
  ),
)
saveControl()
let nextId = 50
const control = () =>
  db.prepare('SELECT enabled,revision FROM autonomy_policies WHERE organization_id=1').get()
const requestPause = async () => {
  updates = [update(nextId++, '/pausar_autonomia')]
  await naturalSweep()
  const match = messages.at(-1).text.match(/confirmar_pausa_central ([a-f0-9]{24})/)
  assert(match, messages.at(-1).text)
  messages.splice(controlBefore)
  return match[1]
}
const decide = async (token, verb = 'confirmar_pausa_central', user = 100, chat = -123) => {
  updates = [update(nextId++, '/' + verb + ' ' + token, user, chat)]
  await naturalSweep()
  const reply = messages.at(-1)?.text
  messages.splice(controlBefore)
  return reply
}
const before = control()
let token = await requestPause()
assert.deepEqual(control(), before)
assert.equal(await decide(token, 'confirmar_pausa_central', 100, -999), messages.at(-1)?.text)
assert.deepEqual(control(), before)
await decide(token, 'recusar_pausa_central')
assert.deepEqual(control(), before)
token = await requestPause()
db.exec('UPDATE autonomy_policies SET revision=revision+1 WHERE organization_id=1')
assert((await decide(token)).includes('desatualizada'))
assert.equal(control().enabled, 1)
token = await requestPause()
now += 301000
assert((await decide(token)).includes('vencida'))
assert.equal(control().enabled, 1)
token = await requestPause()
db.exec('UPDATE users SET active=0 WHERE id=1')
assert((await decide(token)).includes('revogada'))
db.exec('UPDATE users SET active=1 WHERE id=1')
token = await requestPause()
const snapshot = control()
assert((await decide(token)).includes('Pausa central aplicada'))
assert.equal(control().enabled, 0)
assert.equal(control().revision, snapshot.revision + 1)
assert((await decide(token)).includes('indisponível'))
assert.deepEqual(
  db.prepare('SELECT id,status,paused,attempt_count FROM publication_jobs ORDER BY id').all(),
  jobsBefore,
)
assert.equal(
  db.prepare('SELECT central_managed FROM autonomy_policies WHERE organization_id=2').get()
    .central_managed,
  0,
)
const audit = db
  .prepare(
    'SELECT actor_user_id,before_enabled,after_enabled,changes FROM autonomy_policy_audit WHERE organization_id=1 ORDER BY revision DESC LIMIT 1',
  )
  .get()
assert.equal(audit.actor_user_id, 1)
assert.equal(audit.before_enabled, 1)
assert.equal(audit.after_enabled, 0)
assert.equal(JSON.parse(audit.changes)[0].kind, 'telegram_central_pause')
assert.equal(natural.length, 3)
console.log(
  '✓ Telegram central control: separate grant, read-only scope, explicit pause, revision/expiry/revocation, replay and preserved work.',
)
dest = { ...c, telegramChatId: '-456' }
updates = [update(11, '/status', 100, -456)]
await sweep()
assert.equal(messages.length, 2)
assert.equal(settings().requiresRebind, true)
assert.deepEqual(settings().userIds, [])
dest = c
save(['100'], false)
await sweep()
assert.equal(messages.length, 2)
db.close()
console.log(
  'Telegram Commander: explicit authorization, tenant and destination isolation, stale/bot/foreign rejection, persistent offset, signed inline callbacks, expiry, scope and read-only replies.',
)
