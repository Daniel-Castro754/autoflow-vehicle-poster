import type { IncomingMessage, ServerResponse } from 'node:http'
import type { DatabaseSync } from 'node:sqlite'
import { closeSelectorCircuitBreaker } from '../services/selector-health.ts'
import { profileCapacity, releaseFailedExecutionInterval } from '../services/profile-capacity.ts'
import { recordAiAudit } from '../services/ai-audit-history.ts'
import { encryptCredential } from '../services/credential-vault.ts'
import { validateTelegramDestination, validateWebhookAddress } from '../services/alert-secrets.ts'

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
  jsonBody: (req: IncomingMessage) => Promise<unknown>
  isAdmin: (auth: AuthContext) => boolean
  hashPassword: (password: string) => Promise<string>
  marketplaceGroups: (organizationId: number, activeOnly?: boolean) => Group[]
  validateGroupTarget: (value: unknown) => boolean
  replaceMarketplaceGroups: (
    organizationId: number,
    values: unknown[],
    deletedGroupIds?: number[],
  ) => Group[]
}

export async function handleOrganizationRoute(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  auth: AuthContext,
  {
    db,
    send,
    jsonBody,
    isAdmin,
    hashPassword,
    marketplaceGroups,
    validateGroupTarget,
    replaceMarketplaceGroups,
  }: Dependencies,
): Promise<boolean> {
  if (req.method === 'GET' && url.pathname === '/api/settings') {
    const organization = db
      .prepare('SELECT id,name FROM organizations WHERE id=?')
      .get(auth.organizationId)
    const settings = db
      .prepare(
        `SELECT default_location defaultLocation,daily_limit dailyLimit,stuck_timeout_minutes stuckTimeoutMinutes,execution_interval_minutes executionIntervalMinutes,
      require_confirmation requireConfirmation,description_template descriptionTemplate,auto_advance autoAdvance,
      fill_groups fillGroups,target_groups targetGroups,auto_publish autoPublish,
      autopilot_enabled autopilotEnabled,autopilot_interval_minutes autopilotIntervalMinutes,
      auto_retry autoRetry,max_retries maxRetries,alert_telegram_token alertTelegramToken,alert_telegram_chat_id alertTelegramChatId,alert_webhook_url alertWebhookUrl,auto_curate_groups autoCurateGroups,
      gemini_api_key geminiApiKey,openai_api_key openaiApiKey,deepseek_api_key deepseekApiKey,ai_provider aiProvider
      FROM organization_settings WHERE organization_id=?`,
      )
      .get(auth.organizationId) as Record<string, unknown>
    try {
      settings.targetGroups = JSON.parse(String(settings.targetGroups || '[]'))
    } catch {
      settings.targetGroups = []
    }
    settings.groups = marketplaceGroups(auth.organizationId)
    // Never send raw credentials to a browser, including administrator sessions.
    settings.geminiKeyConfigured = Boolean(settings.geminiApiKey || process.env.GEMINI_API_KEY)
    settings.openaiKeyConfigured = Boolean(settings.openaiApiKey || process.env.OPENAI_API_KEY)
    settings.geminiKeySource = settings.geminiApiKey
      ? 'database'
      : process.env.GEMINI_API_KEY
        ? 'environment'
        : 'none'
    settings.openaiKeySource = settings.openaiApiKey
      ? 'database'
      : process.env.OPENAI_API_KEY
        ? 'environment'
        : 'none'
    delete settings.geminiApiKey
    settings.deepseekKeyConfigured = Boolean(
      settings.deepseekApiKey || process.env.DEEPSEEK_API_KEY,
    )
    settings.deepseekKeySource = settings.deepseekApiKey
      ? 'database'
      : process.env.DEEPSEEK_API_KEY
        ? 'environment'
        : 'none'
    delete settings.deepseekApiKey
    delete settings.openaiApiKey
    settings.alertTelegramConfigured = Boolean(
      settings.alertTelegramToken || process.env.TELEGRAM_BOT_TOKEN,
    )
    settings.alertChatConfigured = Boolean(
      settings.alertTelegramChatId || process.env.TELEGRAM_CHAT_ID,
    )
    settings.alertWebhookConfigured = Boolean(
      settings.alertWebhookUrl || process.env.ALERT_WEBHOOK_URL,
    )
    settings.alertTelegramSource = settings.alertTelegramToken
      ? 'database'
      : process.env.TELEGRAM_BOT_TOKEN
        ? 'environment'
        : 'none'
    settings.alertChatSource = settings.alertTelegramChatId
      ? 'database'
      : process.env.TELEGRAM_CHAT_ID
        ? 'environment'
        : 'none'
    settings.alertWebhookSource = settings.alertWebhookUrl
      ? 'database'
      : process.env.ALERT_WEBHOOK_URL
        ? 'environment'
        : 'none'
    // Never expose credential values (including webhook URL paths) to browsers.
    delete settings.alertTelegramToken
    delete settings.alertTelegramChatId
    delete settings.alertWebhookUrl
    send(res, 200, { organization, settings })
    return true
  }

  if (req.method === 'PATCH' && url.pathname === '/api/settings') {
    if (!isAdmin(auth)) {
      send(res, 403, { error: 'Somente administradores podem alterar configurações.' })
      return true
    }
    const body = (await jsonBody(req)) as Record<string, unknown>
    if (!String(body.organizationName || '').trim()) {
      send(res, 400, { error: 'O nome da empresa é obrigatório.' })
      return true
    }
    const limit = Math.max(1, Math.min(50, Number(body.dailyLimit) || 10))
    const stuckTimeoutMinutes = Math.max(1, Math.min(120, Number(body.stuckTimeoutMinutes) || 15))
    const currentAutopilot = db
      .prepare(
        'SELECT autopilot_enabled enabled,autopilot_interval_minutes intervalMinutes,execution_interval_minutes executionIntervalMinutes FROM organization_settings WHERE organization_id=?',
      )
      .get(auth.organizationId) as {
      enabled: number
      intervalMinutes: number
      executionIntervalMinutes: number
    }
    const requestedInterval = Number(
      body.executionIntervalMinutes ?? currentAutopilot.executionIntervalMinutes,
    )
    const executionIntervalMinutes = Number.isFinite(requestedInterval)
      ? Math.max(0, Math.min(1440, requestedInterval))
      : 25
    const autoAdvance = body.autoAdvance === true
    const fillGroups = body.fillGroups === true
    const autoPublish = body.autoPublish === true
    // Older clients omit these fields; saving unrelated settings must not disable the worker.
    if (body.autopilotEnabled !== undefined && typeof body.autopilotEnabled !== 'boolean') {
      send(res, 400, { error: 'Informe se o agendamento recorrente deve ficar ativo.' })
      return true
    }
    const autopilotEnabled = body.autopilotEnabled ?? Boolean(currentAutopilot.enabled)
    const autopilotIntervalMinutes =
      body.autopilotIntervalMinutes === undefined
        ? currentAutopilot.intervalMinutes
        : body.autopilotIntervalMinutes
    if (
      typeof autopilotIntervalMinutes !== 'number' ||
      !Number.isInteger(autopilotIntervalMinutes) ||
      autopilotIntervalMinutes < 1 ||
      autopilotIntervalMinutes > 1440
    ) {
      send(res, 400, {
        error: 'O intervalo do agendamento recorrente deve ser um inteiro entre 1 e 1440 minutos.',
      })
      return true
    }
    const autoRetry = body.autoRetry === true
    const maxRetries = Math.max(1, Math.min(10, Number(body.maxRetries) || 3))
    const descriptionTemplate = String(body.descriptionTemplate || '').trim()
    const allowedTemplateVariables = new Set(['ano', 'marca', 'modelo', 'versao', 'km'])
    if (descriptionTemplate.length > 2000) {
      send(res, 400, { error: 'O modelo de descrição deve ter no máximo 2.000 caracteres.' })
      return true
    }
    if (
      [...descriptionTemplate.matchAll(/\{([^{}]+)\}/g)].some(
        ([, variable]) => !allowedTemplateVariables.has(variable.toLowerCase()),
      )
    ) {
      send(res, 400, { error: 'O modelo de descrição contém uma variável não suportada.' })
      return true
    }
    const storedAlerts = db
      .prepare(
        'SELECT alert_telegram_token token, alert_telegram_chat_id chat, alert_webhook_url webhook ' +
          'FROM organization_settings WHERE organization_id=?',
      )
      .get(auth.organizationId) as { token: string; chat: string; webhook: string } | undefined
    if (!storedAlerts) {
      send(res, 404, { error: 'Configurações de alertas não encontradas.' })
      return true
    }
    const clears = [
      'clearAlertTelegramToken',
      'clearAlertTelegramChatId',
      'clearAlertWebhookUrl',
    ] as const
    if (clears.some((field) => body[field] !== undefined && typeof body[field] !== 'boolean')) {
      send(res, 400, { error: 'Comando de remoção de alertas inválido.' })
      return true
    }
    const incomingToken =
      typeof body.alertTelegramToken === 'string' ? body.alertTelegramToken.trim() : ''
    const incomingChat =
      typeof body.alertTelegramChatId === 'string' ? body.alertTelegramChatId.trim() : ''
    const incomingWebhook =
      typeof body.alertWebhookUrl === 'string' ? body.alertWebhookUrl.trim() : ''
    if (
      (body.clearAlertTelegramToken && incomingToken) ||
      (body.clearAlertTelegramChatId && incomingChat) ||
      (body.clearAlertWebhookUrl && incomingWebhook)
    ) {
      send(res, 400, { error: 'Não é possível substituir e excluir a mesma integração.' })
      return true
    }
    let alertTelegramToken: string
    let alertTelegramChatId: string
    let alertWebhookUrl: string
    try {
      validateTelegramDestination(incomingToken, incomingChat)
      const safeUrl = validateWebhookAddress(incomingWebhook)
      alertTelegramToken = body.clearAlertTelegramToken
        ? ''
        : incomingToken
          ? encryptCredential(incomingToken, auth.organizationId, 'alert_telegram_token')
          : storedAlerts.token
      alertTelegramChatId = body.clearAlertTelegramChatId
        ? ''
        : incomingChat
          ? encryptCredential(incomingChat, auth.organizationId, 'alert_telegram_chat_id')
          : storedAlerts.chat
      alertWebhookUrl = body.clearAlertWebhookUrl
        ? ''
        : safeUrl
          ? encryptCredential(safeUrl, auth.organizationId, 'alert_webhook_url')
          : storedAlerts.webhook
    } catch (error) {
      send(res, 400, {
        error: error instanceof Error ? error.message : 'Configuração de alerta inválida.',
      })
      return true
    }
    const autoCurateGroups = body.autoCurateGroups === true
    // Older forms send empty API key fields. Empty and omitted fields mean KEEP, not erase.
    const currentAI = db
      .prepare(
        'SELECT gemini_api_key geminiApiKey,openai_api_key openaiApiKey,deepseek_api_key deepseekApiKey,ai_provider aiProvider FROM organization_settings WHERE organization_id=?',
      )
      .get(auth.organizationId) as
      | {
          geminiApiKey: string
          openaiApiKey: string
          deepseekApiKey: string
          aiProvider: string
        }
      | undefined
    if (!currentAI) {
      send(res, 404, { error: 'Configurações da empresa não encontradas.' })
      return true
    }
    if (
      (body.clearGeminiApiKey !== undefined && typeof body.clearGeminiApiKey !== 'boolean') ||
      (body.clearOpenaiApiKey !== undefined && typeof body.clearOpenaiApiKey !== 'boolean') ||
      (body.clearDeepseekApiKey !== undefined && typeof body.clearDeepseekApiKey !== 'boolean')
    ) {
      send(res, 400, { error: 'Comando de remoção da chave inválido.' })
      return true
    }
    const incomingGemini = typeof body.geminiApiKey === 'string' ? body.geminiApiKey.trim() : ''
    const incomingOpenai = typeof body.openaiApiKey === 'string' ? body.openaiApiKey.trim() : ''
    const incomingDeepseek =
      typeof body.deepseekApiKey === 'string' ? body.deepseekApiKey.trim() : ''
    if (
      (body.deepseekApiKey !== undefined && typeof body.deepseekApiKey !== 'string') ||
      incomingDeepseek.length > 4096 ||
      (body.clearDeepseekApiKey && incomingDeepseek) ||
      incomingGemini.length > 4096 ||
      incomingOpenai.length > 4096 ||
      (body.clearGeminiApiKey && incomingGemini) ||
      (body.clearOpenaiApiKey && incomingOpenai)
    ) {
      send(res, 400, { error: 'Alteração de credencial inválida.' })
      return true
    }
    const geminiApiKey =
      body.clearGeminiApiKey === true
        ? ''
        : incomingGemini
          ? encryptCredential(incomingGemini, auth.organizationId, 'gemini_api_key')
          : currentAI.geminiApiKey
    const openaiApiKey =
      body.clearOpenaiApiKey === true
        ? ''
        : incomingOpenai
          ? encryptCredential(incomingOpenai, auth.organizationId, 'openai_api_key')
          : currentAI.openaiApiKey
    const deepseekApiKey =
      body.clearDeepseekApiKey === true
        ? ''
        : incomingDeepseek
          ? encryptCredential(incomingDeepseek, auth.organizationId, 'deepseek_api_key')
          : currentAI.deepseekApiKey
    const aiProvider = ['auto', 'gemini', 'openai', 'deepseek', 'procedural'].includes(
      String(body.aiProvider),
    )
      ? String(body.aiProvider)
      : currentAI.aiProvider || 'auto'
    const targetGroups = Array.isArray(body.targetGroups)
      ? [...new Set(body.targetGroups.map((value) => String(value).trim()).filter(Boolean))].slice(
          0,
          20,
        )
      : []
    const groupRecords = Array.isArray(body.groups) ? body.groups : targetGroups
    const deletedGroupIds = Array.isArray(body.deletedGroupIds) ? body.deletedGroupIds : []
    if (deletedGroupIds.some((id) => !Number.isSafeInteger(id) || id <= 0)) {
      send(res, 400, { error: 'A lista de exclusões de grupos é inválida.' })
      return true
    }
    if (groupRecords.some((value) => !validateGroupTarget(value))) {
      send(res, 400, { error: 'Informe um nome e uma URL valida do Facebook para cada grupo.' })
      return true
    }
    if (fillGroups && !autoAdvance) {
      send(res, 400, { error: 'Ative o avanço automático para selecionar grupos.' })
      return true
    }
    if (
      fillGroups &&
      !groupRecords.some(
        (value) =>
          validateGroupTarget(value) &&
          (typeof value === 'string' ||
            (Boolean(value) &&
              typeof value === 'object' &&
              (value as Record<string, unknown>).active !== false)),
      )
    ) {
      send(res, 400, { error: 'Mantenha pelo menos um grupo ativo para preencher.' })
      return true
    }
    if (autoPublish && !autoAdvance) {
      send(res, 400, { error: 'Ative o avanço automático antes da publicação automática.' })
      return true
    }
    db.exec('BEGIN IMMEDIATE')
    try {
      db.prepare('UPDATE organizations SET name=? WHERE id=?').run(
        String(body.organizationName).trim(),
        auth.organizationId,
      )
      db.prepare(
        `UPDATE organization_settings SET default_location=?,daily_limit=?,stuck_timeout_minutes=?,execution_interval_minutes=?,require_confirmation=?,description_template=?,auto_advance=?,fill_groups=?,target_groups=?,auto_publish=?,auto_retry=?,max_retries=?,alert_telegram_token=?,alert_telegram_chat_id=?,alert_webhook_url=?,auto_curate_groups=?,gemini_api_key=?,openai_api_key=?,deepseek_api_key=?,ai_provider=?,updated_at=CURRENT_TIMESTAMP WHERE organization_id=?`,
      ).run(
        String(body.defaultLocation || ''),
        limit,
        stuckTimeoutMinutes,
        executionIntervalMinutes,
        autoPublish ? 0 : 1,
        descriptionTemplate,
        autoAdvance ? 1 : 0,
        fillGroups ? 1 : 0,
        JSON.stringify(targetGroups),
        autoPublish ? 1 : 0,
        autoRetry ? 1 : 0,
        maxRetries,
        alertTelegramToken,
        alertTelegramChatId,
        alertWebhookUrl,
        autoCurateGroups ? 1 : 0,
        geminiApiKey,
        openaiApiKey,
        deepseekApiKey,
        aiProvider,
        auth.organizationId,
      )
      const groups = replaceMarketplaceGroups(auth.organizationId, groupRecords, deletedGroupIds)
      db.prepare(
        'UPDATE organization_settings SET autopilot_enabled=?,autopilot_interval_minutes=? WHERE organization_id=?',
      ).run(autopilotEnabled ? 1 : 0, autopilotIntervalMinutes, auth.organizationId)
      if (
        autopilotEnabled &&
        (!currentAutopilot.enabled || autopilotIntervalMinutes !== currentAutopilot.intervalMinutes)
      ) {
        db.prepare(
          'UPDATE autopilot_state SET next_run_at=CURRENT_TIMESTAMP WHERE organization_id=?',
        ).run(auth.organizationId)
      }
      if (
        geminiApiKey !== currentAI.geminiApiKey ||
        openaiApiKey !== currentAI.openaiApiKey ||
        deepseekApiKey !== currentAI.deepseekApiKey ||
        aiProvider !== currentAI.aiProvider
      ) {
        recordAiAudit(
          db,
          auth.organizationId,
          auth.userId,
          'ai_configuration_saved',
          'configured',
          aiProvider,
        )
      }
      db.exec('COMMIT')
      send(res, 200, { ok: true, groups })
    } catch (error) {
      db.exec('ROLLBACK')
      send(res, 409, {
        error:
          error instanceof Error ? error.message : 'Não foi possível salvar grupos com segurança.',
      })
    }
    return true
  }

  if (req.method === 'POST' && url.pathname === '/api/team/users') {
    if (!isAdmin(auth)) {
      send(res, 403, { error: 'Somente administradores podem adicionar usuários.' })
      return true
    }
    const body = (await jsonBody(req)) as Record<string, unknown>
    if (!body.name || !body.email || !body.password) {
      send(res, 400, { error: 'Nome, e-mail e senha temporária são obrigatórios.' })
      return true
    }
    if (String(body.password).length < 8) {
      send(res, 400, { error: 'A senha temporária deve ter pelo menos 8 caracteres.' })
      return true
    }
    try {
      const passwordHash = await hashPassword(String(body.password))
      const result = db
        .prepare(
          'INSERT INTO users (organization_id,name,email,password_hash,role) VALUES (?,?,?,?,?)',
        )
        .run(
          auth.organizationId,
          String(body.name),
          String(body.email).toLowerCase(),
          passwordHash,
          body.role === 'admin' ? 'admin' : 'seller',
        )
      send(res, 201, { id: Number(result.lastInsertRowid) })
    } catch (error) {
      if (String(error).includes('UNIQUE')) {
        send(res, 409, { error: 'Este e-mail já está cadastrado.' })
        return true
      }
      throw error
    }
    return true
  }

  const teamUserRoute = url.pathname.match(/^\/api\/team\/users\/(\d+)$/)
  if (req.method === 'PATCH' && teamUserRoute) {
    if (!isAdmin(auth)) {
      send(res, 403, { error: 'Somente administradores podem alterar acessos.' })
      return true
    }
    const targetId = Number(teamUserRoute[1])
    const body = (await jsonBody(req)) as { active?: unknown }
    if (typeof body.active !== 'boolean') {
      send(res, 400, { error: 'Informe se o acesso deve ficar ativo.' })
      return true
    }
    if (targetId === auth.userId && !body.active) {
      send(res, 409, { error: 'Não é possível desativar o próprio acesso.' })
      return true
    }
    const target = db
      .prepare('SELECT id,role,active FROM users WHERE id=? AND organization_id=?')
      .get(targetId, auth.organizationId) as
      { id: number; role: string; active: number } | undefined
    if (!target) {
      send(res, 404, { error: 'Usuário não encontrado.' })
      return true
    }
    if (
      !body.active &&
      target.role === 'admin' &&
      Number(
        (
          db
            .prepare(
              "SELECT COUNT(*) count FROM users WHERE organization_id=? AND role='admin' AND active=1",
            )
            .get(auth.organizationId) as { count: number }
        ).count,
      ) <= 1
    ) {
      send(res, 409, { error: 'A empresa precisa manter ao menos um administrador ativo.' })
      return true
    }
    db.exec('BEGIN')
    try {
      db.prepare('UPDATE users SET active=? WHERE id=? AND organization_id=?').run(
        body.active ? 1 : 0,
        targetId,
        auth.organizationId,
      )
      if (!body.active)
        db.prepare(
          'UPDATE auth_sessions SET revoked_at=CURRENT_TIMESTAMP WHERE user_id=? AND revoked_at IS NULL',
        ).run(targetId)
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    send(res, 200, { ok: true, active: body.active })
    return true
  }

  const capacityRoute = url.pathname.match(/^\/api\/social-accounts\/(\d+)\/capacity$/)
  if (capacityRoute && (req.method === 'GET' || req.method === 'PATCH' || req.method === 'POST')) {
    const accountId = Number(capacityRoute[1])
    const account = db
      .prepare('SELECT id,user_id userId FROM social_accounts WHERE id=? AND organization_id=?')
      .get(accountId, auth.organizationId) as { id: number; userId: number } | undefined
    if (!account) {
      send(res, 404, { error: 'Perfil de publicação não encontrado.' })
      return true
    }
    if (!isAdmin(auth) && account.userId !== auth.userId) {
      send(res, 403, { error: 'Você não pode consultar este perfil.' })
      return true
    }
    if (req.method === 'GET') {
      res.setHeader('Cache-Control', 'no-store')
      send(res, 200, profileCapacity(db, auth.organizationId, accountId))
      return true
    }
    if (!isAdmin(auth)) {
      send(res, 403, { error: 'Somente administradores podem alterar os limites de perfis.' })
      return true
    }
    const body = (await jsonBody(req)) as Record<string, unknown> | null
    if (req.method === 'POST') {
      if (body?.action !== 'release_failed_interval' || body.confirm !== true) {
        send(res, 400, { error: 'Confirme a liberação do intervalo da tentativa com falha.' })
        return true
      }
      const capacity = releaseFailedExecutionInterval(
        db,
        auth.organizationId,
        accountId,
        auth.userId,
      )
      if (!capacity) {
        send(res, 409, {
          error:
            'Não há intervalo de tentativa com falha elegível para liberação. Outros bloqueios permanecem ativos.',
        })
        return true
      }
      res.setHeader('Cache-Control', 'no-store')
      send(res, 200, capacity)
      return true
    }
    const validOverride = (value: unknown, min: number, max: number) =>
      value === null ||
      (typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max)
    if (
      !body ||
      !Object.hasOwn(body, 'dailyLimitOverride') ||
      !Object.hasOwn(body, 'intervalMinutesOverride') ||
      !validOverride(body.dailyLimitOverride, 1, 50) ||
      !validOverride(body.intervalMinutesOverride, 0, 1440)
    ) {
      send(res, 400, { error: 'Informe limites inteiros válidos ou null para herdar os padrões.' })
      return true
    }
    db.prepare(
      'UPDATE social_accounts SET daily_limit_override=?,execution_interval_minutes_override=? ' +
        'WHERE id=? AND organization_id=?',
    ).run(
      body.dailyLimitOverride as number | null,
      body.intervalMinutesOverride as number | null,
      accountId,
      auth.organizationId,
    )
    res.setHeader('Cache-Control', 'no-store')
    send(res, 200, profileCapacity(db, auth.organizationId, accountId))
    return true
  }

  const accountAutomationRoute = url.pathname.match(/^\/api\/social-accounts\/(\d+)\/automation$/)
  if (req.method === 'PATCH' && accountAutomationRoute) {
    if (!isAdmin(auth)) {
      send(res, 403, { error: 'Somente administradores podem alterar a automação de perfis.' })
      return true
    }
    const accountId = Number(accountAutomationRoute[1])
    const account = db
      .prepare('SELECT id FROM social_accounts WHERE id=? AND organization_id=?')
      .get(accountId, auth.organizationId)
    if (!account) {
      send(res, 404, { error: 'Perfil de publicação não encontrado.' })
      return true
    }
    const body = (await jsonBody(req)) as Record<string, unknown>
    if (typeof body.paused !== 'boolean') {
      send(res, 400, { error: 'Informe se a automação deve ficar pausada.' })
      return true
    }
    if (body.paused) {
      const reason = String(body.reason || 'Pausa manual pelo administrador.')
        .trim()
        .slice(0, 500)
      db.prepare(
        `UPDATE social_accounts
          SET automation_paused=1,automation_pause_reason=?,automation_paused_at=CURRENT_TIMESTAMP,
              automation_pause_source='manual',automation_pause_selector_version=''
          WHERE id=? AND organization_id=?`,
      ).run(reason, accountId, auth.organizationId)
      send(res, 200, { ok: true, paused: true })
      return true
    }
    closeSelectorCircuitBreaker(db, auth.organizationId, accountId)
    send(res, 200, { ok: true, paused: false })
    return true
  }

  // Editar ou excluir somente associações locais: nunca manipular sessões do Facebook.
  const identityRoute = url.pathname.match(/^\/api\/social-accounts\/(\d+)$/)
  if (identityRoute && (req.method === 'PATCH' || req.method === 'DELETE')) {
    if (!isAdmin(auth)) {
      send(res, 403, { error: 'Somente administradores podem gerenciar perfis do Brave.' })
      return true
    }
    const accountId = Number(identityRoute[1])
    if (!Number.isSafeInteger(accountId) || accountId <= 0) {
      send(res, 400, { error: 'Identificador do perfil inválido.' })
      return true
    }
    const current = db
      .prepare(
        'SELECT id,label,browser_profile browserProfile FROM social_accounts ' +
          'WHERE id=? AND organization_id=?',
      )
      .get(accountId, auth.organizationId) as
      { id: number; label: string; browserProfile: string } | undefined
    if (!current) {
      send(res, 404, { error: 'Perfil de publicação não encontrado nesta empresa.' })
      return true
    }
    const raw = await jsonBody(req)
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      send(res, 400, { error: 'Dados do perfil inválidos.' })
      return true
    }
    const body = raw as Record<string, unknown>
    if (req.method === 'PATCH') {
      if (
        typeof body.label !== 'string' ||
        typeof body.browserProfile !== 'string' ||
        typeof body.userId !== 'number' ||
        !Number.isSafeInteger(body.userId)
      ) {
        send(res, 400, { error: 'Informe identificação, nome no Brave e responsável válidos.' })
        return true
      }
      const label = body.label.trim()
      const browserProfile = body.browserProfile.trim()
      if (!label || !browserProfile || label.length > 100 || browserProfile.length > 100) {
        send(res, 400, { error: 'Os nomes são obrigatórios e limitados a 100 caracteres.' })
        return true
      }
      const owner = db
        .prepare('SELECT id FROM users WHERE id=? AND organization_id=? AND active=1')
        .get(body.userId, auth.organizationId)
      if (!owner) {
        send(res, 400, { error: 'Selecione um responsável ativo da mesma empresa.' })
        return true
      }
      const duplicate = db
        .prepare(
          'SELECT id FROM social_accounts ' +
            'WHERE organization_id=? AND id!=? AND lower(trim(browser_profile))=lower(?)',
        )
        .get(auth.organizationId, accountId, browserProfile)
      if (duplicate) {
        send(res, 409, { error: 'Já existe um perfil associado com esse nome no Brave.' })
        return true
      }
      db.prepare(
        'UPDATE social_accounts SET label=?,browser_profile=?,user_id=? ' +
          'WHERE id=? AND organization_id=?',
      ).run(label, browserProfile, body.userId, accountId, auth.organizationId)
      send(res, 200, { ok: true, accountId, label, browserProfile, userId: body.userId })
      return true
    }
    if (body.confirmLabel !== current.label) {
      send(res, 400, { error: 'Confirme o nome atual do perfil para excluir.' })
      return true
    }
    // FK constraints also protect other references; never cascade deletion of job history.
    db.exec('BEGIN IMMEDIATE')
    try {
      const fresh = db
        .prepare('SELECT label FROM social_accounts WHERE id=? AND organization_id=?')
        .get(accountId, auth.organizationId) as { label: string } | undefined
      if (!fresh || fresh.label !== body.confirmLabel) {
        db.exec('ROLLBACK')
        send(res, 409, { error: 'O perfil foi alterado. Atualize a lista e tente novamente.' })
        return true
      }
      const jobs = db
        .prepare(
          'SELECT COUNT(*) count FROM publication_jobs WHERE organization_id=? AND social_account_id=?',
        )
        .get(auth.organizationId, accountId) as { count: number }
      const events = db
        .prepare(
          'SELECT COUNT(*) count FROM publication_job_events ' +
            'WHERE organization_id=? AND (from_account_id=? OR to_account_id=?)',
        )
        .get(auth.organizationId, accountId, accountId) as { count: number }
      if (jobs.count > 0 || events.count > 0) {
        db.exec('ROLLBACK')
        send(res, 409, {
          error:
            'Este perfil possui publicações ou histórico associado. A exclusão foi bloqueada ' +
            'para preservar os registros. Edite ou pause o perfil em vez de excluí-lo.',
        })
        return true
      }
      db.prepare('DELETE FROM social_accounts WHERE id=? AND organization_id=?').run(
        accountId,
        auth.organizationId,
      )
      db.exec('COMMIT')
      send(res, 200, { ok: true, accountId })
    } catch (error) {
      db.exec('ROLLBACK')
      if (String(error).includes('FOREIGN KEY')) {
        send(res, 409, {
          error: 'Não é possível excluir: existem registros vinculados a este perfil.',
        })
        return true
      }
      throw error
    }
    return true
  }

  if (req.method === 'POST' && url.pathname === '/api/social-accounts') {
    if (!isAdmin(auth)) {
      send(res, 403, { error: 'Somente administradores podem associar perfis do Brave.' })
      return true
    }
    const raw = await jsonBody(req)
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      send(res, 400, { error: 'Dados do perfil inválidos.' })
      return true
    }
    const body = raw as Record<string, unknown>
    if (
      typeof body.label !== 'string' ||
      typeof body.browserProfile !== 'string' ||
      typeof body.userId !== 'number' ||
      !Number.isSafeInteger(body.userId)
    ) {
      send(res, 400, { error: 'Informe identificação, nome no Brave e responsável válidos.' })
      return true
    }
    const label = body.label.trim()
    const browserProfile = body.browserProfile.trim()
    if (!label || !browserProfile || label.length > 100 || browserProfile.length > 100) {
      send(res, 400, { error: 'Os nomes são obrigatórios e limitados a 100 caracteres.' })
      return true
    }
    const owner = db
      .prepare('SELECT id FROM users WHERE id=? AND organization_id=? AND active=1')
      .get(body.userId, auth.organizationId)
    if (!owner) {
      send(res, 400, { error: 'O responsável selecionado não pertence à empresa ou está inativo.' })
      return true
    }
    const existing = db
      .prepare(
        'SELECT id FROM social_accounts ' +
          'WHERE organization_id=? AND lower(trim(browser_profile))=lower(?)',
      )
      .get(auth.organizationId, browserProfile)
    if (existing) {
      send(res, 409, { error: 'Já existe um perfil associado com esse nome no Brave.' })
      return true
    }
    const result = db
      .prepare(
        `INSERT INTO social_accounts (organization_id,user_id,label,browser_profile,status)
      VALUES (?,?,?,?, 'not_connected')`,
      )
      .run(auth.organizationId, body.userId, label, browserProfile)
    send(res, 201, { id: Number(result.lastInsertRowid) })
    return true
  }

  return false
}
