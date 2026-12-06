export type AutonomyMode = 'disabled' | 'manual' | 'supervised' | 'full'

export type PendingJobOption = {
  id: number
  vehicleTitle: string
  scheduledAt: string | null
  queuePriority: number
}

export type SelectorValidationSummary = {
  id: number
  jobId: number | null
  commandUid: string
  previousSelectorVersion: string
  loadedSelectorVersion: string
  extensionVersion: string
  status: string
  fieldsConfirmed: number
  fieldsTotal: number
  locationOk: boolean
  optionsOk: boolean
  dependenciesOk: boolean
  photosOk: boolean
  nativeFormValid: boolean
  groupsStageRecognized: boolean
  missingFields: string[]
  failureReason: string
  startedAt: string
  completedAt: string | null
}

export type ExecutorRecoveryDiagnostics = {
  state:
    | 'idle'
    | 'manual_pause'
    | 'outdated_extension'
    | 'unknown_baseline_version'
    | 'fenced_uncertain'
    | 'not_recoverable'
    | 'validation_pending'
    | 'validating'
    | 'validation_backoff'
    | 'validation_exhausted'
    | 'no_validation_job'
    | 'recovered'
  reason: string
  attempts: number
  maxAttempts: number
  previousSelectorVersion: string | null
  loadedSelectorVersion: string | null
  compiledSelectorVersion: string | null
  selectorVersionOutdated: boolean
  nextEligibleAt: string | null
  blockingJobId: number | null
  classification: string | null
  lastValidation: SelectorValidationSummary | null
  historicalFill?: HistoricalFillSummary | null
}

// Indicators kept apart on purpose: locating controls (selectorHealth) is not filling them,
// and filling them is not the form accepting them or the next step opening.
export type FillQualityRates = {
  controlLocationRate: number
  fillRate: number
  confirmedSelectionRate: number
  revalidationRate: number
  nativeFormValid: boolean
  nextStageRecognized: boolean
}

export type HistoricalFillSummary = {
  jobId: number
  filledCount: number
  totalCount: number
  selectorConfigVersion: string
  missing: string[]
  blockReason: string
  quality: FillQualityRates | null
  updatedAt: string | null
}

export type BuildIdentitySummary = {
  extensionVersion: string
  selectorConfigVersion: string
  executionEngineVersion: string
  evidenceContractVersion: string
  buildCommit: string
  buildFingerprint: string
  protocolVersion?: number
}

export type ExecutorDiagnostics = {
  availability:
    | 'available'
    | 'offline'
    | 'server_paused'
    | 'local_paused'
    | 'busy'
    | 'review_blocked'
    | 'auth_required'
    | 'security_check'
  operationalState?:
    'executing' | 'blocked' | 'recovering' | 'eligible' | 'available_standby' | 'offline'
  extensionConnected: boolean
  authConfirmed?: boolean
  profileAvailable?: boolean
  profileAuthorized?: boolean
  profileEligibleForExecution?: boolean
  profileExecuting?: boolean
  profileBlocked?: boolean
  profileRecovering?: boolean
  recoveringJobId?: number | null
  recoveryUntil?: string | null
  lastSeenAt: string | null
  protocolVersion: number | null
  protocolCompatible: boolean
  loadedExtensionVersion?: string | null
  loadedSelectorVersion?: string | null
  compiledExtensionVersion?: string | null
  compiledSelectorVersion?: string | null
  loadedBuild?: BuildIdentitySummary | null
  expectedBuild?: BuildIdentitySummary | null
  buildStatus?: 'current' | 'stale' | 'incompatible' | 'unverified'
  pauseOrigin?: 'none' | 'manual' | 'selector_circuit_breaker' | 'unknown_legacy'
  isolatedJobsCount?: number
  selectorVersionOutdated?: boolean
  exactBlockCode?: string | null
  nextEligibleAt?: string | null
  recovery?: ExecutorRecoveryDiagnostics | null
  authState:
    | 'ok'
    | 'extension_auth_required'
    | 'facebook_auth_required'
    | 'security_checkpoint'
    | 'unconfirmed'
  executionState:
    | 'idle'
    | 'command_issued'
    | 'command_acknowledged'
    | 'filling'
    | 'awaiting_confirmation'
    | 'error'
  currentJob: {
    id: number
    vehicleTitle: string
    status: string
    startedAt: string | null
    elapsedSeconds?: number | null
    stage?: string | null
    stageUpdatedAt?: string | null
    lastHeartbeatAt?: string | null
    selectorConfigVersion?: string | null
    recoveryState?: string | null
    reconciliationClassification?: string | null
    reconciliationReason?: string | null
    publicationMayExist?: boolean
    missingFields?: string[]
    evidence?: {
      eventsChecked: number
      commandsChecked: number
      selectorEventsChecked: number
      ledgerActive: boolean
      openConflict: boolean
      publishAttemptObserved: boolean
      publishNotClickedCleared: boolean
      vehicleSold: boolean
      errorCode: string | null
      failedSelectorVersion: string | null
    } | null
    commandUid: string | null
  } | null
  queue: {
    pendingCount: number
    nextScheduledAt: string | null
    used: number
    dailyLimit: number
    remaining: number
    retryAfterSeconds: number
    nextAllowedAt: string | null
  }
  lastFailure: { jobId: number; errorCode: string; at: string } | null
  nextPlannedAction: string
  blockReason: string | null
}

export type AutonomyProfile = {
  accountId: number
  label: string
  browserProfile: string | null
  platform: string
  desiredMode: AutonomyMode
  observed: { state: string; activeJobs: number; reviewJobs: number; guidance: string } | null
  desiredAutomaticConsumption: boolean
  acknowledgedRevision: number | null
  synchronization: {
    state: string
    receivedRevision?: number | null
    protocol: number | null
    localPause: string | null
    observedAt: string | null
    applied?: boolean
  }
  policySync?: {
    sentRevision: number
    receivedRevision: number | null
    appliedRevision: number | null
    state: 'applied' | 'received_not_applied' | 'sent_awaiting_receipt' | 'not_reported'
  }
  application: { revision: number; running: boolean; reportedAt: string } | null
  pauseRelease: { eligible: boolean; pauseId: string | null; pending: boolean }
  activeCommand?: {
    commandUid: string
    jobId: number
    mode: string
    autoPublish: boolean
    triggerSource: string
    deliveryState: string
    ackState: string
    policyRevision: number
    expiresAt: string
  } | null
  lastDecision?: {
    decision: string
    reason: string
    jobId: number | null
    createdAt: string
  } | null
  executor?: ExecutorDiagnostics
  pendingJobs?: PendingJobOption[]
}

export type DecisionRow = {
  id: number
  accountId: number | null
  accountLabel: string | null
  jobId: number | null
  decision: string
  reason: string
  autonomyMode: string
  createdAt: string
}

export type RecoveryRow = {
  id: number
  jobId: number
  eventType: string
  accountLabel: string | null
  createdAt: string
}

export type AutonomyReport = {
  protocolVersion?: number
  orchestrationMode?: 'server_dispatched' | 'legacy_queue'
  enforcement: 'staged_only' | 'managed_guard'
  enabled: boolean
  revision: number
  truncated: boolean
  serverCommit?: string
  expectedBuild?: BuildIdentitySummary | null
  extensionSync?: {
    checked: boolean
    inSync: boolean
    sourceFingerprint: string
    distFingerprint: string
  } | null
  summary?: {
    onlineProfiles: number
    offlineProfiles: number
    compatibleProfiles: number
    pendingJobsCount: number
    activeJobsCount: number
    reviewJobsCount: number
    errorJobsCount: number
    recoveries24h: number
    openConflictsCount: number
    alerts24h: number
    modesCount: Record<AutonomyMode, number>
  }
  recentDecisions?: DecisionRow[]
  recentRecoveries?: RecoveryRow[]
  profiles: AutonomyProfile[]
  activationReadiness: {
    ready: boolean
    blockers: string[]
    activeWork: number | null
    activeCommands?: number | null
    commandStateUnavailable?: boolean
    compatibleAccountIds: number[]
  }
}

export type ReadinessStatus = 'ok' | 'attention' | 'inactive' | 'unknown'
export type ReadinessSection = 'security' | 'integrations' | 'automation'

export type ReadinessCheck = {
  id: string
  section: ReadinessSection
  title: string
  status: ReadinessStatus
  detail: string
  page: string
}

export type ReadinessReportInput = {
  status: 'ready' | 'attention' | 'idle'
  summary: { attention: number; configured: number; inactive: number; unverified: number }
  checks: ReadinessCheck[]
}

export type Tone = 'ok' | 'active' | 'warning' | 'danger' | 'neutral'

export type OperationalKpis = {
  available: boolean
  connectedProfiles: number
  totalProfiles: number
  eligibleProfiles: number
  authorizedProfiles: number
  authConfirmedProfiles: number
  appliedProfiles: number
  pendingJobs: number
  activeJobs: number
  reviewJobs: number
  openConflicts: number
  openAlerts: number
  criticalReadiness: number
  commandUnavailable: number
  criticalCount: number
}

export type CentralControlSummary = {
  tone: Tone
  managed: boolean
  situationLabel: string
  operationModeLabel: string
  realAutomationState: string
  nextRecommendedAction: string
  blockers: Array<{ code: string; message: string }>
  primaryAction: 'activate' | 'enable' | 'pause' | 'none'
}

export type ProfileCardSummary = {
  tone: Tone
  online: boolean
  connectionLabel: string
  configuredModeLabel: string
  currentSituationLabel: string
  facebookAuthLabel: string
  facebookAuthTone: Tone
  protocolLabel: string
  protocolState: 'compatible' | 'incompatible' | 'no_communication' | 'unreported'
  policyStatusLabel: string
  policyOutdated: boolean
  capacitySummary: string
  mainBlockReason: string | null
  exactBlockCode: string | null
  nextRelevantAction: string
  currentWorkLabel: string | null
  loadedVersionLabel: string
  selectorOutdated: boolean
  buildStatus: 'current' | 'stale' | 'incompatible' | 'unverified'
  pauseOrigin: 'none' | 'manual' | 'selector_circuit_breaker' | 'unknown_legacy'
  isolatedJobsCount: number
  recoveryStateLabel: string
  recoveryTone: Tone
  executionElapsedLabel: string | null
  lastValidationLabel: string
  lastValidationReason: string | null
  historicalFillLabel: string | null
  historicalFillReason: string | null
  fillQualityLabel: string | null
  selectorVersionsLabel: string
  nextEligibleLabel: string
  evidenceSummaryLabel: string | null
}

const percent = (value: number) => `${Math.round(Math.max(0, Math.min(1, value)) * 100)}%`

export function formatFillQuality(quality: FillQualityRates | null | undefined): string | null {
  if (!quality) return null
  return [
    `controles localizados ${percent(quality.controlLocationRate)}`,
    `preenchimento ${percent(quality.fillRate)}`,
    `seleções confirmadas ${percent(quality.confirmedSelectionRate)}`,
    `revalidação ${percent(quality.revalidationRate)}`,
    `validação nativa ${quality.nativeFormValid ? 'ok' : 'pendente'}`,
    `etapa seguinte ${quality.nextStageRecognized ? 'reconhecida' : 'não reconhecida'}`,
  ].join(' · ')
}

export type PendingSeverity = 'blocker' | 'attention' | 'info'

export type PriorityPendingItem = {
  id: string
  severity: PendingSeverity
  scope: 'global' | 'profile' | 'job' | 'environment'
  scopeLabel: string
  title: string
  reason: string
  consequence: string
  action: string
  destination?: string | undefined
}

export const activationBlockerMessages: Record<string, string> = {
  command_state_unavailable:
    'Não foi possível verificar comandos ativos no orquestrador central. Ativação bloqueada por segurança.',
  legacy_automation_enabled:
    'Desative o piloto recorrente e a publicação automática legada em Configurações antes de migrar.',
  active_work: 'Há trabalhos ou reservas em andamento. Aguarde a conclusão antes da migração.',
  inventory_limit: 'O inventário excede o limite de perfis suportado para migração.',
  compatible_extension_required:
    'Conecte e sincronize ao menos uma extensão atualizada (Protocolo 3) com a revisão vigente.',
  already_managed: 'O controle central já está ativado.',
}

export const localPauseLabels: Record<string, string> = {
  operator_pause: 'Pausa voluntária local',
  maintenance_pause: 'Manutenção local',
  authentication_required: 'Autenticação necessária',
  facebook_not_ready: 'Marketplace não pronto',
  dispatch_failed: 'Falha de execução',
  result_conflict: 'Conflito de resultado',
  legacy_unknown: 'Pausa local sem motivo identificado',
  emergency_pause: 'Pausa de emergência — revisão local obrigatória',
}

export const modeDisplayLabels: Record<AutonomyMode, string> = {
  disabled: 'Desativado',
  manual: 'Manual',
  supervised: 'Supervisionado',
  full: 'Autônomo completo (full)',
}

export const executionStageLabels: Record<ExecutorDiagnostics['executionState'], string> = {
  idle: 'Ocioso',
  command_issued: 'Comando emitido',
  command_acknowledged: 'Comando confirmado',
  filling: 'Preenchendo',
  awaiting_confirmation: 'Aguardando confirmação',
  error: 'Com erro',
}

export const recoveryStateLabels: Record<string, string> = {
  idle: 'Normal',
  manual_pause: 'Pausa manual (preservada)',
  outdated_extension: 'Extensão desatualizada',
  unknown_baseline_version: 'Versão anterior não identificada',
  fenced_uncertain: 'Bloqueado (publicação incerta)',
  not_recoverable: 'Aguardando revisão',
  validation_pending: 'Validação de seletores pronta',
  validating: 'Validando rascunho',
  validation_backoff: 'Em espera (backoff de validação)',
  validation_exhausted: 'Validação falhou (limite atingido)',
  no_validation_job: 'Sem trabalho elegível para validar',
  recovered: 'Recuperado automaticamente',
}

export const reconciliationClassificationLabels: Record<string, string> = {
  publication_confirmed: 'Publicação confirmada',
  publication_uncertain: 'Publicação incerta',
  platform_restriction: 'Restrição da plataforma',
  communication_failure: 'Falha de comunicação/timeout',
  selector_or_form_failure: 'Falha de seletor/formulário',
  pre_publish_fill_failure: 'Falha pré-publicação',
  manual_review_required: 'Revisão manual necessária',
}

export function formatElapsedDuration(seconds: number | null | undefined): string | null {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) return null
  const mins = Math.floor(seconds / 60)
  const secs = Math.floor(seconds % 60)
  if (mins >= 60) {
    const hrs = Math.floor(mins / 60)
    const remMins = mins % 60
    return `${hrs}h ${String(remMins).padStart(2, '0')}m`
  }
  if (mins > 0) return `${mins}m ${String(secs).padStart(2, '0')}s`
  return `${secs}s`
}

export function formatShortDateTime(value: string | null | undefined): string {
  if (!value) return '—'
  const normalized = /(?:Z|[+-]\d\d:\d\d)$/.test(value) ? value : value.replace(' ', 'T') + 'Z'
  const ts = Date.parse(normalized)
  if (!Number.isFinite(ts)) return value
  return new Date(ts).toLocaleString('pt-BR', {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  })
}

export function computeOperationalKpis(
  autonomy: AutonomyReport | null,
  readiness: ReadinessReportInput | null,
): OperationalKpis {
  const available = autonomy !== null
  const profiles = autonomy?.profiles ?? []
  const totalProfiles = profiles.length
  const connectedProfiles =
    autonomy?.summary?.onlineProfiles ??
    profiles.filter((p) => Boolean(p.executor?.extensionConnected)).length
  const eligibleProfiles = profiles.filter((p) =>
    Boolean(p.executor?.profileEligibleForExecution),
  ).length
  const authorizedProfiles = profiles.filter((p) => Boolean(p.executor?.profileAuthorized)).length
  const authConfirmedProfiles = profiles.filter((p) => Boolean(p.executor?.authConfirmed)).length
  const appliedProfiles = profiles.filter(
    (p) =>
      p.policySync?.state === 'applied' ||
      (autonomy !== null && p.application?.revision === autonomy.revision),
  ).length
  const pendingJobs = autonomy?.summary?.pendingJobsCount ?? 0
  const activeJobs = autonomy?.summary?.activeJobsCount ?? 0
  const reviewJobs = autonomy?.summary?.reviewJobsCount ?? 0
  const openConflicts = autonomy?.summary?.openConflictsCount ?? 0
  const openAlerts = autonomy?.summary?.alerts24h ?? 0
  const criticalReadiness =
    readiness?.checks.filter(
      (c) =>
        c.status === 'attention' && (c.id === 'vault' || (c.id === 'jobs' && reviewJobs === 0)),
    ).length ?? 0
  const commandUnavailable = autonomy?.activationReadiness.commandStateUnavailable ? 1 : 0
  return {
    available,
    connectedProfiles,
    totalProfiles,
    eligibleProfiles,
    authorizedProfiles,
    authConfirmedProfiles,
    appliedProfiles,
    pendingJobs,
    activeJobs,
    reviewJobs,
    openConflicts,
    openAlerts,
    criticalReadiness,
    commandUnavailable,
    criticalCount: openConflicts + openAlerts + criticalReadiness + commandUnavailable,
  }
}

export function summarizeCentralControl(
  report: AutonomyReport | null,
  error: string,
): CentralControlSummary {
  if (!report) {
    return {
      tone: error ? 'danger' : 'neutral',
      managed: false,
      situationLabel: error
        ? 'Falha de comunicação com o servidor'
        : 'Consultando política central',
      operationModeLabel: 'Indisponível',
      realAutomationState: error
        ? 'Política indisponível — comandos bloqueados até restabelecer leitura.'
        : 'Aguardando leitura da revisão vigente.',
      nextRecommendedAction: error
        ? 'Clique em Atualizar e verifique se a API local está acessível.'
        : 'Aguarde o carregamento inicial do diagnóstico.',
      blockers: error ? [{ code: 'api_unavailable', message: error }] : [],
      primaryAction: 'none',
    }
  }

  const managed = report.enforcement === 'managed_guard'
  if (!managed) {
    const blockerItems = report.activationReadiness.blockers
      .filter((code) => code !== 'already_managed')
      .map((code) => ({
        code,
        message: activationBlockerMessages[code] ?? code,
      }))
    const ready = report.activationReadiness.ready && !report.truncated
    return {
      tone: report.activationReadiness.commandStateUnavailable
        ? 'danger'
        : ready
          ? 'active'
          : 'warning',
      managed: false,
      situationLabel: ready ? 'Pronto para preparar controle central' : 'Modo legado ativo',
      operationModeLabel: 'Fila legada (controle central ainda não ativado)',
      realAutomationState:
        'A extensão segue operando pelo contrato legado até a migração definitiva.',
      nextRecommendedAction: ready
        ? 'Use "Preparar controle central" para migrar com a execução inicialmente parada.'
        : blockerItems[0]?.message || 'Resolva os bloqueadores antes de migrar.',
      blockers: blockerItems,
      primaryAction: 'activate',
    }
  }

  const eligibleCount = report.profiles.filter(
    (p) => p.executor?.profileEligibleForExecution,
  ).length
  const hasConfiguredMode = report.profiles.some((p) =>
    ['manual', 'supervised', 'full'].includes(p.desiredMode),
  )
  const openConflicts = report.summary?.openConflictsCount ?? 0
  const reviewJobs = report.summary?.reviewJobsCount ?? 0

  if (!report.enabled) {
    return {
      tone: 'warning',
      managed: true,
      situationLabel: 'Controle central preparado (parado)',
      operationModeLabel: `Orquestração central · Protocolo ${report.protocolVersion ?? 3}`,
      realAutomationState:
        'Autorização global desligada — nenhum novo trabalho será despachado automaticamente.',
      nextRecommendedAction: !hasConfiguredMode
        ? 'Defina o modo (Manual, Supervisionado ou Full) em ao menos um perfil antes de ligar a autorização global.'
        : 'Revise os perfis abaixo e clique em "Autorizar consumo global" quando estiver pronto para operar.',
      blockers: !hasConfiguredMode
        ? [
            {
              code: 'no_profile_authorized',
              message:
                'Todos os perfis estão desativados. Configure o modo de ao menos um perfil para habilitar o consumo global.',
            },
          ]
        : [],
      primaryAction: 'enable',
    }
  }

  const activeBlockers: Array<{ code: string; message: string }> = []
  if (openConflicts > 0) {
    activeBlockers.push({
      code: 'open_conflicts',
      message: `${openConflicts} conflito(s) de resultado aberto(s) exigem revisão em Publicações.`,
    })
  }
  if (eligibleCount === 0) {
    activeBlockers.push({
      code: 'no_eligible_profile',
      message:
        'Nenhum perfil está efetivamente elegível para execução neste momento (verifique conexão, pausas, revisões e revisão da política).',
    })
  }

  return {
    tone: openConflicts > 0 ? 'danger' : eligibleCount === 0 || reviewJobs > 0 ? 'warning' : 'ok',
    managed: true,
    situationLabel: 'Automação central ativa',
    operationModeLabel: `Orquestração central · Protocolo ${report.protocolVersion ?? 3}`,
    realAutomationState: `Autorização global ligada · ${eligibleCount} de ${report.profiles.length} perfil(is) efetivamente elegível(is) para despacho.`,
    nextRecommendedAction:
      openConflicts > 0
        ? 'Reconcilie os conflitos abertos em Publicações antes de liberar novos envios nesses itens.'
        : reviewJobs > 0
          ? `Revise ${reviewJobs} publicação(ões) aguardando confirmação para liberar os perfis bloqueados.`
          : eligibleCount === 0
            ? 'Verifique as pendências dos perfis abaixo para restabelecer a elegibilidade.'
            : 'Operação autônoma em andamento; acompanhe os perfis e intervenha apenas em exceções.',
    blockers: activeBlockers,
    primaryAction: 'pause',
  }
}

export function summarizeProfileCard(
  profile: AutonomyProfile,
  report: AutonomyReport,
): ProfileCardSummary {
  const exec = profile.executor
  const sync = profile.synchronization
  const managed = report.enforcement === 'managed_guard'
  const online = Boolean(exec?.extensionConnected)
  const configuredModeLabel = modeDisplayLabels[profile.desiredMode]

  // Strictly differentiate absence of recent communication from proven protocol incompatibility.
  let protocolState: ProfileCardSummary['protocolState']
  let protocolLabel: string
  if (sync.protocol === 3) {
    protocolState = 'compatible'
    protocolLabel = 'Protocolo 3'
  } else if (sync.protocol !== null && sync.protocol !== undefined) {
    protocolState = 'incompatible'
    protocolLabel = `Protocolo incompatível (v${sync.protocol})`
  } else if (!online || sync.state === 'not_reported') {
    protocolState = 'no_communication'
    protocolLabel = 'Sem comunicação recente'
  } else {
    protocolState = 'unreported'
    protocolLabel = 'Protocolo não reportado'
  }

  // Facebook authentication wording (simplified per Section 7).
  let facebookAuthLabel: string
  let facebookAuthTone: Tone
  const authState = exec?.authState ?? 'unconfirmed'
  if (authState === 'ok') {
    facebookAuthLabel = 'Facebook verificado'
    facebookAuthTone = 'ok'
  } else if (authState === 'security_checkpoint') {
    facebookAuthLabel = 'Verificação de segurança pendente'
    facebookAuthTone = 'danger'
  } else if (authState === 'facebook_auth_required') {
    facebookAuthLabel = 'Login no Facebook pendente'
    facebookAuthTone = 'danger'
  } else if (authState === 'extension_auth_required') {
    facebookAuthLabel = 'Sessão AutoFlow expirada'
    facebookAuthTone = 'danger'
  } else {
    facebookAuthLabel = 'Login no Facebook não verificado'
    facebookAuthTone = 'neutral'
  }

  // Policy sync status wording (simplified per Section 7).
  const policySyncState = profile.policySync?.state
  let policyStatusLabel: string
  let policyOutdated = false
  if (!managed) {
    if (sync.protocol === 3 && sync.state === 'received') {
      policyStatusLabel = 'Compatível com Protocolo 3 (revisão recebida)'
    } else if (protocolState === 'incompatible') {
      policyStatusLabel = `Extensão incompatível (${protocolLabel})`
      policyOutdated = true
    } else if (!online || sync.state === 'not_reported') {
      policyStatusLabel = 'Sem sinal recente'
    } else {
      policyStatusLabel = 'Aguardando confirmação da revisão atual'
      policyOutdated = true
    }
  } else if (profile.pauseRelease?.pending) {
    policyStatusLabel = 'Retomada voluntária solicitada — aguardando extensão'
  } else if (sync.state === 'not_reported' && !online) {
    policyStatusLabel = 'Sem sinal recente'
  } else if (profile.application?.revision === report.revision || policySyncState === 'applied') {
    if (profile.application?.running) {
      policyStatusLabel =
        profile.desiredMode === 'full'
          ? 'Aplicada: autonomia integral (full)'
          : 'Aplicada: consumo supervisionado'
    } else if (profile.desiredMode === 'manual' && report.enabled) {
      policyStatusLabel = 'Aplicada: aguardando disparo manual'
    } else {
      policyStatusLabel = profile.desiredAutomaticConsumption
        ? 'Aplicada: consumo impedido'
        : 'Aplicada: consumo parado'
    }
  } else if (sync.state === 'received' || policySyncState === 'received_not_applied') {
    policyStatusLabel = 'Aplicação da política não confirmada'
    policyOutdated = true
  } else {
    policyStatusLabel = 'Política desatualizada — aguardando sincronização'
    policyOutdated = true
  }

  // Operational situation wording (simplified per Section 7).
  let currentSituationLabel: string
  let tone: Tone
  if (exec?.profileExecuting || exec?.availability === 'busy') {
    currentSituationLabel = 'Em execução'
    tone = 'active'
  } else if (exec?.availability === 'security_check') {
    currentSituationLabel = 'Verificação de segurança'
    tone = 'danger'
  } else if (exec?.availability === 'auth_required') {
    currentSituationLabel = 'Autenticação pendente'
    tone = 'danger'
  } else if (exec?.availability === 'review_blocked') {
    currentSituationLabel = 'Bloqueado (aguardando confirmação)'
    tone = 'warning'
  } else if (exec?.availability === 'server_paused') {
    currentSituationLabel =
      exec.pauseOrigin === 'selector_circuit_breaker'
        ? 'Pausado (circuito de seletores)'
        : exec.pauseOrigin === 'unknown_legacy'
          ? 'Pausa legada no servidor'
          : 'Pausado no servidor'
    tone = 'warning'
  } else if (exec?.availability === 'local_paused') {
    currentSituationLabel =
      sync.localPause === 'emergency_pause' ? 'Pausa de emergência' : 'Pausado localmente'
    tone = sync.localPause === 'emergency_pause' ? 'danger' : 'warning'
  } else if (exec?.profileRecovering) {
    currentSituationLabel = 'Em recuperação'
    tone = 'warning'
  } else if (!online) {
    currentSituationLabel = !profile.browserProfile?.trim()
      ? 'Sem associação Brave'
      : 'Sem comunicação recente'
    tone = 'neutral'
  } else if (protocolState === 'incompatible') {
    currentSituationLabel = 'Extensão incompatível'
    tone = 'danger'
  } else if (exec?.profileEligibleForExecution) {
    currentSituationLabel =
      profile.desiredMode === 'manual' ? 'Pronto para disparo manual' : 'Elegível para execução'
    tone = 'ok'
  } else if (
    exec?.operationalState === 'available_standby' ||
    (online && !exec?.profileAuthorized)
  ) {
    currentSituationLabel = 'Conectado, aguardando autorização'
    tone = 'neutral'
  } else if (exec?.profileBlocked) {
    currentSituationLabel = 'Bloqueado'
    tone = 'warning'
  } else {
    currentSituationLabel = 'Conectado, aguardando sincronização'
    tone = 'neutral'
  }

  const queue = exec?.queue
  const capacitySummary = queue
    ? `${queue.used}/${queue.dailyLimit} hoje · ${queue.pendingCount} na fila`
    : 'Capacidade indisponível'

  let mainBlockReason = exec?.blockReason ?? null
  if (!mainBlockReason && managed && online && protocolState === 'incompatible') {
    mainBlockReason = `Extensão reportou ${protocolLabel}; atualize para o Protocolo 3.`
  } else if (!mainBlockReason && managed && online && policyOutdated && report.enabled) {
    mainBlockReason = policyStatusLabel + '.'
  }

  const elapsedFormatted = formatElapsedDuration(exec?.currentJob?.elapsedSeconds)
  const stageTag = exec?.currentJob?.stage ? ` · etapa ${exec.currentJob.stage}` : ''
  const currentWorkLabel = exec?.currentJob
    ? `#${exec.currentJob.id} — ${exec.currentJob.vehicleTitle} (${executionStageLabels[exec.executionState]}${elapsedFormatted ? ` · ${elapsedFormatted}` : ''}${stageTag})`
    : profile.activeCommand
      ? `Comando #${profile.activeCommand.jobId} (${profile.activeCommand.deliveryState})`
      : null

  const loadedExt = exec?.loadedExtensionVersion ? `v${exec.loadedExtensionVersion}` : null
  const loadedSel = exec?.loadedSelectorVersion || null
  const compiledSel = exec?.compiledSelectorVersion || null
  const loadedEngine = exec?.loadedBuild?.executionEngineVersion || null
  const loadedFp = exec?.loadedBuild?.buildFingerprint
    ? exec.loadedBuild.buildFingerprint.slice(0, 8)
    : null
  const buildStatus = exec?.buildStatus ?? 'unverified'
  const selectorOutdated = Boolean(exec?.selectorVersionOutdated || buildStatus === 'stale')
  const loadedVersionLabel = loadedSel
    ? [
        loadedExt,
        `seletores ${loadedSel}`,
        loadedEngine ? `motor ${loadedEngine}` : null,
        loadedFp ? `build ${loadedFp}` : null,
        selectorOutdated && compiledSel && compiledSel !== loadedSel
          ? `(compilado ${compiledSel})`
          : null,
      ]
        .filter(Boolean)
        .join(' · ')
    : loadedExt
      ? `${loadedExt} · seletores não reportados`
      : 'Versão não reportada'
  const isolatedJobsCount = exec?.isolatedJobsCount ?? 0
  const pauseOrigin = exec?.pauseOrigin ?? 'none'

  const rec = exec?.recovery
  const recoveryState = rec?.state ?? (exec?.profileRecovering ? 'validation_backoff' : 'idle')
  const recoveryStateLabel = recoveryStateLabels[recoveryState] ?? recoveryState
  const recoveryTone: Tone =
    recoveryState === 'recovered'
      ? 'ok'
      : recoveryState === 'validating' || recoveryState === 'validation_pending'
        ? 'active'
        : recoveryState === 'fenced_uncertain' || recoveryState === 'validation_exhausted'
          ? 'danger'
          : recoveryState === 'outdated_extension' ||
              recoveryState === 'validation_backoff' ||
              recoveryState === 'not_recoverable'
            ? 'warning'
            : 'neutral'

  const lastVal = rec?.lastValidation
  const lastValidationLabel = lastVal
    ? `${lastVal.status === 'passed' ? 'Aprovada' : lastVal.status === 'pending' ? 'Em andamento' : 'Falhou'} (${lastVal.fieldsConfirmed}/${lastVal.fieldsTotal} campos · sel. ${lastVal.loadedSelectorVersion || '—'} · ${formatShortDateTime(lastVal.completedAt || lastVal.startedAt)})`
    : 'Nenhuma validação registrada'
  const lastValidationReason =
    lastVal && lastVal.status !== 'passed' && lastVal.failureReason
      ? lastVal.failureReason.slice(0, 240)
      : null

  const hist = rec?.historicalFill ?? null
  const historicalFillLabel = hist
    ? `Trabalho #${hist.jobId}: ${hist.filledCount}/${hist.totalCount} campos · sel. ${hist.selectorConfigVersion || '—'}${hist.updatedAt ? ` · ${formatShortDateTime(hist.updatedAt)}` : ''}`
    : null
  const historicalFillReason = hist?.blockReason || null
  const fillQualityLabel = formatFillQuality(hist?.quality)
  const compiledSelectorVersion = rec?.compiledSelectorVersion || compiledSel
  const loadedSelectorVersion = rec?.loadedSelectorVersion || loadedSel
  const selectorVersionsLabel = `Carregada ${loadedSelectorVersion || 'não reportada'} · compilada ${compiledSelectorVersion || 'não reportada'}`

  const nextEligibleLabel = exec?.nextEligibleAt
    ? formatShortDateTime(exec.nextEligibleAt)
    : exec?.profileEligibleForExecution
      ? 'Elegível agora'
      : '—'

  const evidenceSummaryLabel = exec?.currentJob?.reconciliationClassification
    ? [
        reconciliationClassificationLabels[exec.currentJob.reconciliationClassification] ??
          exec.currentJob.reconciliationClassification,
        exec.currentJob.publicationMayExist
          ? 'publicação possível (bloqueado)'
          : 'sem tentativa de publicação',
        exec.currentJob.evidence?.openConflict ? 'conflito aberto' : null,
        exec.currentJob.evidence?.failedSelectorVersion
          ? `sel. falha ${exec.currentJob.evidence.failedSelectorVersion}`
          : null,
        exec.currentJob.missingFields?.length
          ? `ausentes: ${exec.currentJob.missingFields.slice(0, 4).join(', ')}`
          : null,
      ]
        .filter(Boolean)
        .join(' · ')
    : null

  return {
    tone,
    online,
    connectionLabel: online ? 'Online' : 'Offline',
    configuredModeLabel,
    currentSituationLabel,
    facebookAuthLabel,
    facebookAuthTone,
    protocolLabel,
    protocolState,
    policyStatusLabel,
    policyOutdated,
    capacitySummary,
    mainBlockReason,
    exactBlockCode: exec?.exactBlockCode ?? null,
    nextRelevantAction: exec?.nextPlannedAction || 'Aguardando atualização do executor.',
    currentWorkLabel,
    loadedVersionLabel,
    selectorOutdated,
    buildStatus,
    pauseOrigin,
    isolatedJobsCount,
    recoveryStateLabel,
    recoveryTone,
    executionElapsedLabel: elapsedFormatted
      ? `${elapsedFormatted}${exec?.currentJob?.stage ? ` (${exec.currentJob.stage})` : ''}`
      : null,
    lastValidationLabel,
    lastValidationReason,
    historicalFillLabel,
    historicalFillReason,
    fillQualityLabel,
    selectorVersionsLabel,
    nextEligibleLabel,
    evidenceSummaryLabel,
  }
}

const readinessDestinationByCheck: Record<string, string> = {
  jobs: 'Publicações',
  vault: 'Configurações',
  groups: 'Publicações',
  pilot: 'Configurações',
  profiles: 'Equipe e contas',
  ai: 'Central de IA',
  telegram: 'Configurações',
  backup: 'Saúde e autonomia',
  inventory: 'Veículos',
}

export function buildPriorityPendings(
  autonomy: AutonomyReport | null,
  readiness: ReadinessReportInput | null,
  autonomyError: string,
  readinessError: string,
): PriorityPendingItem[] {
  const items: PriorityPendingItem[] = []
  const seen = new Set<string>()
  const pushUnique = (item: PriorityPendingItem) => {
    if (seen.has(item.id)) return
    seen.add(item.id)
    items.push(item)
  }

  if (autonomyError) {
    pushUnique({
      id: 'global:autonomy_error',
      severity: 'blocker',
      scope: 'global',
      scopeLabel: 'Global',
      title: 'Falha de comunicação com a Central de Autonomia',
      reason: autonomyError,
      consequence:
        'Os comandos administrativos ficam bloqueados para evitar decisões com dados obsoletos.',
      action: 'Clique em Atualizar e valide se a API local está respondendo.',
    })
  }
  if (readinessError) {
    pushUnique({
      id: 'global:readiness_error',
      severity: 'attention',
      scope: 'global',
      scopeLabel: 'Global',
      title: 'Falha ao atualizar diagnóstico do ambiente',
      reason: readinessError,
      consequence: 'Os indicadores de integrações e segurança podem estar desatualizados.',
      action: 'Clique em Atualizar para reconsultar o servidor.',
    })
  }

  if (autonomy) {
    const managed = autonomy.enforcement === 'managed_guard'
    if (autonomy.activationReadiness.commandStateUnavailable) {
      pushUnique({
        id: 'global:command_state_unavailable',
        severity: 'blocker',
        scope: 'global',
        scopeLabel: 'Global',
        title: 'Estado dos comandos ativos indisponível',
        reason:
          activationBlockerMessages.command_state_unavailable ??
          'Não foi possível verificar comandos ativos no orquestrador central. Ativação bloqueada por segurança.',
        consequence: 'A ativação do gerenciamento central permanece impedida por segurança.',
        action: 'Verifique a integridade do banco SQLite antes de tentar migrar.',
      })
    }

    if ((autonomy.summary?.openConflictsCount ?? 0) > 0) {
      const count = autonomy.summary!.openConflictsCount
      pushUnique({
        id: 'global:open_conflicts',
        severity: 'blocker',
        scope: 'job',
        scopeLabel: 'Publicações afetadas',
        title: `${count} conflito(s) de resultado aberto(s)`,
        reason: 'O servidor recebeu evidências divergentes para publicações recentes.',
        consequence:
          'Somente os veículos/trabalhos em conflito ficam em quarentena para evitar duplicidade.',
        action:
          'Abra Publicações, confira Seus classificados no Facebook e reconcilie cada conflito.',
        destination: 'Publicações',
      })
    }

    if ((autonomy.summary?.reviewJobsCount ?? 0) > 0) {
      const count = autonomy.summary!.reviewJobsCount
      pushUnique({
        id: 'global:review_jobs',
        severity: 'blocker',
        scope: 'profile',
        scopeLabel: 'Perfis / itens em revisão',
        title: `${count} publicação(ões) aguardando confirmação`,
        reason: 'Há execuções concluídas ou incertas pendentes de revisão humana.',
        consequence: 'Apenas os perfis com itens em revisão deixam de receber novos despachos.',
        action: 'Revise e confirme ou cancele os itens pendentes em Publicações.',
        destination: 'Publicações',
      })
    }

    if (!managed) {
      for (const code of autonomy.activationReadiness.blockers) {
        if (code === 'already_managed' || code === 'command_state_unavailable') continue
        pushUnique({
          id: `global:migration_${code}`,
          severity: code === 'active_work' ? 'blocker' : 'attention',
          scope: 'global',
          scopeLabel: 'Global',
          title:
            code === 'legacy_automation_enabled'
              ? 'Automação legada ainda ativa'
              : code === 'active_work'
                ? 'Execuções ativas impedem migração'
                : code === 'compatible_extension_required'
                  ? 'Nenhuma extensão Protocolo 3 confirmada'
                  : 'Pré-requisito de migração pendente',
          reason: activationBlockerMessages[code] ?? code,
          consequence:
            'A preparação do controle central fica bloqueada até atender a este requisito.',
          action:
            code === 'legacy_automation_enabled'
              ? 'Desative piloto recorrente e publicação automática em Configurações.'
              : code === 'compatible_extension_required'
                ? 'Atualize e conecte ao menos uma extensão Protocolo 3 no Brave.'
                : 'Aguarde o encerramento das execuções ativas.',
          destination: code === 'legacy_automation_enabled' ? 'Configurações' : undefined,
        })
      }
    } else if (!autonomy.enabled) {
      pushUnique({
        id: 'global:central_paused',
        severity: 'blocker',
        scope: 'global',
        scopeLabel: 'Global',
        title: 'Autorização global da Central desligada',
        reason: 'O controle central está em pausa global (enabled = false).',
        consequence: 'Nenhum perfil recebe novos despachos automáticos ou manuais.',
        action: 'Quando estiver pronto, clique em "Autorizar consumo global" no Controle central.',
      })
    }

    // Profile-scoped issues (clearly separated from global issues).
    for (const profile of autonomy.profiles) {
      const card = summarizeProfileCard(profile, autonomy)
      const exec = profile.executor
      const scopeLabel = `Perfil: ${profile.label}`

      if (!profile.browserProfile?.trim()) {
        pushUnique({
          id: `profile:${profile.accountId}:no_brave`,
          severity: 'attention',
          scope: 'profile',
          scopeLabel,
          title: 'Sem associação com diretório do Brave',
          reason: 'Este perfil não possui diretório Brave vinculado.',
          consequence: 'Não pode ser autorizado nem operado pela Central de Autonomia.',
          action: 'Associe o diretório Brave em Equipe e contas.',
          destination: 'Equipe e contas',
        })
        continue
      }

      if (exec?.availability === 'security_check') {
        pushUnique({
          id: `profile:${profile.accountId}:security_check`,
          severity: 'blocker',
          scope: 'profile',
          scopeLabel,
          title: 'Verificação de segurança pendente no Facebook',
          reason: 'O Facebook solicitou verificação externa na aba deste perfil.',
          consequence: 'Novos despachos neste perfil ficam bloqueados até conclusão.',
          action: 'Conclua a verificação diretamente na aba aberta do Brave.',
        })
      } else if (exec?.availability === 'auth_required') {
        pushUnique({
          id: `profile:${profile.accountId}:auth_required`,
          severity: 'blocker',
          scope: 'profile',
          scopeLabel,
          title: card.facebookAuthLabel,
          reason:
            exec.authState === 'extension_auth_required'
              ? 'A sessão autenticada da extensão expirou ou foi revogada.'
              : 'O login ou o formulário do Marketplace não está acessível.',
          consequence: 'O perfil não pode executar preenchimentos ou publicações.',
          action: 'Reautentique a conta na extensão ou no Facebook dentro do perfil no Brave.',
        })
      } else if (exec?.availability === 'server_paused') {
        pushUnique({
          id: `profile:${profile.accountId}:server_paused`,
          severity: 'blocker',
          scope: 'profile',
          scopeLabel,
          title: 'Automação pausada no servidor',
          reason: exec.blockReason || 'Este perfil foi pausado administrativamente no servidor.',
          consequence: 'O orquestrador não despacha trabalhos para este perfil.',
          action: 'Revise o motivo da pausa em Equipe e contas antes de retomar.',
          destination: 'Equipe e contas',
        })
      } else if (exec?.availability === 'local_paused') {
        const isEmergency = profile.synchronization.localPause === 'emergency_pause'
        pushUnique({
          id: `profile:${profile.accountId}:local_paused`,
          severity: isEmergency ? 'blocker' : 'attention',
          scope: 'profile',
          scopeLabel,
          title: localPauseLabels[profile.synchronization.localPause || ''] || 'Pausa local ativa',
          reason: isEmergency
            ? 'Pausa de emergência acionada localmente na extensão.'
            : 'O consumo está pausado localmente neste perfil.',
          consequence: 'Nenhuma tarefa será executada por este perfil enquanto a pausa durar.',
          action: isEmergency
            ? 'Revise o perfil no popup da extensão no Brave para liberar a pausa de emergência.'
            : profile.pauseRelease?.eligible
              ? 'Selecione este perfil no Controle central e use "Retomar pausas voluntárias".'
              : 'Revise a pausa diretamente no popup da extensão.',
        })
      } else if (card.protocolState === 'incompatible') {
        pushUnique({
          id: `profile:${profile.accountId}:protocol_incompatible`,
          severity: 'blocker',
          scope: 'profile',
          scopeLabel,
          title: card.protocolLabel,
          reason: 'A extensão conectada ainda usa uma versão anterior ao Protocolo 3.',
          consequence:
            'O servidor bloqueia reservas e publicações para este perfil em modo central.',
          action:
            'Recarregue a extensão atualizada (Protocolo 3) neste perfil do Brave sem limpar storage.',
        })
      } else if (managed && !card.online && profile.desiredMode !== 'disabled') {
        pushUnique({
          id: `profile:${profile.accountId}:offline`,
          severity: 'attention',
          scope: 'profile',
          scopeLabel,
          title: 'Perfil sem comunicação recente',
          reason: 'A extensão não enviou sinal nos últimos 5 minutos.',
          consequence: 'O perfil não recebe novos comandos enquanto permanecer offline.',
          action: 'Verifique se o perfil está aberto no Brave e se a extensão está ativa.',
        })
      } else if (
        managed &&
        card.online &&
        card.policyOutdated &&
        profile.desiredMode !== 'disabled'
      ) {
        pushUnique({
          id: `profile:${profile.accountId}:policy_outdated`,
          severity: 'attention',
          scope: 'profile',
          scopeLabel,
          title: card.policyStatusLabel,
          reason: `Revisão vigente ${autonomy.revision} ainda não confirmada/aplicada pelo executor.`,
          consequence: 'Novos despachos aguardam a confirmação da revisão atual pela extensão.',
          action: 'Aguarde o próximo ciclo de sincronização (~20s) ou clique em Atualizar.',
        })
      }

      if (exec?.profileRecovering) {
        pushUnique({
          id: `profile:${profile.accountId}:recovering`,
          severity: 'attention',
          scope: 'profile',
          scopeLabel,
          title: 'Perfil em recuperação automática',
          reason: exec.recoveringJobId
            ? `Trabalho #${exec.recoveringJobId} em espera de backoff após falha transitória.`
            : 'Recuperação recente registrada para este perfil.',
          consequence:
            'A próxima tentativa ocorrerá automaticamente após o intervalo de segurança.',
          action: exec.recoveryUntil
            ? `Aguarde a janela automática prevista para ${formatShortDateTime(exec.recoveryUntil)}.`
            : 'Acompanhe o histórico sem necessidade de intervenção manual.',
        })
      }

      if (card.online && exec?.authState === 'unconfirmed' && profile.desiredMode !== 'disabled') {
        pushUnique({
          id: `profile:${profile.accountId}:fb_unconfirmed`,
          severity: 'info',
          scope: 'profile',
          scopeLabel,
          title: 'Login no Facebook não verificado',
          reason: 'A extensão está conectada, mas ainda não validou a sessão do Marketplace.',
          consequence:
            'A sessão do Facebook será checada automaticamente na próxima abertura do formulário.',
          action: 'Nenhuma ação obrigatória agora; em caso de falha, confira o login no Brave.',
        })
      }
    }
  }

  // Merge non-duplicate environment checks from /health/readiness.
  if (readiness) {
    const hasGlobalReview = seen.has('global:review_jobs')
    for (const check of readiness.checks) {
      if (check.status === 'ok') continue
      if (check.id === 'jobs' && hasGlobalReview) continue
      if (check.id === 'profiles' && autonomy && autonomy.profiles.length > 0) continue
      if (check.id === 'pilot' && autonomy?.enforcement === 'managed_guard') continue

      const severity: PendingSeverity =
        check.status === 'attention' && (check.id === 'vault' || check.id === 'jobs')
          ? 'blocker'
          : check.status === 'attention'
            ? 'attention'
            : 'info'

      pushUnique({
        id: `readiness:${check.id}`,
        severity,
        scope: 'environment',
        scopeLabel: 'Ambiente',
        title: check.title,
        reason: check.detail,
        consequence:
          severity === 'blocker'
            ? 'Pode comprometer segurança, credenciais ou integridade operacional.'
            : severity === 'attention'
              ? 'Pode reduzir a capacidade ou cobertura da automação.'
              : 'Item informativo ou dependente de validação periódica.',
        action: `Revise os detalhes em ${check.page || readinessDestinationByCheck[check.id] || 'Saúde e autonomia'}.`,
        destination:
          check.page && check.page !== 'Saúde e autonomia'
            ? check.page
            : readinessDestinationByCheck[check.id] !== 'Saúde e autonomia'
              ? readinessDestinationByCheck[check.id]
              : undefined,
      })
    }
  }

  const weight: Record<PendingSeverity, number> = { blocker: 0, attention: 1, info: 2 }
  return items.sort((a, b) => weight[a.severity] - weight[b.severity])
}
