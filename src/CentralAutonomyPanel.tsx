import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import {
  AlertTriangle,
  ArrowRight,
  ChevronDown,
  History,
  PauseCircle,
  PlayCircle,
  RefreshCcw,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
  Users,
} from 'lucide-react'
import {
  buildPriorityPendings,
  computeOperationalKpis,
  executionStageLabels,
  formatShortDateTime,
  localPauseLabels,
  modeDisplayLabels,
  summarizeCentralControl,
  summarizeProfileCard,
  type AutonomyMode,
  type AutonomyReport,
  type PendingSeverity,
  type PriorityPendingItem,
  type ReadinessReportInput,
} from './central-autonomy-view-model'

type Api = <T>(path: string, options?: RequestInit) => Promise<T>

type ConfirmState =
  | { kind: 'activate' }
  | { kind: 'enable' }
  | { kind: 'authorize'; mode: AutonomyMode; accountIds: number[] }
  | { kind: 'disable'; accountIds: number[] }
  | { kind: 'resume' }
  | { kind: 'dispatch'; accountId: number; jobId: number; label: string; vehicleTitle: string }
  | null

const severityMeta: Record<
  PendingSeverity,
  { heading: string; pillClass: string; badge: string; itemClass: string }
> = {
  blocker: {
    heading: 'Bloqueadores da operação',
    pillClass: 'sa-pill sa-pill--danger',
    badge: 'Bloqueador',
    itemClass: 'sa-pending-item sa-pending-item--blocker',
  },
  attention: {
    heading: 'Atenção necessária',
    pillClass: 'sa-pill sa-pill--warning',
    badge: 'Atenção',
    itemClass: 'sa-pending-item sa-pending-item--attention',
  },
  info: {
    heading: 'Informações e recomendações',
    pillClass: 'sa-pill',
    badge: 'Informação',
    itemClass: 'sa-pending-item',
  },
}

const pillClassByTone: Record<string, string> = {
  ok: 'sa-pill sa-pill--ok',
  active: 'sa-pill sa-pill--active',
  warning: 'sa-pill sa-pill--warning',
  danger: 'sa-pill sa-pill--danger',
  neutral: 'sa-pill',
}

export function CentralAutonomyPanel({
  api,
  readinessReport = null,
  readinessError = '',
  navigate,
  refreshSignal = 0,
  children,
}: {
  api: Api
  readinessReport?: ReadinessReportInput | null
  readinessError?: string
  navigate?: (page: string) => void
  refreshSignal?: number
  children?: ReactNode
}) {
  const [report, setReport] = useState<AutonomyReport | null>(null)
  const [selected, setSelected] = useState<number[]>([])
  const [batchMode, setBatchMode] = useState<AutonomyMode>('supervised')
  const [manualJobChoice, setManualJobChoice] = useState<Record<number, number>>({})
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [confirmation, setConfirmation] = useState<ConfirmState>(null)
  const [resumeTargets, setResumeTargets] = useState<{ accountId: number; pauseId: string }[]>([])
  const revision = useRef<number | null>(null)
  const sequence = useRef(0)
  const mutation = useRef(false)

  const accept = useCallback((next: AutonomyReport) => {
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
        const next = await api<AutonomyReport>('/operations/autonomy', signal ? { signal } : {})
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

  useEffect(() => {
    if (refreshSignal <= 0) return
    const controller = new AbortController()
    const trigger = window.setTimeout(() => void load(controller.signal), 0)
    return () => {
      controller.abort()
      window.clearTimeout(trigger)
    }
  }, [refreshSignal, load])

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
    const targetMode: AutonomyMode =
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
        const refreshed = await api<AutonomyReport>('/operations/autonomy')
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
        await api<AutonomyReport>(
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
  const associatedProfiles =
    report?.profiles.filter((p) => p.platform === 'facebook' && p.browserProfile?.trim()) ?? []
  const resumable = associatedProfiles.filter(
    (p) => selected.includes(p.accountId) && p.pauseRelease?.eligible && p.pauseRelease.pauseId,
  )
  const hasActiveProfileMode = Boolean(
    report?.profiles.some((p) => ['manual', 'supervised', 'full'].includes(p.desiredMode)),
  )

  const kpis = computeOperationalKpis(report, readinessReport)
  const control = summarizeCentralControl(report, error)
  const pendings = buildPriorityPendings(report, readinessReport, error, readinessError)
  const groupedPendings: Record<PendingSeverity, PriorityPendingItem[]> = {
    blocker: pendings.filter((item) => item.severity === 'blocker'),
    attention: pendings.filter((item) => item.severity === 'attention'),
    info: pendings.filter((item) => item.severity === 'info'),
  }
  const decisionCount = report?.recentDecisions?.length ?? 0
  const recoveryCount = report?.recentRecoveries?.length ?? 0
  const envAlertsCount = kpis.criticalReadiness + kpis.commandUnavailable
  const criticalBreakdown = [
    `${kpis.openConflicts} conflito(s)`,
    `${kpis.openAlerts} alerta(s)`,
    ...(envAlertsCount > 0 ? [`${envAlertsCount} ambiente`] : []),
  ].join(' · ')

  const renderPendingRow = (
    item: PriorityPendingItem,
    meta: (typeof severityMeta)[PendingSeverity],
  ) => (
    <div key={item.id} className={meta.itemClass}>
      <div className="sa-pending-row">
        <div className="sa-pending-copy">
          <div className="sa-pending-head">
            <span className="sa-pill">{item.scopeLabel}</span>
            <strong>{item.title}</strong>
          </div>
          <p className="sa-pending-summary">{item.reason}</p>
        </div>
        {item.destination && navigate && (
          <button
            type="button"
            className="readiness-button readiness-button--outline sa-button-compact"
            onClick={() => navigate(item.destination!)}
          >
            Abrir {item.destination} <ArrowRight size={13} aria-hidden="true" />
          </button>
        )}
      </div>
      <details className="sa-pending-more">
        <summary>Detalhes e ação recomendada</summary>
        <div className="sa-pending-more-body">
          <p>
            <b>Consequência:</b> {item.consequence}
          </p>
          <p>
            <b>Ação recomendada:</b> {item.action}
          </p>
        </div>
      </details>
    </div>
  )

  return (
    <>
      {error && (
        <div role="alert" className="sa-alert-strip sa-alert-strip--danger">
          <p>{error}</p>
        </div>
      )}
      {notice && (
        <div role="status" className="sa-alert-strip sa-alert-strip--info">
          <p>{notice}</p>
        </div>
      )}

      {/* 2. Indicadores operacionais */}
      <section className="sa-kpi-grid" aria-label="Indicadores operacionais">
        <article className="sa-kpi-card">
          <span className="sa-kpi-label">Conectados</span>
          <strong className="sa-kpi-value">
            {kpis.available ? `${kpis.connectedProfiles}/${kpis.totalProfiles}` : '—'}
          </strong>
          <span className="sa-kpi-sub">
            {kpis.available ? 'Extensões com sinal recente' : 'API indisponível'}
          </span>
        </article>
        <article
          className={
            'sa-kpi-card' +
            (kpis.available && kpis.eligibleProfiles > 0
              ? ' sa-kpi-card--ok'
              : managed && report?.enabled
                ? ' sa-kpi-card--warning'
                : '')
          }
        >
          <span className="sa-kpi-label">Elegíveis</span>
          <strong className="sa-kpi-value">
            {kpis.available ? `${kpis.eligibleProfiles}/${kpis.totalProfiles}` : '—'}
          </strong>
          <span className="sa-kpi-sub">
            {kpis.available
              ? `${kpis.authorizedProfiles} autorizado(s) · ${kpis.authConfirmedProfiles} FB verificado`
              : 'Estado desconhecido'}
          </span>
        </article>
        <article className="sa-kpi-card">
          <span className="sa-kpi-label">Na fila</span>
          <strong className="sa-kpi-value">{kpis.available ? kpis.pendingJobs : '—'}</strong>
          <span className="sa-kpi-sub">
            {kpis.available ? 'Trabalhos pendentes' : 'Indisponível'}
          </span>
        </article>
        <article className="sa-kpi-card">
          <span className="sa-kpi-label">Em execução</span>
          <strong className="sa-kpi-value">{kpis.available ? kpis.activeJobs : '—'}</strong>
          <span className="sa-kpi-sub">
            {kpis.available ? 'Reserva ativa agora' : 'Indisponível'}
          </span>
        </article>
        <article
          className={
            'sa-kpi-card' + (kpis.available && kpis.reviewJobs > 0 ? ' sa-kpi-card--warning' : '')
          }
        >
          <span className="sa-kpi-label">Em revisão</span>
          <strong className="sa-kpi-value">{kpis.available ? kpis.reviewJobs : '—'}</strong>
          <span className="sa-kpi-sub">
            {!kpis.available
              ? 'Indisponível'
              : kpis.reviewJobs > 0
                ? 'Bloqueia o perfil afetado'
                : 'Nenhuma revisão aberta'}
          </span>
        </article>
        <article className={'sa-kpi-card' + (kpis.criticalCount > 0 ? ' sa-kpi-card--danger' : '')}>
          <span className="sa-kpi-label">Alertas e conflitos</span>
          <strong className="sa-kpi-value">
            {kpis.available || kpis.criticalCount > 0 ? kpis.criticalCount : '—'}
          </strong>
          <span className="sa-kpi-sub">
            {kpis.available || kpis.criticalCount > 0 ? criticalBreakdown : 'Indisponível'}
          </span>
        </article>
      </section>

      {/* 3. Controle central */}
      <article className="sa-section" aria-label="Central de autonomia">
        <div className="sa-section-head">
          <div className="sa-section-heading">
            <h2>
              <SlidersHorizontal size={16} aria-hidden="true" /> Controle central
            </h2>
            <p>
              {report
                ? `Revisão ${report.revision} · Orquestração central de executores`
                : 'Consultando estado da política central'}
            </p>
          </div>
          <div className="sa-action-group">
            <span className={pillClassByTone[control.tone]}>{control.situationLabel}</span>
            <button
              type="button"
              className="readiness-button readiness-button--outline sa-button-compact"
              disabled={busy}
              onClick={() => void load()}
            >
              <RefreshCcw size={14} aria-hidden="true" /> Atualizar
            </button>
          </div>
        </div>

        <dl className="sa-control-strip">
          <div className="sa-control-metric">
            <dt>Modo de operação</dt>
            <dd>{control.operationModeLabel}</dd>
          </div>
          <div className="sa-control-metric">
            <dt>Autorização global</dt>
            <dd>
              {!report
                ? 'Indisponível'
                : !managed
                  ? 'Não migrado (legado)'
                  : report.enabled
                    ? 'Ligada (despacho autorizado)'
                    : 'Autorização global desligada'}
            </dd>
          </div>
          <div className="sa-control-metric">
            <dt>Política aplicada</dt>
            <dd>
              {!report
                ? 'Indisponível'
                : `${kpis.appliedProfiles}/${kpis.totalProfiles} perfil(is) na rev. ${report.revision}`}
            </dd>
          </div>
          <div className="sa-control-metric">
            <dt>Capacidade efetiva</dt>
            <dd>
              {!report
                ? 'Indisponível'
                : `${kpis.eligibleProfiles}/${kpis.totalProfiles} perfil(is) elegível(is)`}
            </dd>
          </div>
        </dl>

        {control.blockers.length > 0 && (
          <div
            role="status"
            className={
              'sa-alert-strip' +
              (report?.activationReadiness.commandStateUnavailable ||
              (report?.summary?.openConflictsCount ?? 0) > 0
                ? ' sa-alert-strip--danger'
                : '')
            }
          >
            {control.blockers.map((blocker) => (
              <p key={blocker.code}>
                <strong>Bloqueio:</strong> {blocker.message}
              </p>
            ))}
          </div>
        )}

        {!report ? (
          <p className="sa-control-note">
            Política indisponível ou aguardando leitura. Nenhum comando habilitado.
          </p>
        ) : !managed ? (
          <div className="sa-control-actions">
            <p className="sa-control-note">
              <strong>Próxima ação:</strong> {control.nextRecommendedAction} A migração é definitiva
              e inicia com a execução parada.
            </p>
            <button
              type="button"
              className="readiness-button readiness-button--primary sa-button-compact"
              disabled={busy || !report.activationReadiness.ready || report.truncated}
              onClick={() => setConfirmation({ kind: 'activate' })}
            >
              <ShieldCheck size={15} aria-hidden="true" /> Preparar controle central
            </button>
          </div>
        ) : (
          <>
            <div className="sa-control-actions">
              <div className="sa-action-group">
                <button
                  type="button"
                  className={
                    'readiness-button sa-button-compact ' +
                    (!report.enabled ? 'readiness-button--primary' : 'readiness-button--outline')
                  }
                  disabled={busy || report.enabled || report.truncated || !hasActiveProfileMode}
                  onClick={() => setConfirmation({ kind: 'enable' })}
                >
                  <PlayCircle size={15} aria-hidden="true" /> Autorizar consumo global
                </button>
                <button
                  type="button"
                  className={
                    'readiness-button sa-button-compact ' +
                    (report.enabled ? 'readiness-button--primary' : 'readiness-button--outline')
                  }
                  disabled={busy || !report.enabled}
                  onClick={() => void apply('pause')}
                >
                  <PauseCircle size={15} aria-hidden="true" /> Pausar todos
                </button>
              </div>
              <p className="sa-control-note">
                <strong>Próxima ação:</strong> {control.nextRecommendedAction}
              </p>
            </div>

            <div className="sa-batch-bar">
              <label>
                <input
                  type="checkbox"
                  checked={
                    associatedProfiles.length > 0 &&
                    associatedProfiles.every((p) => selected.includes(p.accountId))
                  }
                  disabled={busy || report.truncated || !associatedProfiles.length}
                  onChange={(e) => {
                    setConfirmation(null)
                    setSelected(e.target.checked ? associatedProfiles.map((p) => p.accountId) : [])
                  }}
                />
                Selecionar todos os associados ({selected.length})
              </label>
              <select
                className="sa-select"
                aria-label="Modo em lote para perfis selecionados"
                value={batchMode}
                disabled={busy || report.truncated}
                onChange={(e) => setBatchMode(e.target.value as AutonomyMode)}
              >
                <option value="supervised">Supervisionado</option>
                <option value="full">Autônomo completo (full)</option>
                <option value="manual">Manual</option>
                <option value="disabled">Desativado</option>
              </select>
              <button
                type="button"
                className="readiness-button readiness-button--outline sa-button-compact"
                disabled={busy || report.truncated || !selected.length}
                onClick={() =>
                  setConfirmation({
                    kind: 'authorize',
                    mode: batchMode,
                    accountIds: selected,
                  })
                }
              >
                Aplicar modo
              </button>
              <button
                type="button"
                className="readiness-button readiness-button--outline sa-button-compact"
                disabled={busy || report.truncated || !selected.length}
                onClick={() => setConfirmation({ kind: 'disable', accountIds: selected })}
              >
                Desautorizar
              </button>
              <button
                type="button"
                className="readiness-button readiness-button--outline sa-button-compact"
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
            style={{ marginBottom: 0 }}
          >
            <p style={{ marginTop: 0 }}>
              {confirmation.kind === 'activate'
                ? 'Ativar gerenciamento central sem iniciar consumo. A migração é definitiva (não retorna ao modo legado) e exige extensões no Protocolo 3.'
                : confirmation.kind === 'enable'
                  ? 'Ligar a autorização global da Central de Autonomia. Perfis configurados em supervisionado ou full poderão receber despachos do servidor; perfis em manual aguardam disparo explícito.'
                  : confirmation.kind === 'authorize'
                    ? `Definir modo "${modeDisplayLabels[confirmation.mode]}" para ${confirmation.accountIds.length} perfil(is).` +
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
            <div className="sa-action-group">
              <button
                type="button"
                className="readiness-button readiness-button--primary sa-button-compact"
                onClick={() => void apply(confirmation.kind, confirmation)}
                disabled={busy}
              >
                Confirmar alteração
              </button>
              <button
                type="button"
                className="readiness-button readiness-button--quiet sa-button-compact"
                onClick={() => setConfirmation(null)}
              >
                Cancelar
              </button>
            </div>
          </div>
        )}

        {report?.truncated && (
          <p role="status" className="sa-control-note">
            Lista parcial; alterações coletivas indisponíveis.
          </p>
        )}
      </article>

      {/* 4. Perfis executores */}
      <article className="sa-section" aria-label="Perfis executores">
        <div className="sa-section-head">
          <div className="sa-section-heading">
            <h2>
              <Users size={16} aria-hidden="true" /> Perfis executores
            </h2>
            <p>
              {report
                ? `${report.profiles.length} perfil(is) cadastrado(s) · conexão, autorização e login no Facebook avaliados separadamente`
                : 'Aguardando leitura dos perfis'}
            </p>
          </div>
        </div>

        {!report ? (
          <p className="sa-control-note">
            Nenhum perfil carregado enquanto a política central estiver indisponível.
          </p>
        ) : report.profiles.length === 0 ? (
          <p className="sa-control-note">Nenhum perfil social cadastrado nesta organização.</p>
        ) : (
          <div className="sa-profile-grid">
            {report.profiles.map((profile) => {
              const card = summarizeProfileCard(profile, report)
              const exec = profile.executor
              const pending = profile.pendingJobs ?? []
              const chosenJobId = manualJobChoice[profile.accountId] ?? pending[0]?.id ?? 0
              const chosenJob = pending.find((j) => j.id === chosenJobId) ?? pending[0]
              const cardBorderClass =
                card.tone === 'danger'
                  ? ' sa-profile-card--danger'
                  : card.tone === 'warning'
                    ? ' sa-profile-card--warning'
                    : card.tone === 'ok'
                      ? ' sa-profile-card--ok'
                      : ''
              const lastContact =
                profile.application?.reportedAt ??
                profile.synchronization.observedAt ??
                exec?.lastSeenAt ??
                null

              return (
                <article
                  key={profile.accountId}
                  className={'sa-profile-card' + cardBorderClass}
                  aria-label={`Perfil ${profile.label}`}
                >
                  <div className="sa-profile-top">
                    <div className="sa-profile-id">
                      {managed && (
                        <input
                          type="checkbox"
                          aria-label={`Selecionar perfil ${profile.label}`}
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
                        />
                      )}
                      <div>
                        <strong>{profile.label}</strong>
                        <span className="sa-meta-stamp">
                          {profile.browserProfile || 'Sem associação Brave'}
                        </span>
                      </div>
                    </div>
                    <span className={card.online ? 'sa-pill sa-pill--ok' : 'sa-pill'}>
                      {card.connectionLabel}
                    </span>
                  </div>

                  <dl className="sa-profile-facts">
                    <div>
                      <dt>Modo configurado</dt>
                      <dd>{card.configuredModeLabel}</dd>
                    </div>
                    <div>
                      <dt>Situação atual</dt>
                      <dd>{card.currentSituationLabel}</dd>
                    </div>
                    <div>
                      <dt>Autenticação no Facebook</dt>
                      <dd>{card.facebookAuthLabel}</dd>
                    </div>
                    <div>
                      <dt>Capacidade operacional</dt>
                      <dd>{card.capacitySummary}</dd>
                    </div>
                    <div>
                      <dt>Versão carregada</dt>
                      <dd>{card.loadedVersionLabel}</dd>
                    </div>
                    <div>
                      <dt>Estado da recuperação</dt>
                      <dd>{card.recoveryStateLabel}</dd>
                    </div>
                  </dl>

                  {(card.policyOutdated ||
                    card.selectorOutdated ||
                    card.buildStatus === 'incompatible' ||
                    card.isolatedJobsCount > 0 ||
                    profile.pauseRelease?.pending) && (
                    <div className="sa-control-actions">
                      {(card.policyOutdated || profile.pauseRelease?.pending) && (
                        <span className="sa-pill sa-pill--warning">{card.policyStatusLabel}</span>
                      )}
                      {card.buildStatus === 'incompatible' ? (
                        <span className="sa-pill sa-pill--danger">
                          Build incompatível no navegador
                        </span>
                      ) : card.selectorOutdated ? (
                        <span className="sa-pill sa-pill--warning">
                          Build/seletores desatualizados no navegador
                        </span>
                      ) : null}
                      {card.isolatedJobsCount > 0 && (
                        <span className="sa-pill">
                          {card.isolatedJobsCount} falha(s) pré-publicação isolada(s)
                        </span>
                      )}
                    </div>
                  )}

                  {card.currentWorkLabel && (
                    <div className="sa-profile-work">Trabalho atual: {card.currentWorkLabel}</div>
                  )}

                  {card.mainBlockReason && (
                    <div
                      className={
                        'sa-profile-block' +
                        (card.tone === 'danger' ? ' sa-profile-block--danger' : '')
                      }
                    >
                      <strong>Bloqueio:</strong> {card.mainBlockReason}
                      {card.exactBlockCode ? ` (${card.exactBlockCode})` : ''}
                    </div>
                  )}

                  {(card.lastValidationReason || card.historicalFillReason) && (
                    <div className="sa-profile-block">
                      <strong>Motivo atualizado:</strong>{' '}
                      {card.lastValidationReason || card.historicalFillReason}
                    </div>
                  )}

                  <p className="sa-profile-next">
                    <strong>Próxima ação:</strong> {card.nextRelevantAction}
                  </p>

                  {managed && profile.platform === 'facebook' && profile.browserProfile?.trim() && (
                    <div className="sa-profile-controls">
                      <select
                        className="sa-select"
                        aria-label={`Modo individual do perfil ${profile.label}`}
                        value={profile.desiredMode}
                        disabled={busy}
                        onChange={(e) => {
                          const nextMode = e.target.value as AutonomyMode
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
                              className="sa-select"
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
                              className="readiness-button readiness-button--outline sa-button-compact"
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
                      {report.enabled &&
                        profile.pauseRelease?.eligible &&
                        profile.pauseRelease.pauseId && (
                          <button
                            type="button"
                            className="readiness-button readiness-button--outline sa-button-compact"
                            disabled={busy || report.truncated}
                            onClick={() => {
                              setResumeTargets([
                                {
                                  accountId: profile.accountId,
                                  pauseId: profile.pauseRelease.pauseId!,
                                },
                              ])
                              setConfirmation({ kind: 'resume' })
                            }}
                          >
                            Retomar pausa voluntária
                          </button>
                        )}
                    </div>
                  )}

                  <details className="sa-profile-details">
                    <summary>
                      <span>Detalhes técnicos</span>
                      <ChevronDown size={14} aria-hidden="true" />
                    </summary>
                    <div className="sa-profile-details-body">
                      <dl className="sa-tech-dl">
                        <div>
                          <dt>Protocolo:</dt>
                          <dd>{card.protocolLabel}</dd>
                        </div>
                        <div>
                          <dt>Versão carregada:</dt>
                          <dd>{card.loadedVersionLabel}</dd>
                        </div>
                        <div>
                          <dt>Situação da política:</dt>
                          <dd>{card.policyStatusLabel}</dd>
                        </div>
                        <div>
                          <dt>Última comunicação:</dt>
                          <dd>{formatShortDateTime(lastContact)}</dd>
                        </div>
                        <div>
                          <dt>Versões dos seletores:</dt>
                          <dd>{card.selectorVersionsLabel}</dd>
                        </div>
                        <div>
                          <dt>Relatório histórico de preenchimento:</dt>
                          <dd>{card.historicalFillLabel ?? 'Nenhum relatório registrado'}</dd>
                        </div>
                        {card.historicalFillReason && (
                          <div>
                            <dt>Motivo no relatório histórico:</dt>
                            <dd>{card.historicalFillReason}</dd>
                          </div>
                        )}
                        {card.fillQualityLabel && (
                          <div>
                            <dt>Indicadores do preenchimento:</dt>
                            <dd>{card.fillQualityLabel}</dd>
                          </div>
                        )}
                        <div>
                          <dt>Última validação de recuperação:</dt>
                          <dd>{card.lastValidationLabel}</dd>
                        </div>
                        {card.lastValidationReason && (
                          <div>
                            <dt>Motivo da última validação:</dt>
                            <dd>{card.lastValidationReason}</dd>
                          </div>
                        )}
                        <div>
                          <dt>Próxima tentativa elegível:</dt>
                          <dd>{card.nextEligibleLabel}</dd>
                        </div>
                        {card.executionElapsedLabel && (
                          <div>
                            <dt>Tempo em execução:</dt>
                            <dd>{card.executionElapsedLabel}</dd>
                          </div>
                        )}
                        {card.evidenceSummaryLabel && (
                          <div>
                            <dt>Evidências disponíveis:</dt>
                            <dd>{card.evidenceSummaryLabel}</dd>
                          </div>
                        )}
                        <div>
                          <dt>Instância técnica:</dt>
                          <dd>Omitida no painel por segurança (validada no servidor)</dd>
                        </div>
                      </dl>
                      {profile.policySync && (
                        <p>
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
                          <p>
                            Diagnóstico operacional: Extensão{' '}
                            {exec.extensionConnected ? 'conectada' : 'desconectada'} · Autenticação{' '}
                            {exec.authConfirmed ? 'confirmada' : card.facebookAuthLabel} ·
                            Disponível: {exec.profileAvailable ? 'Sim' : 'Não'} · Autorizado:{' '}
                            {exec.profileAuthorized ? 'Sim' : 'Não'} · Elegível:{' '}
                            {exec.profileEligibleForExecution ? 'Sim' : 'Não'} · Em execução:{' '}
                            {exec.profileExecuting ? 'Sim' : 'Não'} · Bloqueado:{' '}
                            {exec.profileBlocked ? 'Sim' : 'Não'} · Em recuperação:{' '}
                            {exec.profileRecovering
                              ? exec.recoveryUntil
                                ? `Sim (até ${formatShortDateTime(exec.recoveryUntil)})`
                                : 'Sim'
                              : 'Não'}
                          </p>
                          <p>
                            Execução: {executionStageLabels[exec.executionState]}
                            {exec.queue.nextAllowedAt
                              ? ` · Próxima liberação: ${formatShortDateTime(exec.queue.nextAllowedAt)}`
                              : ''}
                            {exec.queue.nextScheduledAt
                              ? ` · Próximo agendado: ${formatShortDateTime(exec.queue.nextScheduledAt)}`
                              : ''}
                          </p>
                          {profile.activeCommand && (
                            <p>
                              Comando ativo: #{profile.activeCommand.jobId} (
                              {profile.activeCommand.deliveryState}/{profile.activeCommand.ackState}
                              , rev. {profile.activeCommand.policyRevision})
                            </p>
                          )}
                          {exec.lastFailure && (
                            <p>
                              Última falha: trabalho #{exec.lastFailure.jobId} (
                              {exec.lastFailure.errorCode}) em{' '}
                              {formatShortDateTime(exec.lastFailure.at)}
                            </p>
                          )}
                        </>
                      )}
                      {profile.synchronization.localPause &&
                        profile.synchronization.localPause !== 'none' && (
                          <p>
                            Pausa local:{' '}
                            {localPauseLabels[profile.synchronization.localPause] ??
                              profile.synchronization.localPause}
                          </p>
                        )}
                      {profile.lastDecision && (
                        <p>
                          Última decisão do orquestrador: {profile.lastDecision.reason} (
                          {formatShortDateTime(profile.lastDecision.createdAt)})
                        </p>
                      )}
                      {profile.observed?.guidance && <p>{profile.observed.guidance}</p>}
                    </div>
                  </details>
                </article>
              )
            })}
          </div>
        )}
      </article>

      {/* 5. Pendências prioritárias */}
      <article className="sa-section" aria-label="Pendências prioritárias">
        <div className="sa-section-head">
          <div className="sa-section-heading">
            <h2>
              <AlertTriangle size={16} aria-hidden="true" /> Pendências prioritárias
            </h2>
            <p>
              Lista consolidada sem duplicações, diferenciando escopo global, perfil e itens
              específicos
            </p>
          </div>
          <div className="sa-action-group">
            {groupedPendings.blocker.length > 0 && (
              <span className="sa-pill sa-pill--danger">
                {groupedPendings.blocker.length} bloqueador(es)
              </span>
            )}
            {groupedPendings.attention.length > 0 && (
              <span className="sa-pill sa-pill--warning">
                {groupedPendings.attention.length} atenção
              </span>
            )}
            {groupedPendings.info.length > 0 && (
              <span className="sa-pill">{groupedPendings.info.length} informação(ões)</span>
            )}
            {pendings.length === 0 && <span className="sa-pill sa-pill--ok">Sem pendências</span>}
          </div>
        </div>

        {pendings.length === 0 ? (
          <p className="sa-control-note">Nenhuma pendência operacional identificada no momento.</p>
        ) : (
          <div className="sa-pending-groups">
            {(['blocker', 'attention'] as PendingSeverity[]).map((severity) => {
              const list = groupedPendings[severity]
              if (!list.length) return null
              const meta = severityMeta[severity]
              return (
                <div key={severity} className="sa-pending-group">
                  <h3 className="sa-pending-group-title">
                    <span className={meta.pillClass}>{meta.badge}</span>
                    {meta.heading} ({list.length})
                  </h3>
                  {list.map((item) => renderPendingRow(item, meta))}
                </div>
              )
            })}
            {groupedPendings.info.length > 0 && (
              <details className="sa-info-collapse">
                <summary>
                  <span>Informações e recomendações opcionais ({groupedPendings.info.length})</span>
                  <ChevronDown size={14} aria-hidden="true" />
                </summary>
                <div className="sa-pending-group">
                  {groupedPendings.info.map((item) => renderPendingRow(item, severityMeta.info))}
                </div>
              </details>
            )}
          </div>
        )}
      </article>

      {/* 6. Integrações, segurança e recuperação + 7. Assistente de correção guiada */}
      {children}

      {/* 8. Histórico e detalhes técnicos */}
      <details className="sa-collapsible" aria-label="Histórico e detalhes técnicos">
        <summary className="sa-collapsible-summary">
          <div className="sa-collapsible-title">
            <History size={16} aria-hidden="true" />
            <div>
              <strong>Histórico e detalhes técnicos</strong>
              <small>
                Decisões recentes do orquestrador, recuperações automáticas e totais 24h
              </small>
            </div>
          </div>
          <div className="sa-collapsible-meta">
            <span className="sa-pill">{decisionCount} decisão(ões)</span>
            <span className="sa-pill">{recoveryCount} recuperação(ões)</span>
            <ChevronDown size={16} aria-hidden="true" />
          </div>
        </summary>
        <div className="sa-collapsible-body">
          <p className="sa-control-note">
            <strong>Histórico do orquestrador:</strong> o servidor decide o despacho por perfil nos
            modos desativado, manual, supervisionado e autônomo completo (full), com revalidação de
            política, estoque e conflitos antes de qualquer publicação.
          </p>
          <div className="sa-history-grid">
            <div className="sa-history-list">
              <h3 className="sa-pending-group-title">Decisões recentes</h3>
              {decisionCount > 0 ? (
                report!.recentDecisions!.slice(0, 10).map((d) => (
                  <div key={d.id} className="sa-history-row">
                    <strong>{d.accountLabel || 'Organização'}</strong> · {d.decision} (
                    {formatShortDateTime(d.createdAt)}) — {d.reason}
                  </div>
                ))
              ) : (
                <p className="sa-control-note">Nenhuma decisão recente registrada.</p>
              )}
            </div>
            <div className="sa-history-list">
              <h3 className="sa-pending-group-title">Recuperações automáticas recentes</h3>
              {recoveryCount > 0 ? (
                report!.recentRecoveries!.slice(0, 8).map((r) => (
                  <div key={r.id} className="sa-history-row">
                    <strong>Trabalho #{r.jobId}</strong> ({r.accountLabel || 'Perfil'}) ·{' '}
                    {r.eventType} ({formatShortDateTime(r.createdAt)})
                  </div>
                ))
              ) : (
                <p className="sa-control-note">
                  Nenhuma recuperação automática recente registrada.
                </p>
              )}
            </div>
          </div>
          {report?.summary && (
            <p className="sa-control-note">
              <ShieldAlert size={13} aria-hidden="true" /> Totais 24h:{' '}
              {report.summary.recoveries24h} recuperação(ões) · {report.summary.errorJobsCount}{' '}
              trabalho(s) em erro · {report.summary.compatibleProfiles} perfil(is) no Protocolo 3.
            </p>
          )}
        </div>
      </details>
    </>
  )
}
