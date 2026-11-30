import { useCallback, useEffect, useRef, useState } from 'react'

type Api = <T>(path: string, options?: RequestInit) => Promise<T>
type Mode = 'disabled' | 'manual' | 'supervised' | 'full'
type PendingJobOption = {
  id: number
  vehicleTitle: string
  scheduledAt: string | null
  queuePriority: number
}
type ExecutorDiagnostics = {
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
type Profile = {
  accountId: number
  label: string
  browserProfile: string | null
  platform: string
  desiredMode: Mode
  observed: { state: string; activeJobs: number; reviewJobs: number; guidance: string } | null
  desiredAutomaticConsumption: boolean
  acknowledgedRevision: number | null
  synchronization: {
    state: string
    protocol: number | null
    localPause: string | null
    observedAt: string | null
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
type DecisionRow = {
  id: number
  accountId: number | null
  accountLabel: string | null
  jobId: number | null
  decision: string
  reason: string
  autonomyMode: string
  createdAt: string
}
type RecoveryRow = {
  id: number
  jobId: number
  eventType: string
  accountLabel: string | null
  createdAt: string
}
type Report = {
  protocolVersion?: number
  orchestrationMode?: 'server_dispatched' | 'legacy_queue'
  enforcement: 'staged_only' | 'managed_guard'
  enabled: boolean
  revision: number
  truncated: boolean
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
    modesCount: Record<Mode, number>
  }
  recentDecisions?: DecisionRow[]
  recentRecoveries?: RecoveryRow[]
  profiles: Profile[]
  activationReadiness: {
    ready: boolean
    blockers: string[]
    activeWork: number | null
    activeCommands?: number | null
    commandStateUnavailable?: boolean
    compatibleAccountIds: number[]
  }
}

const blockers: Record<string, string> = {
  command_state_unavailable:
    'Não foi possível verificar comandos ativos no orquestrador central. Ativação bloqueada por segurança.',
  legacy_automation_enabled:
    'Desative piloto recorrente e publicação automática nas Configurações.',
  active_work: 'Há trabalhos ou reservas ativos. Aguarde a conclusão.',
  inventory_limit: 'Inventário de perfis excede o limite.',
  compatible_extension_required:
    'Aguardando extensão compatível (Protocolo 3) com a revisão atual.',
  already_managed: 'Gerenciamento central já ativado.',
}
const pauses: Record<string, string> = {
  operator_pause: 'Pausa voluntária local',
  maintenance_pause: 'Manutenção local',
  authentication_required: 'Autenticação necessária',
  facebook_not_ready: 'Marketplace não pronto',
  dispatch_failed: 'Falha de execução',
  result_conflict: 'Conflito de resultado',
  legacy_unknown: 'Pausa antiga sem motivo identificado',
  emergency_pause: 'Pausa de emergência — revisão local obrigatória',
}
const modeLabels: Record<Mode, string> = {
  disabled: 'Desativado',
  manual: 'Manual (disparo explícito)',
  supervised: 'Supervisionado (preenchimento automático)',
  full: 'Autônomo completo (full)',
}
const availabilityLabels: Record<ExecutorDiagnostics['availability'], string> = {
  available: 'Disponível',
  offline: 'Offline',
  server_paused: 'Pausa no servidor',
  local_paused: 'Pausa local',
  busy: 'Em execução',
  review_blocked: 'Bloqueado (revisão)',
  auth_required: 'Autenticação pendente',
  security_check: 'Verificação de segurança',
}
const authLabels: Record<ExecutorDiagnostics['authState'], string> = {
  ok: 'Facebook verificado',
  extension_auth_required: 'Sessão AutoFlow expirada',
  facebook_auth_required: 'Login Facebook pendente',
  security_checkpoint: 'Verificação externa pendente',
  unconfirmed: 'Login não confirmado',
}
const executionLabels: Record<ExecutorDiagnostics['executionState'], string> = {
  idle: 'Ocioso',
  command_issued: 'Comando emitido',
  command_acknowledged: 'Comando confirmado',
  filling: 'Preenchendo',
  awaiting_confirmation: 'Aguardando confirmação',
  error: 'Com erro',
}
const operationalStateLabels: Record<
  NonNullable<ExecutorDiagnostics['operationalState']>,
  string
> = {
  executing: 'Em execução',
  blocked: 'Bloqueado',
  recovering: 'Em recuperação',
  eligible: 'Elegível para execução',
  available_standby: 'Disponível (sem autorização de despacho)',
  offline: 'Offline / indisponível',
}

function formatDateTime(value: string | null | undefined) {
  if (!value) return '—'
  const normalized = /(?:Z|[+-]\d\d:\d\d)$/.test(value) ? value : value.replace(' ', 'T') + 'Z'
  const ts = Date.parse(normalized)
  return Number.isFinite(ts) ? new Date(ts).toLocaleString('pt-BR') : value
}

function status(profile: Profile, report: Report) {
  const sync = profile.synchronization
  if (report.enforcement === 'staged_only')
    return sync.protocol === 3 && sync.state === 'received'
      ? 'Compatibilidade Protocolo 3 reportada'
      : 'Aguardando extensão Protocolo 3'
  if (profile.observed?.state === 'execution_or_review') return 'Execução ou revisão pendente'
  if (profile.observed?.state === 'server_paused') return 'Pausa no servidor'
  if (sync.state === 'not_reported') return 'Sem sinal recente'
  if (profile.pauseRelease?.pending) return 'Retomada voluntária solicitada — aguardando extensão'
  if (sync.localPause && sync.localPause !== 'none') return pauses[sync.localPause] ?? 'Pausa local'
  if (profile.application?.revision === report.revision) {
    if (profile.application.running)
      return profile.desiredMode === 'full'
        ? 'Aplicado: autonomia integral (full)'
        : 'Aplicado: consumo supervisionado'
    if (profile.desiredMode === 'manual' && report.enabled)
      return 'Aplicado: aguardando disparo manual'
    return profile.desiredAutomaticConsumption
      ? 'Aplicado: consumo impedido'
      : 'Aplicado: consumo parado'
  }
  return sync.state === 'received'
    ? 'Recebido, aplicação não confirmada'
    : 'Aguardando sincronização'
}

type ConfirmState =
  | { kind: 'activate' }
  | { kind: 'enable' }
  | { kind: 'authorize'; mode: Mode; accountIds: number[] }
  | { kind: 'disable'; accountIds: number[] }
  | { kind: 'resume' }
  | { kind: 'dispatch'; accountId: number; jobId: number; label: string; vehicleTitle: string }
  | null

export function CentralAutonomyPanel({ api }: { api: Api }) {
  const [report, setReport] = useState<Report | null>(null)
  const [selected, setSelected] = useState<number[]>([])
  const [batchMode, setBatchMode] = useState<Mode>('supervised')
  const [manualJobChoice, setManualJobChoice] = useState<Record<number, number>>({})
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [confirmation, setConfirmation] = useState<ConfirmState>(null)
  const [resumeTargets, setResumeTargets] = useState<{ accountId: number; pauseId: string }[]>([])
  const revision = useRef<number | null>(null)
  const sequence = useRef(0)
  const mutation = useRef(false)
  const accept = useCallback((next: Report) => {
    if (revision.current !== next.revision) {
      setSelected([])
      setConfirmation(null)
    }
    revision.current = next.revision
    setReport(next)
  }, [])
  const load = useCallback(
    async (signal?: AbortSignal) => {
      if (mutation.current || signal?.aborted) return
      const id = ++sequence.current
      try {
        const next = await api<Report>('/operations/autonomy', signal ? { signal } : {})
        if (!signal?.aborted && id === sequence.current && !mutation.current) {
          accept(next)
          setError('')
        }
      } catch {
        if (!signal?.aborted && id === sequence.current && !mutation.current) {
          setReport(null)
          setConfirmation(null)
          setSelected([])
          setError(
            'Não foi possível consultar a política central. Atualize antes de enviar comandos.',
          )
        }
      }
    },
    [api, accept],
  )
  useEffect(() => {
    // Schedule the initial read outside the effect body. Cancel this
    // polling lifetime on unmount/API change, including in-flight reads.
    const controller = new AbortController()
    const refresh = () => void load(controller.signal)
    const initial = window.setTimeout(refresh, 0)
    const timer = window.setInterval(refresh, 20000)
    return () => {
      controller.abort()
      window.clearTimeout(initial)
      window.clearInterval(timer)
    }
  }, [load])

  async function apply(
    action: 'activate' | 'enable' | 'authorize' | 'disable' | 'pause' | 'resume' | 'dispatch',
    payload?: ConfirmState,
  ) {
    if (!report || mutation.current) return
    if (action === 'activate' && !report.activationReadiness.ready) return
    if (action !== 'activate' && report.enforcement !== 'managed_guard') return
    const targetIds =
      payload && (payload.kind === 'authorize' || payload.kind === 'disable')
        ? payload.accountIds
        : selected
    const targetMode: Mode =
      payload && payload.kind === 'authorize'
        ? payload.mode
        : action === 'authorize'
          ? batchMode
          : 'disabled'
    if ((action === 'authorize' || action === 'disable') && !targetIds.length) return
    if (
      action === 'resume' &&
      (!report.enabled ||
        !resumeTargets.length ||
        resumeTargets.some(
          (t) =>
            !report.profiles.some(
              (p) =>
                p.accountId === t.accountId &&
                p.pauseRelease?.eligible &&
                p.pauseRelease.pauseId === t.pauseId,
            ),
        ))
    ) {
      setConfirmation(null)
      setError('A pausa mudou ou expirou. Atualize e selecione novamente.')
      return
    }
    if (
      action === 'enable' &&
      !report.profiles.some((p) => ['manual', 'supervised', 'full'].includes(p.desiredMode))
    )
      return
    mutation.current = true
    sequence.current++
    setBusy(true)
    setError('')
    setNotice('')
    setConfirmation(null)
    try {
      if (action === 'dispatch' && payload?.kind === 'dispatch') {
        await api('/operations/autonomy/dispatch', {
          method: 'POST',
          body: JSON.stringify({
            expectedRevision: report.revision,
            accountId: payload.accountId,
            jobId: payload.jobId,
            confirm: 'dispatch_manual_execution',
          }),
        })
        setNotice(
          `Comando manual emitido para ${payload.label} (trabalho #${payload.jobId} — ${payload.vehicleTitle}).`,
        )
        const refreshed = await api<Report>('/operations/autonomy')
        accept(refreshed)
        return
      }
      const body =
        action === 'activate'
          ? { expectedRevision: report.revision, confirm: 'activate_managed_stopped' }
          : action === 'resume'
            ? {
                expectedRevision: report.revision,
                confirm: 'release_voluntary_pauses',
                profiles: resumeTargets,
              }
            : action === 'enable' || action === 'pause'
              ? { expectedRevision: report.revision, enabled: action === 'enable' }
              : {
                  expectedRevision: report.revision,
                  profiles: targetIds.map((accountId) => ({
                    accountId,
                    mode: action === 'authorize' ? targetMode : 'disabled',
                  })),
                }
      accept(
        await api<Report>(
          '/operations/autonomy' +
            (action === 'activate' ? '/activate' : action === 'resume' ? '/resume' : ''),
          {
            method: action === 'activate' || action === 'resume' ? 'POST' : 'PATCH',
            body: JSON.stringify(body),
          },
        ),
      )
    } catch (e) {
      setError(
        e instanceof Error
          ? e.message
          : 'Alteração não confirmada. Atualize antes de tentar novamente.',
      )
      setReport(null)
      setSelected([])
    } finally {
      mutation.current = false
      setBusy(false)
    }
  }

  const managed = report?.enforcement === 'managed_guard'
  const eligible =
    report?.profiles.filter((p) => p.platform === 'facebook' && p.browserProfile?.trim()) ?? []
  const resumable = eligible.filter(
    (p) => selected.includes(p.accountId) && p.pauseRelease?.eligible && p.pauseRelease.pauseId,
  )
  const hasActiveProfileMode = Boolean(
    report?.profiles.some((p) => ['manual', 'supervised', 'full'].includes(p.desiredMode)),
  )

  return (
    <article className="module-card" aria-label="Central de autonomia">
      <div className="module-head">
        <div>
          <h2>Central de autonomia</h2>
          <span>Orquestração central de executores (Protocolo {report?.protocolVersion ?? 3})</span>
        </div>
        <button
          type="button"
          className="readiness-button readiness-button--outline"
          disabled={busy}
          onClick={() => void load()}
        >
          Atualizar
        </button>
      </div>
      {error && (
        <p role="alert" className="health-error">
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="health-note">
          {notice}
        </p>
      )}
      {!report ? (
        <p className="health-note">
          Política indisponível ou aguardando leitura. Nenhum comando habilitado.
        </p>
      ) : (
        <>
          <p className="health-note">
            {managed
              ? report.enabled
                ? 'Autorização global ligada'
                : 'Autorização global desligada'
              : 'Modo legado — controle central ainda não ativado'}{' '}
            · Revisão {report.revision} · Orquestração:{' '}
            {managed ? 'servidor decide o despacho (Protocolo 3)' : 'fila legada (staged)'}.
          </p>
          <p className="health-note">
            Modos efetivos: desativado, manual (disparo explícito), supervisionado (preenchimento
            automático) e autônomo completo (full, com revalidação antes da publicação). Estado
            desejado e estado efetivo são exibidos separadamente; presença não comprova login.
          </p>
          {report.summary && (
            <p className="health-note">
              Perfis online: {report.summary.onlineProfiles} · offline:{' '}
              {report.summary.offlineProfiles} · Protocolo 3: {report.summary.compatibleProfiles} ·
              Fila pendente: {report.summary.pendingJobsCount} · Em execução:{' '}
              {report.summary.activeJobsCount} · Em revisão: {report.summary.reviewJobsCount} ·
              Recuperações (24h): {report.summary.recoveries24h} · Conflitos abertos:{' '}
              {report.summary.openConflictsCount} · Alertas abertos: {report.summary.alerts24h}.
            </p>
          )}
          {!managed ? (
            <div>
              {report.activationReadiness.blockers.map((code) => (
                <p className="health-note" key={code}>
                  {blockers[code] ?? code}
                </p>
              ))}
              <button
                type="button"
                className="readiness-button readiness-button--outline"
                disabled={busy || !report.activationReadiness.ready || report.truncated}
                onClick={() => setConfirmation({ kind: 'activate' })}
              >
                Preparar controle central (inicialmente parado)
              </button>
            </div>
          ) : (
            <>
              <div className="module-head">
                <button
                  type="button"
                  className="readiness-button readiness-button--outline"
                  disabled={busy || !report.enabled}
                  onClick={() => void apply('pause')}
                >
                  Pausar todos
                </button>
                <button
                  type="button"
                  className="readiness-button readiness-button--outline"
                  disabled={busy || report.enabled || report.truncated || !hasActiveProfileMode}
                  onClick={() => setConfirmation({ kind: 'enable' })}
                >
                  Autorizar consumo global
                </button>
              </div>
              <div className="module-head">
                <label>
                  <input
                    type="checkbox"
                    checked={
                      eligible.length > 0 && eligible.every((p) => selected.includes(p.accountId))
                    }
                    disabled={busy || report.truncated || !eligible.length}
                    onChange={(e) => {
                      setConfirmation(null)
                      setSelected(e.target.checked ? eligible.map((p) => p.accountId) : [])
                    }}
                  />{' '}
                  Selecionar todos os associados ({selected.length})
                </label>
                <select
                  aria-label="Modo em lote para perfis selecionados"
                  value={batchMode}
                  disabled={busy || report.truncated}
                  onChange={(e) => setBatchMode(e.target.value as Mode)}
                >
                  <option value="supervised">Supervisionado</option>
                  <option value="full">Autônomo completo (full)</option>
                  <option value="manual">Manual</option>
                  <option value="disabled">Desativado</option>
                </select>
                <button
                  type="button"
                  className="readiness-button readiness-button--outline"
                  disabled={busy || report.truncated || !selected.length}
                  onClick={() =>
                    setConfirmation({
                      kind: 'authorize',
                      mode: batchMode,
                      accountIds: selected,
                    })
                  }
                >
                  Aplicar modo aos selecionados
                </button>
                <button
                  type="button"
                  className="readiness-button readiness-button--outline"
                  disabled={busy || report.truncated || !selected.length}
                  onClick={() => setConfirmation({ kind: 'disable', accountIds: selected })}
                >
                  Desautorizar selecionados
                </button>
                <button
                  type="button"
                  className="readiness-button readiness-button--outline"
                  disabled={busy || report.truncated || !report.enabled || !resumable.length}
                  onClick={() => {
                    setResumeTargets(
                      resumable.map((p) => ({
                        accountId: p.accountId,
                        pauseId: p.pauseRelease.pauseId!,
                      })),
                    )
                    setConfirmation({ kind: 'resume' })
                  }}
                >
                  Retomar pausas voluntárias ({resumable.length})
                </button>
              </div>
            </>
          )}
          {confirmation && (
            <div
              className="readiness-backup-panel"
              role="group"
              aria-label="Confirmar alteração de autonomia"
            >
              <p>
                {confirmation.kind === 'activate'
                  ? 'Ativar gerenciamento central sem iniciar consumo. A migração não retorna ao modo legado e exige extensões no Protocolo 3.'
                  : confirmation.kind === 'enable'
                    ? 'Ligar a autorização global da Central de Autonomia. Perfis configurados em supervisionado ou full poderão receber despachos do servidor; perfis em manual aguardam disparo explícito.'
                    : confirmation.kind === 'authorize'
                      ? `Definir modo "${modeLabels[confirmation.mode]}" para ${confirmation.accountIds.length} perfil(is).` +
                        (confirmation.mode === 'full'
                          ? ' No modo full, trabalhos elegíveis autorizados poderão ser publicados automaticamente após revalidação de política, estoque e conflitos.'
                          : '')
                      : confirmation.kind === 'resume'
                        ? 'Solicitar retomada de ' +
                          resumeTargets.length +
                          ' pausa(s) voluntária(s) identificada(s). Emergência, manutenção, autenticação e revisão continuam bloqueadas. A entrega pode expirar.'
                        : confirmation.kind === 'dispatch'
                          ? `Disparar execução manual do trabalho #${confirmation.jobId} (${confirmation.vehicleTitle}) no perfil ${confirmation.label}? O preenchimento será executado sem autopublicação.`
                          : 'Desautorizar os perfis selecionados para novas reservas. Trabalhos existentes serão preservados.'}
              </p>
              <button
                type="button"
                className="readiness-button readiness-button--outline"
                onClick={() => void apply(confirmation.kind, confirmation)}
                disabled={busy}
              >
                Confirmar alteração
              </button>
              <button
                type="button"
                className="readiness-button readiness-button--quiet"
                onClick={() => setConfirmation(null)}
              >
                Cancelar
              </button>
            </div>
          )}
          {report.truncated && (
            <p role="status" className="health-note">
              Lista parcial; alterações coletivas indisponíveis.
            </p>
          )}
          <div className="readiness-backup-list">
            {report.profiles.map((profile) => {
              const exec = profile.executor
              const pending = profile.pendingJobs ?? []
              const chosenJobId = manualJobChoice[profile.accountId] ?? pending[0]?.id ?? 0
              const chosenJob = pending.find((j) => j.id === chosenJobId) ?? pending[0]
              return (
                <div key={profile.accountId} className="readiness-backup-row">
                  <div className="readiness-backup-info">
                    {managed && (
                      <label>
                        <input
                          type="checkbox"
                          disabled={
                            busy ||
                            report.truncated ||
                            profile.platform !== 'facebook' ||
                            !profile.browserProfile?.trim()
                          }
                          checked={selected.includes(profile.accountId)}
                          onChange={(e) => {
                            setConfirmation(null)
                            setSelected((ids) =>
                              e.target.checked
                                ? [...ids, profile.accountId]
                                : ids.filter((id) => id !== profile.accountId),
                            )
                          }}
                        />{' '}
                        Selecionar{' '}
                      </label>
                    )}
                    <strong>{profile.label}</strong>{' '}
                    <small>
                      ({profile.browserProfile || 'Sem associação Brave'} ·{' '}
                      {exec?.extensionConnected ? 'Online' : 'Offline'} ·{' '}
                      {exec?.protocolCompatible
                        ? 'Protocolo 3'
                        : exec?.protocolVersion
                          ? `Protocolo ${exec.protocolVersion} (incompatível)`
                          : 'Protocolo não reportado'}
                      )
                    </small>
                    <p className="health-note">
                      <strong>Estado desejado:</strong> {modeLabels[profile.desiredMode]} ·{' '}
                      <strong>Estado efetivo:</strong>{' '}
                      {exec ? availabilityLabels[exec.availability] : '—'}
                      {exec?.operationalState
                        ? ` (${operationalStateLabels[exec.operationalState]})`
                        : ''}{' '}
                      · {status(profile, report)}
                    </p>
                    {profile.policySync && (
                      <p className="health-note">
                        Política: enviada rev. {profile.policySync.sentRevision} · recebida{' '}
                        {profile.policySync.receivedRevision !== null
                          ? `rev. ${profile.policySync.receivedRevision}`
                          : 'não confirmada'}{' '}
                        · aplicada{' '}
                        {profile.policySync.appliedRevision !== null
                          ? `rev. ${profile.policySync.appliedRevision}`
                          : 'não confirmada'}
                      </p>
                    )}
                    {exec && (
                      <>
                        <p className="health-note">
                          Diagnóstico operacional: Extensão{' '}
                          {exec.extensionConnected ? 'conectada' : 'desconectada'} · Autenticação{' '}
                          {exec.authConfirmed ? 'confirmada' : authLabels[exec.authState]} ·
                          Disponível: {exec.profileAvailable ? 'Sim' : 'Não'} · Autorizado:{' '}
                          {exec.profileAuthorized ? 'Sim' : 'Não'} · Elegível:{' '}
                          {exec.profileEligibleForExecution ? 'Sim' : 'Não'} · Em execução:{' '}
                          {exec.profileExecuting ? 'Sim' : 'Não'} · Bloqueado:{' '}
                          {exec.profileBlocked ? 'Sim' : 'Não'} · Em recuperação:{' '}
                          {exec.profileRecovering
                            ? exec.recoveryUntil
                              ? `Sim (até ${formatDateTime(exec.recoveryUntil)})`
                              : 'Sim'
                            : 'Não'}
                        </p>
                        <p className="health-note">
                          Execução: {executionLabels[exec.executionState]}
                          {exec.currentJob
                            ? ` (Trabalho #${exec.currentJob.id} — ${exec.currentJob.vehicleTitle})`
                            : ''}
                          {profile.activeCommand
                            ? ` · Comando ${profile.activeCommand.deliveryState}/${profile.activeCommand.ackState}`
                            : ''}
                        </p>
                        <p className="health-note">
                          Fila: {exec.queue.pendingCount} pendente(s) · Capacidade:{' '}
                          {exec.queue.used}/{exec.queue.dailyLimit}
                          {exec.queue.nextAllowedAt
                            ? ` · Próxima liberação: ${formatDateTime(exec.queue.nextAllowedAt)}`
                            : ''}
                          {exec.queue.nextScheduledAt
                            ? ` · Próximo agendado: ${formatDateTime(exec.queue.nextScheduledAt)}`
                            : ''}
                        </p>
                        <p className="health-note">
                          Próxima ação: {exec.nextPlannedAction}
                          {exec.blockReason ? ` · Bloqueio: ${exec.blockReason}` : ''}
                        </p>
                        {exec.lastFailure && (
                          <p className="health-note">
                            Última falha: trabalho #{exec.lastFailure.jobId} (
                            {exec.lastFailure.errorCode}) em {formatDateTime(exec.lastFailure.at)}
                          </p>
                        )}
                      </>
                    )}
                    {profile.lastDecision && (
                      <p className="health-note">
                        Última decisão do orquestrador: {profile.lastDecision.reason} (
                        {formatDateTime(profile.lastDecision.createdAt)})
                      </p>
                    )}
                    {profile.observed?.guidance && (
                      <p className="health-note">{profile.observed.guidance}</p>
                    )}
                    {managed &&
                      profile.platform === 'facebook' &&
                      profile.browserProfile?.trim() && (
                        <div className="readiness-backup-actions">
                          <select
                            aria-label={`Modo individual do perfil ${profile.label}`}
                            value={profile.desiredMode}
                            disabled={busy}
                            onChange={(e) => {
                              const nextMode = e.target.value as Mode
                              if (nextMode === profile.desiredMode) return
                              setConfirmation({
                                kind: 'authorize',
                                mode: nextMode,
                                accountIds: [profile.accountId],
                              })
                            }}
                          >
                            <option value="disabled">Desativado</option>
                            <option value="manual">Manual</option>
                            <option value="supervised">Supervisionado</option>
                            <option value="full">Autônomo completo (full)</option>
                          </select>
                          {report.enabled &&
                            profile.desiredMode === 'manual' &&
                            pending.length > 0 &&
                            chosenJob && (
                              <>
                                <select
                                  aria-label={`Trabalho para disparo manual em ${profile.label}`}
                                  value={chosenJob.id}
                                  disabled={busy}
                                  onChange={(e) =>
                                    setManualJobChoice((prev) => ({
                                      ...prev,
                                      [profile.accountId]: Number(e.target.value),
                                    }))
                                  }
                                >
                                  {pending.map((item) => (
                                    <option key={item.id} value={item.id}>
                                      #{item.id} — {item.vehicleTitle}
                                    </option>
                                  ))}
                                </select>
                                <button
                                  type="button"
                                  className="readiness-button readiness-button--outline"
                                  disabled={busy || !exec?.protocolCompatible}
                                  onClick={() =>
                                    setConfirmation({
                                      kind: 'dispatch',
                                      accountId: profile.accountId,
                                      jobId: chosenJob.id,
                                      label: profile.label,
                                      vehicleTitle: chosenJob.vehicleTitle,
                                    })
                                  }
                                >
                                  Disparar execução manual
                                </button>
                              </>
                            )}
                        </div>
                      )}
                    <small>
                      {profile.application
                        ? 'Aplicação reportada: ' + formatDateTime(profile.application.reportedAt)
                        : profile.synchronization.observedAt
                          ? 'Último sinal: ' + formatDateTime(profile.synchronization.observedAt)
                          : exec?.lastSeenAt
                            ? 'Última presença: ' + formatDateTime(exec.lastSeenAt)
                            : 'Nenhum sinal recente'}
                    </small>
                  </div>
                </div>
              )
            })}
          </div>
          {((report.recentDecisions?.length ?? 0) > 0 ||
            (report.recentRecoveries?.length ?? 0) > 0) && (
            <details className="readiness-backup-panel">
              <summary>
                Histórico do orquestrador ({report.recentDecisions?.length ?? 0} decisões ·{' '}
                {report.recentRecoveries?.length ?? 0} recuperações)
              </summary>
              {(report.recentDecisions?.length ?? 0) > 0 && (
                <div>
                  <p className="health-note">
                    <strong>Decisões recentes</strong>
                  </p>
                  {report.recentDecisions!.slice(0, 10).map((d) => (
                    <p key={d.id} className="health-note">
                      [{formatDateTime(d.createdAt)}] {d.accountLabel || 'Org'} · {d.decision}:{' '}
                      {d.reason}
                    </p>
                  ))}
                </div>
              )}
              {(report.recentRecoveries?.length ?? 0) > 0 && (
                <div>
                  <p className="health-note">
                    <strong>Recuperações automáticas recentes</strong>
                  </p>
                  {report.recentRecoveries!.slice(0, 8).map((r) => (
                    <p key={r.id} className="health-note">
                      [{formatDateTime(r.createdAt)}] Trabalho #{r.jobId} (
                      {r.accountLabel || 'Perfil'}) · {r.eventType}
                    </p>
                  ))}
                </div>
              )}
            </details>
          )}
        </>
      )}
    </article>
  )
}
