import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Activity,
  AlertTriangle,
  Ban,
  CheckCircle2,
  History,
  Info,
  Layers,
  Lock,
  RefreshCw,
  Rocket,
  Save,
  ShieldCheck,
  Sliders,
  Users,
} from 'lucide-react'
import { isAbortError, type ToastTone } from './api-client'
import {
  DataTableWrap,
  EmptyState,
  KpiCard,
  KpiGrid,
  PageHeader,
  ProgressBar,
  SectionCard,
  StatusBadge,
} from './ui'
import {
  formatBlockReason,
  formatMemberDisplay,
  type CampaignProfileOption,
  type CampaignStrategy,
} from './campaign-helpers'
import { ImmediateCampaignModal } from './ImmediateCampaignModal'

type ApiFn = <T = Record<string, unknown>>(
  path: string,
  options?: RequestInit & { silent?: boolean; retry?: boolean },
) => Promise<T>

type CampaignWeights = {
  members: number
  relevance: number
  history: number
  freshness: number
}

type CampaignSettings = {
  defaultStrategy: CampaignStrategy
  maxGroupsPerJob: number
  weights: CampaignWeights
  rotationCooldownHours: number
  updatedAt: string | null
}

type RankedGroup = {
  id: number
  name: string
  url: string
  groupKey: string
  active: boolean
  category: string
  regionLabel: string
  availabilityStatus: string
  memberCount: number | null
  memberCountKnown: boolean
  memberCountApproximate: boolean
  confirmedPublications: number
  score: number
  scoreMembers: number
  scoreRelevance: number
  scoreHistory: number
  scoreFreshness: number
  eligibleAccountIds: number[]
  restrictedAccountIds: number[]
  activeReservation: {
    publicationJobId: number
    accountId: number
    campaignId: number | null
    expiresAt: string
  } | null
}

type CampaignJobGroup = {
  groupId: number
  groupKey: string
  groupName: string
  rankPosition: number
  score: number
  memberCount: number | null
  memberCountKnown: boolean
  memberCountApproximate: boolean
  status: string
}

type CampaignJobDetail = {
  id: number
  publicationJobId: number | null
  vehicleId: number
  vehicleLabel: string
  vehicleStatus: string
  accountId: number
  accountLabel: string
  disposition: 'created' | 'expedited' | 'skipped'
  effectiveStatus: string
  jobStatus: string | null
  errorCode: string | null
  uncertainPublication: boolean
  blockReason: string
  blockMessage: string
  requestedGroupsCount: number
  assignedGroupsCount: number
  grossPotentialMembers: number
  hasApproximateMembers: boolean
  unknownMemberGroupsCount: number
  groups: CampaignJobGroup[]
}

type CampaignProfileProgress = {
  accountId: number
  accountLabel: string
  total: number
  pending: number
  active: number
  completed: number
  failed: number
  review: number
  canceled: number
  skipped: number
  assignedGroups: number
  activeGroupLocks: number
  grossPotentialMembers: number
}

type CampaignSummaryRow = {
  id: number
  name: string
  triggerSource: string
  strategy: CampaignStrategy
  maxGroupsPerJob: number
  status: string
  roundNumber: number
  totalVehiclesEvaluated: number
  jobsCreated: number
  jobsExpedited: number
  jobsSkipped: number
  totalAssignedGroups: number
  grossPotentialMembers: number
  hasApproximateMembers: boolean
  unknownMemberGroupsCount: number
  startedAt: string
  completedAt: string | null
  counts: {
    pending: number
    active: number
    completed: number
    failed: number
    review: number
    canceled: number
    skipped: number
  }
}

type CampaignDetail = CampaignSummaryRow & {
  weights: CampaignWeights
  selectedAccountIds: number[]
  grossMembersDisclaimer: string
  profileProgress: CampaignProfileProgress[]
  rounds: Array<{
    id: number
    roundNumber: number
    strategy: string
    assignedJobsCount: number
    assignedGroupsCount: number
    grossPotentialMembers: number
    createdAt: string
  }>
  jobs: CampaignJobDetail[]
}

type CampaignsOverviewPayload = {
  settings: CampaignSettings
  profiles: CampaignProfileOption[]
  eligibleSummary: {
    activeVehicles: number
    readyVehicles: number
    soldVehicles: number
    eligibleProfiles: number
    onlineProfiles: number
    activeGroupLocks: number
  }
  rankedGroups: RankedGroup[]
  campaigns: CampaignSummaryRow[]
  activeCampaign: CampaignDetail | null
  grossMembersDisclaimer: string
}

const STRATEGY_LABELS: Record<CampaignStrategy, string> = {
  balanced_rotation: 'Rotação equilibrada',
  top_ranked: 'Maior pontuação',
  round_robin: 'Rodízio sequencial',
}

function statusBadgeForCampaign(status: string) {
  if (status === 'completed') return <StatusBadge tone="ok">Concluída</StatusBadge>
  if (status === 'active') return <StatusBadge tone="info">Ativa</StatusBadge>
  if (status === 'partial') return <StatusBadge tone="warning">Parcial</StatusBadge>
  if (status === 'canceled') return <StatusBadge tone="neutral">Cancelada</StatusBadge>
  return <StatusBadge tone="danger">Bloqueada</StatusBadge>
}

function statusBadgeForJob(job: CampaignJobDetail) {
  if (job.disposition === 'skipped') return <StatusBadge tone="warning">Bloqueado</StatusBadge>
  if (job.effectiveStatus === 'completed' || job.effectiveStatus === 'removed')
    return <StatusBadge tone="ok">Concluído</StatusBadge>
  if (job.effectiveStatus === 'filling') return <StatusBadge tone="info">Em execução</StatusBadge>
  if (job.effectiveStatus === 'pending') return <StatusBadge tone="neutral">Pendente</StatusBadge>
  if (job.effectiveStatus === 'awaiting_confirmation')
    return (
      <StatusBadge tone="warning">
        {job.uncertainPublication ? 'Incerto' : 'Em revisão'}
      </StatusBadge>
    )
  if (job.effectiveStatus === 'canceled') return <StatusBadge tone="neutral">Cancelado</StatusBadge>
  return <StatusBadge tone="danger">Com falha</StatusBadge>
}

export function CampaignsCenterView({
  api,
  canManage,
  notify,
  onNavigate,
  embedded = false,
}: {
  api: ApiFn
  canManage: boolean
  notify: (message: string, tone?: ToastTone) => void
  onNavigate?: (page: string) => void
  embedded?: boolean
}) {
  const [data, setData] = useState<CampaignsOverviewPayload | null>(null)
  const [selectedCampaign, setSelectedCampaign] = useState<CampaignDetail | null>(null)
  const [loading, setLoading] = useState(true)
  const [savingSettings, setSavingSettings] = useState(false)
  const [reconciling, setReconciling] = useState(false)
  const [canceling, setCanceling] = useState(false)
  const [launchOpen, setLaunchOpen] = useState(false)
  const [jobTab, setJobTab] = useState<
    'all' | 'pending' | 'active' | 'completed' | 'failed' | 'skipped'
  >('all')

  const [strategy, setStrategy] = useState<CampaignStrategy>('balanced_rotation')
  const [maxGroups, setMaxGroups] = useState<number>(20)
  const [weights, setWeights] = useState<CampaignWeights>({
    members: 60,
    relevance: 20,
    history: 10,
    freshness: 10,
  })
  const [cooldownHours, setCooldownHours] = useState<number>(24)

  const notifyRef = useRef(notify)
  useEffect(() => {
    notifyRef.current = notify
  }, [notify])

  const loadOverview = useCallback(
    async (signal?: AbortSignal, focusCampaignId?: number) => {
      const reqOpts = signal ? { signal } : {}
      try {
        const overview = await api<CampaignsOverviewPayload>('/campaigns/overview', reqOpts)
        setData(overview)
        if (overview.settings) {
          setStrategy(overview.settings.defaultStrategy)
          setMaxGroups(overview.settings.maxGroupsPerJob)
          setWeights(overview.settings.weights)
          setCooldownHours(overview.settings.rotationCooldownHours)
        }
        if (focusCampaignId) {
          const detail = await api<{ campaign: CampaignDetail }>(
            `/campaigns/${focusCampaignId}`,
            reqOpts,
          )
          setSelectedCampaign(detail.campaign)
        } else {
          setSelectedCampaign(overview.activeCampaign)
        }
      } catch (err) {
        if (!isAbortError(err)) {
          notifyRef.current(
            err instanceof Error
              ? err.message
              : 'Não foi possível carregar a Central de Campanhas.',
            'error',
          )
        }
      } finally {
        setLoading(false)
      }
    },
    [api],
  )

  useEffect(() => {
    const controller = new AbortController()
    let active = true
    void (async () => {
      try {
        const overview = await api<CampaignsOverviewPayload>('/campaigns/overview', {
          signal: controller.signal,
        })
        if (!active) return
        setData(overview)
        if (overview.settings) {
          setStrategy(overview.settings.defaultStrategy)
          setMaxGroups(overview.settings.maxGroupsPerJob)
          setWeights(overview.settings.weights)
          setCooldownHours(overview.settings.rotationCooldownHours)
        }
        setSelectedCampaign(overview.activeCampaign)
      } catch (err) {
        if (active && !isAbortError(err)) {
          notifyRef.current(
            err instanceof Error
              ? err.message
              : 'Não foi possível carregar a Central de Campanhas.',
            'error',
          )
        }
      } finally {
        if (active) setLoading(false)
      }
    })()
    return () => {
      active = false
      controller.abort()
    }
  }, [api])

  const loadCampaignById = useCallback(
    async (id: number) => {
      try {
        const res = await api<{ campaign: CampaignDetail }>(`/campaigns/${id}`)
        setSelectedCampaign(res.campaign)
      } catch (err) {
        if (!isAbortError(err)) {
          notifyRef.current(
            err instanceof Error ? err.message : 'Falha ao carregar detalhes da campanha.',
            'error',
          )
        }
      }
    },
    [api],
  )

  const weightsSum = weights.members + weights.relevance + weights.history + weights.freshness
  const selectedCampaignId = selectedCampaign?.id

  const handleSaveSettings = useCallback(async () => {
    if (!canManage || weightsSum !== 100) return
    setSavingSettings(true)
    try {
      await api('/campaigns/settings', {
        method: 'PATCH',
        body: JSON.stringify({
          defaultStrategy: strategy,
          maxGroupsPerJob: maxGroups,
          weights,
          rotationCooldownHours: cooldownHours,
        }),
      })
      notifyRef.current('Pesos do ranking e estratégia de distribuição atualizados.', 'success')
      await loadOverview(undefined, selectedCampaignId)
    } catch (err) {
      notifyRef.current(
        err instanceof Error ? err.message : 'Não foi possível salvar os pesos do ranking.',
        'error',
      )
    } finally {
      setSavingSettings(false)
    }
  }, [
    api,
    canManage,
    cooldownHours,
    loadOverview,
    maxGroups,
    selectedCampaignId,
    strategy,
    weights,
    weightsSum,
  ])

  const handleReconcile = useCallback(async () => {
    if (!canManage) return
    setReconciling(true)
    try {
      const res = await api<{ reconciledCount: number; fencedCount: number }>(
        '/campaigns/reconcile',
        { method: 'POST' },
      )
      notifyRef.current(
        `Reconciliação concluída: ${res.reconciledCount} reserva(s) ajustada(s), ${res.fencedCount} cercada(s) por incerteza.`,
        'success',
      )
      await loadOverview(undefined, selectedCampaignId)
    } catch (err) {
      notifyRef.current(
        err instanceof Error ? err.message : 'Falha ao reconciliar reservas de campanha.',
        'error',
      )
    } finally {
      setReconciling(false)
    }
  }, [api, canManage, loadOverview, selectedCampaignId])

  const handleCancelCampaign = useCallback(async () => {
    if (!canManage || !selectedCampaign || selectedCampaign.status !== 'active') return
    setCanceling(true)
    try {
      const res = await api<{ canceledJobs: number; preservedJobs: number }>(
        `/campaigns/${selectedCampaign.id}/cancel`,
        { method: 'POST' },
      )
      notifyRef.current(
        `Campanha #${selectedCampaign.id} cancelada: ${res.canceledJobs} pendente(s) cancelado(s), ${res.preservedJobs} preservado(s).`,
        'warning',
      )
      await loadOverview(undefined, selectedCampaign.id)
    } catch (err) {
      notifyRef.current(err instanceof Error ? err.message : 'Falha ao cancelar campanha.', 'error')
    } finally {
      setCanceling(false)
    }
  }, [api, canManage, loadOverview, selectedCampaign])

  const filteredJobs = useMemo(() => {
    const jobs = selectedCampaign?.jobs || []
    if (jobTab === 'all') return jobs
    if (jobTab === 'skipped') return jobs.filter((j) => j.disposition === 'skipped')
    if (jobTab === 'pending')
      return jobs.filter((j) => j.disposition !== 'skipped' && j.effectiveStatus === 'pending')
    if (jobTab === 'active')
      return jobs.filter((j) => j.disposition !== 'skipped' && j.effectiveStatus === 'filling')
    if (jobTab === 'completed')
      return jobs.filter(
        (j) =>
          j.disposition !== 'skipped' &&
          (j.effectiveStatus === 'completed' || j.effectiveStatus === 'removed'),
      )
    return jobs.filter(
      (j) =>
        j.disposition !== 'skipped' &&
        ['error', 'awaiting_confirmation', 'canceled'].includes(j.effectiveStatus),
    )
  }, [selectedCampaign, jobTab])

  const eligibleSummary = data?.eligibleSummary
  const active = selectedCampaign

  return (
    <section
      className={embedded ? 'campaigns-page campaigns-page--embedded' : 'content campaigns-page'}
      aria-label="Central de Campanhas"
    >
      {embedded ? (
        <div className="camp-embedded-head">
          <div>
            <h2>Central de Campanhas</h2>
            <p>
              Disparo imediato multi-perfil, ranking de grupos, distribuição sem colisão e rotação
              coordenada.
            </p>
          </div>
          <div className="camp-header-actions">
            <button
              type="button"
              className="secondary"
              onClick={() => void loadOverview(undefined, selectedCampaign?.id)}
              disabled={loading}
            >
              <RefreshCw size={15} />
              Atualizar
            </button>
            {canManage && (
              <button
                type="button"
                className="secondary"
                onClick={() => void handleReconcile()}
                disabled={reconciling}
              >
                <ShieldCheck size={15} />
                Reconciliar reservas
              </button>
            )}
            {canManage && (
              <button type="button" className="primary" onClick={() => setLaunchOpen(true)}>
                <Rocket size={15} />
                Publicar veículos disponíveis agora
              </button>
            )}
          </div>
        </div>
      ) : (
        <PageHeader
          kicker="MOTOR DE DISTRIBUIÇÃO INTELIGENTE"
          title="Central de Campanhas"
          subtitle="Disparo imediato multi-perfil, ranking configurável de grupos, distribuição sem colisão e rotação coordenada."
          actions={
            <div className="camp-header-actions">
              <button
                type="button"
                className="secondary"
                onClick={() => void loadOverview(undefined, selectedCampaign?.id)}
                disabled={loading}
              >
                <RefreshCw size={15} />
                Atualizar
              </button>
              {canManage && (
                <button
                  type="button"
                  className="secondary"
                  onClick={() => void handleReconcile()}
                  disabled={reconciling}
                >
                  <ShieldCheck size={15} />
                  Reconciliar reservas
                </button>
              )}
              {canManage && (
                <button type="button" className="primary" onClick={() => setLaunchOpen(true)}>
                  <Rocket size={15} />
                  Publicar veículos disponíveis agora
                </button>
              )}
            </div>
          }
        />
      )}

      <div className="camp-disclaimer" role="note">
        <Info size={15} />
        <span>
          {data?.grossMembersDisclaimer ||
            'Público potencial bruto representa a soma bruta de membros dos grupos atribuídos e não representa alcance real nem pessoas únicas.'}
        </span>
      </div>

      <KpiGrid columns={6} ariaLabel="Indicadores da Central de Campanhas">
        <KpiCard
          label="Veículos prontos"
          value={eligibleSummary ? eligibleSummary.readyVehicles : '—'}
          sub={
            eligibleSummary
              ? `${eligibleSummary.activeVehicles} ativos · ${eligibleSummary.soldVehicles} vendidos`
              : 'carregando'
          }
          tone={(eligibleSummary?.readyVehicles || 0) > 0 ? 'info' : 'neutral'}
          icon={<Rocket size={15} />}
        />
        <KpiCard
          label="Perfis elegíveis"
          value={
            eligibleSummary
              ? `${eligibleSummary.eligibleProfiles}/${data?.profiles.length || 0}`
              : '—'
          }
          sub={eligibleSummary ? `${eligibleSummary.onlineProfiles} online agora` : ''}
          tone={(eligibleSummary?.onlineProfiles || 0) > 0 ? 'ok' : 'warning'}
          icon={<Users size={15} />}
        />
        <KpiCard
          label="Ativos / Pendentes"
          value={active ? `${active.counts.active} / ${active.counts.pending}` : '0 / 0'}
          sub={active ? `Rodada #${active.roundNumber}` : 'Nenhuma campanha'}
          tone={(active?.counts.active || 0) > 0 ? 'info' : 'neutral'}
          icon={<Activity size={15} />}
        />
        <KpiCard
          label="Concluídos"
          value={active ? active.counts.completed : 0}
          sub={
            active
              ? `${active.counts.failed + active.counts.review} falha/revisão · ${active.counts.skipped} bloq.`
              : 'Sem execuções'
          }
          tone={(active?.counts.completed || 0) > 0 ? 'ok' : 'neutral'}
          icon={<CheckCircle2 size={15} />}
        />
        <KpiCard
          label="Reservas ativas"
          value={eligibleSummary ? eligibleSummary.activeGroupLocks : 0}
          sub={active ? `${active.totalAssignedGroups} grupos na rodada` : 'Sem travas'}
          tone={(eligibleSummary?.activeGroupLocks || 0) > 0 ? 'info' : 'neutral'}
          icon={<Lock size={15} />}
        />
        <KpiCard
          label="Público potencial bruto"
          value={
            active
              ? `${active.hasApproximateMembers ? '~' : ''}${active.grossPotentialMembers.toLocaleString('pt-BR')}`
              : '—'
          }
          sub={
            active && active.unknownMemberGroupsCount > 0
              ? `${active.unknownMemberGroupsCount} grupo(s) c/ membros desconhecidos`
              : 'Soma bruta (não único)'
          }
          icon={<Layers size={15} />}
        />
      </KpiGrid>

      <div className="camp-config-grid">
        <SectionCard
          title="Perfis disponíveis para campanha"
          subtitle="Concorrência paralela entre perfis com execução sequencial (1 trabalho ativo por perfil)."
          actions={
            onNavigate ? (
              <button
                type="button"
                className="secondary"
                onClick={() => onNavigate('Saúde e autonomia')}
              >
                Política central
              </button>
            ) : undefined
          }
        >
          {!data?.profiles.length ? (
            <EmptyState
              title="Nenhum perfil cadastrado"
              description="Cadastre perfis do Brave em Equipe e contas para participar das campanhas."
            />
          ) : (
            <div className="camp-profiles-grid">
              {data.profiles.map((profile) => (
                <div
                  key={profile.id}
                  className={`camp-profile-chip ${!profile.eligibleForLaunch ? 'camp-profile-chip--blocked' : ''}`}
                >
                  <div className="camp-profile-chip__top">
                    <strong style={{ fontSize: 13 }}>{profile.label}</strong>
                    <StatusBadge tone={profile.online ? 'ok' : 'neutral'}>
                      {profile.online ? 'Online' : 'Offline'}
                    </StatusBadge>
                  </div>
                  <div className="camp-profile-chip__meta">
                    <span>Modo: {profile.autonomyMode}</span>
                    <span>
                      Cota: {profile.queuedToday}/{profile.dailyLimit}
                    </span>
                  </div>
                  <div className="camp-profile-chip__meta">
                    <span>{profile.eligibleGroupCount} grupos aptos</span>
                    <span>
                      Bruto: {profile.grossEligibleMembers.toLocaleString('pt-BR')}
                      {profile.unknownMemberGroupCount > 0
                        ? ` (+${profile.unknownMemberGroupCount} desc.)`
                        : ''}
                    </span>
                  </div>
                  {!profile.eligibleForLaunch && (
                    <span className="camp-profile-chip__warn">{profile.blockMessage}</span>
                  )}
                </div>
              ))}
            </div>
          )}
        </SectionCard>

        <SectionCard
          title="Ranking configurável e estratégia"
          subtitle="Pesos padrão: 60% membros, 20% relevância automotiva/regional, 10% histórico, 10% atualidade."
          actions={<Sliders size={15} style={{ color: 'var(--af-muted)' }} aria-hidden="true" />}
        >
          <div className="camp-controls-row">
            <div className="camp-field">
              <label htmlFor="camp-strategy-select">Estratégia padrão</label>
              <select
                id="camp-strategy-select"
                value={strategy}
                onChange={(e) => setStrategy(e.target.value as CampaignStrategy)}
                disabled={!canManage}
              >
                <option value="balanced_rotation">Rotação equilibrada</option>
                <option value="top_ranked">Maior pontuação</option>
                <option value="round_robin">Rodízio sequencial</option>
              </select>
            </div>
            <div className="camp-field">
              <label htmlFor="camp-max-groups">Máx. grupos</label>
              <input
                id="camp-max-groups"
                type="number"
                min={1}
                max={20}
                value={maxGroups}
                onChange={(e) =>
                  setMaxGroups(Math.max(1, Math.min(20, Number(e.target.value) || 1)))
                }
                disabled={!canManage}
              />
            </div>
          </div>

          <div className="camp-weights-grid">
            <div className="camp-field">
              <label htmlFor="w-members">Membros (%)</label>
              <input
                id="w-members"
                type="number"
                min={0}
                max={100}
                value={weights.members}
                onChange={(e) =>
                  setWeights((w) => ({
                    ...w,
                    members: Math.max(0, Math.min(100, Number(e.target.value) || 0)),
                  }))
                }
                disabled={!canManage}
              />
            </div>
            <div className="camp-field">
              <label htmlFor="w-relevance">Relevância (%)</label>
              <input
                id="w-relevance"
                type="number"
                min={0}
                max={100}
                value={weights.relevance}
                onChange={(e) =>
                  setWeights((w) => ({
                    ...w,
                    relevance: Math.max(0, Math.min(100, Number(e.target.value) || 0)),
                  }))
                }
                disabled={!canManage}
              />
            </div>
            <div className="camp-field">
              <label htmlFor="w-history">Histórico (%)</label>
              <input
                id="w-history"
                type="number"
                min={0}
                max={100}
                value={weights.history}
                onChange={(e) =>
                  setWeights((w) => ({
                    ...w,
                    history: Math.max(0, Math.min(100, Number(e.target.value) || 0)),
                  }))
                }
                disabled={!canManage}
              />
            </div>
            <div className="camp-field">
              <label htmlFor="w-freshness">Atualidade (%)</label>
              <input
                id="w-freshness"
                type="number"
                min={0}
                max={100}
                value={weights.freshness}
                onChange={(e) =>
                  setWeights((w) => ({
                    ...w,
                    freshness: Math.max(0, Math.min(100, Number(e.target.value) || 0)),
                  }))
                }
                disabled={!canManage}
              />
            </div>
          </div>

          <div className="camp-weights-foot">
            <span
              className={`camp-weights-sum ${weightsSum === 100 ? 'camp-weights-sum--ok' : 'camp-weights-sum--bad'}`}
            >
              Soma dos pesos: {weightsSum}% {weightsSum !== 100 ? '(deve ser 100%)' : '✓'}
            </span>
            {canManage && (
              <button
                type="button"
                className="secondary"
                onClick={() => void handleSaveSettings()}
                disabled={savingSettings || weightsSum !== 100}
              >
                <Save size={14} />
                {savingSettings ? 'Salvando...' : 'Salvar pesos'}
              </button>
            )}
          </div>
        </SectionCard>
      </div>

      {active ? (
        <SectionCard
          title={`${active.name} · Rodada #${active.roundNumber}`}
          subtitle={`${STRATEGY_LABELS[active.strategy]} · máx. ${active.maxGroupsPerJob} grupos/trabalho · ${active.jobsCreated} criados, ${active.jobsExpedited} antecipados, ${active.jobsSkipped} bloqueados`}
          actions={
            <div className="camp-header-actions">
              {statusBadgeForCampaign(active.status)}
              {canManage && active.status === 'active' && (
                <button
                  type="button"
                  className="secondary"
                  onClick={() => void handleCancelCampaign()}
                  disabled={canceling}
                >
                  <Ban size={14} />
                  Cancelar pendentes
                </button>
              )}
            </div>
          }
        >
          {active.profileProgress.length > 0 && (
            <div className="camp-progress-grid" aria-label="Progresso por perfil">
              {active.profileProgress.map((pp) => {
                const pct = pp.total > 0 ? Math.round((pp.completed / pp.total) * 100) : 0
                return (
                  <div key={pp.accountId} className="camp-progress-card">
                    <div className="camp-progress-card__head">
                      <strong>{pp.accountLabel}</strong>
                      <StatusBadge tone={pp.active > 0 ? 'info' : pct === 100 ? 'ok' : 'neutral'}>
                        {pp.completed}/{pp.total} ({pct}%)
                      </StatusBadge>
                    </div>
                    <ProgressBar
                      value={pct}
                      max={100}
                      tone={pp.failed > 0 ? 'warning' : pct === 100 ? 'ok' : 'info'}
                      label={`Progresso de ${pp.accountLabel}`}
                    />
                    <div className="camp-progress-card__counts">
                      <span>Pend: {pp.pending}</span>
                      <span>Ativos: {pp.active}</span>
                      <span>Falhas: {pp.failed}</span>
                      <span>Rev: {pp.review}</span>
                      <span>Bloq: {pp.skipped}</span>
                      <span>Travas: {pp.activeGroupLocks}</span>
                    </div>
                  </div>
                )
              })}
            </div>
          )}

          <div className="camp-tabs" role="tablist" aria-label="Filtrar trabalhos da campanha">
            {(
              [
                ['all', `Todos (${active.jobs.length})`],
                ['pending', `Pendentes (${active.counts.pending})`],
                ['active', `Ativos (${active.counts.active})`],
                ['completed', `Concluídos (${active.counts.completed})`],
                ['failed', `Falhas/Revisão (${active.counts.failed + active.counts.review})`],
                ['skipped', `Bloqueados (${active.counts.skipped})`],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={jobTab === key}
                className={`camp-tab ${jobTab === key ? 'camp-tab--active' : ''}`}
                onClick={() => setJobTab(key)}
              >
                {label}
              </button>
            ))}
          </div>

          <DataTableWrap ariaLabel="Trabalhos da campanha">
            <table>
              <thead>
                <tr>
                  <th>Veículo</th>
                  <th>Perfil</th>
                  <th>Situação</th>
                  <th>Grupos atribuídos</th>
                  <th>Público bruto</th>
                  <th>Observação / Bloqueio</th>
                </tr>
              </thead>
              <tbody>
                {filteredJobs.length === 0 ? (
                  <tr>
                    <td colSpan={6} style={{ textAlign: 'center', color: 'var(--af-muted)' }}>
                      Nenhum trabalho neste filtro.
                    </td>
                  </tr>
                ) : (
                  filteredJobs.map((job) => (
                    <tr key={job.id}>
                      <td>
                        <strong>{job.vehicleLabel}</strong>
                        <div className="camp-score-breakdown">
                          {job.publicationJobId
                            ? `Trabalho #${job.publicationJobId}`
                            : 'Sem trabalho'}
                        </div>
                      </td>
                      <td>{job.accountLabel}</td>
                      <td>{statusBadgeForJob(job)}</td>
                      <td>
                        {job.groups.length === 0 ? (
                          <span style={{ color: 'var(--af-muted)', fontSize: 12 }}>—</span>
                        ) : (
                          <div className="camp-group-pills">
                            {job.groups.slice(0, 6).map((g) => (
                              <span
                                key={g.groupId}
                                className={`camp-group-pill ${g.status === 'published' ? 'camp-group-pill--published' : g.status === 'reserved' ? 'camp-group-pill--reserved' : ''}`}
                                title={`${g.groupName} (${g.groupKey || `#${g.groupId}`}) · Nota ${g.score} · Membros: ${formatMemberDisplay(g.memberCount, g.memberCountApproximate)}`}
                              >
                                {g.groupName} (
                                {formatMemberDisplay(g.memberCount, g.memberCountApproximate)})
                              </span>
                            ))}
                            {job.groups.length > 6 && (
                              <span className="camp-group-pill">+{job.groups.length - 6}</span>
                            )}
                          </div>
                        )}
                      </td>
                      <td>
                        <strong>
                          {job.hasApproximateMembers ? '~' : ''}
                          {job.grossPotentialMembers.toLocaleString('pt-BR')}
                        </strong>
                        {job.unknownMemberGroupsCount > 0 && (
                          <div className="camp-score-breakdown">
                            +{job.unknownMemberGroupsCount} desc.
                          </div>
                        )}
                      </td>
                      <td>
                        {job.blockReason ? (
                          <div>
                            <StatusBadge tone="warning">
                              {formatBlockReason(job.blockReason)}
                            </StatusBadge>
                            {job.blockMessage && (
                              <div
                                className="camp-score-breakdown"
                                style={{ whiteSpace: 'normal', marginTop: 3 }}
                              >
                                {job.blockMessage}
                              </div>
                            )}
                          </div>
                        ) : job.errorCode ? (
                          <span style={{ color: 'var(--af-danger-fg, #b91c1c)', fontSize: 12 }}>
                            <AlertTriangle size={12} /> {job.errorCode}
                          </span>
                        ) : (
                          <span style={{ color: 'var(--af-muted)', fontSize: 12 }}>
                            {job.disposition === 'expedited' ? 'Antecipado' : 'Elegível'}
                          </span>
                        )}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </DataTableWrap>
        </SectionCard>
      ) : (
        <SectionCard title="Campanha em andamento">
          <EmptyState
            title="Nenhuma campanha disparada ainda"
            description="Clique em “Publicar veículos disponíveis agora” para avaliar o estoque, distribuir grupos sem colisão e iniciar a operação autônoma."
          />
        </SectionCard>
      )}

      <SectionCard
        title={`Ranking inteligente de grupos (${data?.rankedGroups.length || 0})`}
        subtitle="Pontuação calculada com os pesos ativos; membros desconhecidos nunca são tratados como zero."
        actions={
          onNavigate ? (
            <button
              type="button"
              className="secondary"
              onClick={() => onNavigate('Central de Grupos')}
            >
              Abrir Central de Grupos
            </button>
          ) : undefined
        }
      >
        {!data?.rankedGroups.length ? (
          <EmptyState
            title="Nenhum grupo cadastrado"
            description="Configure grupos do Marketplace em Configurações ou colete automaticamente na Etapa 2."
          />
        ) : (
          <DataTableWrap ariaLabel="Ranking inteligente de grupos">
            <table>
              <thead>
                <tr>
                  <th>#</th>
                  <th>Grupo</th>
                  <th>Membros</th>
                  <th>Nota</th>
                  <th>Composição (M / R / H / A)</th>
                  <th>Elegibilidade / Reserva</th>
                </tr>
              </thead>
              <tbody>
                {data.rankedGroups.slice(0, 30).map((g, idx) => (
                  <tr key={g.id}>
                    <td>{idx + 1}</td>
                    <td>
                      <strong>{g.name}</strong>
                      <div className="camp-score-breakdown">
                        {g.category}
                        {g.regionLabel ? ` · ${g.regionLabel}` : ''}
                        {g.groupKey ? ` · ${g.groupKey}` : ''}
                      </div>
                    </td>
                    <td>
                      {g.memberCountKnown ? (
                        <strong>
                          {formatMemberDisplay(g.memberCount, g.memberCountApproximate)}
                        </strong>
                      ) : (
                        <StatusBadge tone="neutral">Desconhecido</StatusBadge>
                      )}
                    </td>
                    <td>
                      <strong>{g.score.toFixed(1)}</strong>
                    </td>
                    <td className="camp-score-breakdown">
                      {g.scoreMembers.toFixed(0)} / {g.scoreRelevance.toFixed(0)} /{' '}
                      {g.scoreHistory.toFixed(0)} / {g.scoreFreshness.toFixed(0)}
                    </td>
                    <td>
                      {g.activeReservation ? (
                        <StatusBadge tone="info">
                          Reservado (Job #{g.activeReservation.publicationJobId})
                        </StatusBadge>
                      ) : !g.active ||
                        g.availabilityStatus === 'unavailable' ||
                        g.availabilityStatus === 'restricted' ? (
                        <StatusBadge tone="danger">Indisponível</StatusBadge>
                      ) : (
                        <StatusBadge tone="ok">
                          {g.eligibleAccountIds.length} perfil(is)
                        </StatusBadge>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </DataTableWrap>
        )}
      </SectionCard>

      <SectionCard
        title="Histórico de campanhas e rodadas"
        subtitle="Clique em qualquer campanha para inspecionar atribuições, progresso por perfil e bloqueios."
        actions={<History size={15} style={{ color: 'var(--af-muted)' }} aria-hidden="true" />}
      >
        {!data?.campaigns.length ? (
          <EmptyState
            title="Sem histórico registrado"
            description="As campanhas e rodadas executadas aparecerão aqui automaticamente."
          />
        ) : (
          <DataTableWrap ariaLabel="Histórico de campanhas e rodadas">
            <table>
              <thead>
                <tr>
                  <th>Campanha / Rodada</th>
                  <th>Estratégia</th>
                  <th>Status</th>
                  <th>Trabalhos</th>
                  <th>Grupos</th>
                  <th>Público bruto</th>
                </tr>
              </thead>
              <tbody>
                {data.campaigns.map((camp) => (
                  <tr
                    key={camp.id}
                    className={`camp-row-clickable ${selectedCampaign?.id === camp.id ? 'camp-row-clickable--selected' : ''}`}
                    onClick={() => void loadCampaignById(camp.id)}
                  >
                    <td>
                      <strong>{camp.name}</strong>
                      <div className="camp-score-breakdown">
                        Rodada #{camp.roundNumber} ·{' '}
                        {new Date(camp.startedAt).toLocaleString('pt-BR')}
                      </div>
                    </td>
                    <td>{STRATEGY_LABELS[camp.strategy]}</td>
                    <td>{statusBadgeForCampaign(camp.status)}</td>
                    <td className="camp-score-breakdown">
                      {camp.counts.completed} concl. · {camp.counts.active} ativos ·{' '}
                      {camp.counts.pending} pend. · {camp.counts.failed + camp.counts.review}{' '}
                      falha/rev.
                    </td>
                    <td>{camp.totalAssignedGroups}</td>
                    <td>
                      {camp.hasApproximateMembers ? '~' : ''}
                      {camp.grossPotentialMembers.toLocaleString('pt-BR')}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </DataTableWrap>
        )}
      </SectionCard>

      <ImmediateCampaignModal
        open={launchOpen}
        onClose={() => setLaunchOpen(false)}
        api={api}
        notify={notify}
        triggerSource="campaign_center"
        onLaunched={(campaignId) => {
          void loadOverview(undefined, campaignId)
        }}
      />
    </section>
  )
}
