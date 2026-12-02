import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  ArrowDownUp,
  Clock,
  Download,
  ExternalLink,
  Layers,
  LineChart,
  RefreshCw,
  Search,
  Settings,
  TrendingDown,
  TrendingUp,
  Users,
  X,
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

type ApiFn = <T>(
  path: string,
  options?: RequestInit & { silent?: boolean; retry?: boolean },
) => Promise<T>

type AvailabilityStatus = 'available' | 'unavailable' | 'restricted' | 'unknown'

type GrowthMetric = {
  delta: number | null
  percent: number | null
  baselineCount: number | null
  baselineAt: string | null
}

type GroupProfileAssociation = {
  accountId: number
  label: string
  browserProfile: string
  availabilityStatus: AvailabilityStatus
  lastSeenAt: string
  lastCollectedAt: string | null
  lastMemberCount: number | null
}

type GroupIntelligenceItem = {
  id: number
  name: string
  url: string
  groupKey: string
  active: boolean
  priority: number
  category: string
  city: string
  state: string
  regionLabel: string
  privacy: string
  memberCount: number
  memberCountRaw: string
  memberCountApproximate: boolean
  memberUpdatedAt: string | null
  lastCollectedAt: string | null
  lastFoundAt: string | null
  availabilityStatus: AvailabilityStatus
  stale: boolean
  staleDays: number | null
  successCount: number
  failureCount: number
  confirmedPublications: number
  growth7d: GrowthMetric
  growth30d: GrowthMetric
  growth90d: GrowthMetric
  participatingProfiles: GroupProfileAssociation[]
}

type ProfileCoverageSummary = {
  accountId: number
  label: string
  browserProfile: string
  totalGroups: number
  availableGroups: number
  restrictedGroups: number
  unavailableGroups: number
  groupsWithData: number
  grossMembersSum: number
  confirmedPublications: number
}

type GroupsIntelligencePayload = {
  summary: {
    totalRegistered: number
    totalActive: number
    totalWithData: number
    totalStale: number
    staleThresholdDays: number
    grossMembersSum: number
    grossMembersDisclaimer: string
    hasApproximateValues: boolean
    averageMembersPerGroup: number
    confirmedPublicationsTotal: number
    topGrowingGroups: Array<{
      id: number
      name: string
      groupKey: string
      memberCount: number
      memberCountApproximate: boolean
      windowDays: 7 | 30 | 90
      delta: number
      percent: number | null
    }>
    profileCoverage: ProfileCoverageSummary[]
    availableCategories: string[]
    availableRegions: string[]
  }
  groups: GroupIntelligenceItem[]
}

type GroupHistoryPayload = {
  group: {
    id: number
    name: string
    url: string
    groupKey: string
    active: boolean
    category: string
    city: string
    state: string
    privacy: string
    memberCount: number
    memberCountRaw: string
    memberCountApproximate: boolean
    availabilityStatus: AvailabilityStatus
    lastCollectedAt: string | null
    confirmedPublicationsCount: number
  }
  growth: {
    d7: GrowthMetric
    d30: GrowthMetric
    d90: GrowthMetric
  }
  points: Array<{
    id: number
    memberCount: number
    memberCountRaw: string
    isApproximate: boolean
    privacy: string
    availabilityStatus: string
    collectedAt: string
    accountLabel: string
  }>
  publications: Array<{
    id: number
    jobId: number
    vehicleId: number
    confirmedAt: string
    accountLabel: string
    vehicleTitle: string
  }>
}

type SortOption =
  | 'members_desc'
  | 'members_asc'
  | 'growth_30d_desc'
  | 'publications_desc'
  | 'updated_desc'
  | 'priority_asc'
  | 'name_asc'

const API_BASE = import.meta.env.VITE_API_URL || '/api'
const PRESET_CATEGORIES = ['Veículos', 'Motos', 'Classificados', 'Regional', 'Geral']

const formatInt = (value: number) => new Intl.NumberFormat('pt-BR').format(Math.round(value))

function formatCompactCount(value: number) {
  if (value >= 1_000_000) {
    return (value / 1_000_000).toLocaleString('pt-BR', { maximumFractionDigits: 1 }) + ' mi'
  }
  if (value >= 10_000) {
    return (value / 1_000).toLocaleString('pt-BR', { maximumFractionDigits: 1 }) + ' mil'
  }
  return formatInt(value)
}

function formatDateTime(value: string | null | undefined) {
  if (!value) return 'Nunca coletado'
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(value)
    ? value.replace(' ', 'T') + 'Z'
    : value
  const d = new Date(normalized)
  if (!Number.isFinite(d.getTime())) return '—'
  return d.toLocaleString('pt-BR', {
    day: '2-digit',
    month: '2-digit',
    year: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  })
}

function formatShortDate(value: string) {
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(value)
    ? value.replace(' ', 'T') + 'Z'
    : value
  const d = new Date(normalized)
  if (!Number.isFinite(d.getTime())) return ''
  return d.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' })
}

function availabilityLabel(status: AvailabilityStatus) {
  if (status === 'available') return { text: 'Disponível', tone: 'ok' as const }
  if (status === 'restricted') return { text: 'Restrito', tone: 'warning' as const }
  if (status === 'unavailable') return { text: 'Indisponível', tone: 'danger' as const }
  return { text: 'Não verificado', tone: 'neutral' as const }
}

function GrowthPill({ label, metric }: { label: string; metric: GrowthMetric }) {
  if (metric.delta === null) {
    return (
      <span className="gi-growth gi-growth--empty" title={`Sem histórico suficiente para ${label}`}>
        <small>{label}</small>
        <strong>—</strong>
      </span>
    )
  }
  const positive = metric.delta > 0
  const negative = metric.delta < 0
  const cls = positive
    ? 'gi-growth gi-growth--up'
    : negative
      ? 'gi-growth gi-growth--down'
      : 'gi-growth gi-growth--flat'
  const pct =
    metric.percent !== null
      ? ` (${metric.percent >= 0 ? '+' : ''}${metric.percent.toLocaleString('pt-BR')}%)`
      : ''
  const title = `${label}: ${metric.delta >= 0 ? '+' : ''}${formatInt(metric.delta)}${pct} · Base: ${metric.baselineCount !== null ? formatInt(metric.baselineCount) : '—'} em ${formatDateTime(metric.baselineAt)}`
  return (
    <span className={cls} title={title}>
      <small>{label}</small>
      <strong>
        {metric.delta > 0 ? '+' : ''}
        {formatCompactCount(metric.delta)}
      </strong>
    </span>
  )
}

function MemberGrowthChart({ points }: { points: GroupHistoryPayload['points'] }) {
  if (points.length === 0) {
    return (
      <EmptyState
        compact
        title="Sem histórico de coletas"
        description="Os pontos aparecerão automaticamente quando a extensão visitar a etapa Anunciar em mais locais."
      />
    )
  }

  const width = 620
  const height = 210
  const padL = 56
  const padR = 18
  const padT = 18
  const padB = 34
  const plotW = width - padL - padR
  const plotH = height - padT - padB

  const values = points.map((p) => p.memberCount)
  const rawMin = Math.min(...values)
  const rawMax = Math.max(...values)
  const spread = Math.max(10, rawMax - rawMin)
  const yMin = Math.max(0, Math.floor(rawMin - spread * 0.12))
  const yMax = Math.ceil(rawMax + spread * 0.12)
  const yRange = Math.max(1, yMax - yMin)

  const coords = points.map((p, idx) => {
    const x = points.length === 1 ? padL + plotW / 2 : padL + (idx / (points.length - 1)) * plotW
    const y = padT + plotH - ((p.memberCount - yMin) / yRange) * plotH
    return { x, y, point: p }
  })

  const linePath = coords
    .map((c, idx) => `${idx === 0 ? 'M' : 'L'} ${c.x.toFixed(1)} ${c.y.toFixed(1)}`)
    .join(' ')
  const areaPath =
    coords.length > 1
      ? `${linePath} L ${coords[coords.length - 1]!.x.toFixed(1)} ${(padT + plotH).toFixed(1)} L ${coords[0]!.x.toFixed(1)} ${(padT + plotH).toFixed(1)} Z`
      : ''

  const yTicks = [yMax, Math.round(yMin + yRange / 2), yMin]
  const labelIndexes =
    coords.length <= 4
      ? coords.map((_, i) => i)
      : [0, Math.floor(coords.length / 3), Math.floor((coords.length * 2) / 3), coords.length - 1]

  return (
    <div
      className="gi-chart-box"
      role="img"
      aria-label="Gráfico de evolução da quantidade de membros"
    >
      <svg viewBox={`0 0 ${width} ${height}`} className="gi-chart-svg">
        {yTicks.map((tick, idx) => {
          const y = padT + plotH - ((tick - yMin) / yRange) * plotH
          return (
            <g key={idx}>
              <line x1={padL} x2={width - padR} y1={y} y2={y} className="gi-chart-grid" />
              <text x={padL - 8} y={y + 4} textAnchor="end" className="gi-chart-axis">
                {formatCompactCount(tick)}
              </text>
            </g>
          )
        })}
        {areaPath && <path d={areaPath} className="gi-chart-area" />}
        {coords.length > 1 && <path d={linePath} className="gi-chart-line" />}
        {coords.map((c, idx) => (
          <g key={c.point.id || idx}>
            <circle
              cx={c.x}
              cy={c.y}
              r={c.point.isApproximate ? 4 : 4.5}
              className={
                c.point.isApproximate ? 'gi-chart-dot gi-chart-dot--approx' : 'gi-chart-dot'
              }
            >
              <title>
                {`${formatDateTime(c.point.collectedAt)} · ${c.point.isApproximate ? '≈ ' : ''}${formatInt(c.point.memberCount)} membros${c.point.memberCountRaw ? ` (${c.point.memberCountRaw})` : ''}${c.point.accountLabel ? ` · Perfil: ${c.point.accountLabel}` : ''}`}
              </title>
            </circle>
          </g>
        ))}
        {labelIndexes.map((idx) => {
          const c = coords[idx]
          if (!c) return null
          return (
            <text
              key={`x-${idx}`}
              x={c.x}
              y={height - 10}
              textAnchor="middle"
              className="gi-chart-axis"
            >
              {formatShortDate(c.point.collectedAt)}
            </text>
          )
        })}
      </svg>
      <div className="gi-chart-legend">
        <span>
          <i className="gi-legend-dot" /> Contagem exata
        </span>
        <span>
          <i className="gi-legend-dot gi-legend-dot--approx" /> Contagem abreviada (aproximada)
        </span>
      </div>
    </div>
  )
}

export function GroupsIntelligenceView({
  api,
  token,
  canManage,
  notify,
  onOpenSettings,
}: {
  api: ApiFn
  token: string
  canManage: boolean
  notify: (message: string, tone?: ToastTone) => void
  onOpenSettings: () => void
}) {
  const [data, setData] = useState<GroupsIntelligencePayload | null>(null)
  const [loadedKey, setLoadedKey] = useState('')
  const [error, setError] = useState('')
  const [search, setSearch] = useState('')
  const deferredSearch = useDeferredValue(search)
  const [category, setCategory] = useState('all')
  const [region, setRegion] = useState('all')
  const [profileId, setProfileId] = useState('all')
  const [staleOnly, setStaleOnly] = useState(false)
  const [sortBy, setSortBy] = useState<SortOption>('members_desc')
  const [refreshTick, setRefreshTick] = useState(0)
  const [exporting, setExporting] = useState(false)

  const [selectedGroupId, setSelectedGroupId] = useState<number | null>(null)
  const [historyData, setHistoryData] = useState<GroupHistoryPayload | null>(null)
  const [loadedHistoryKey, setLoadedHistoryKey] = useState('')
  const [historyDays, setHistoryDays] = useState<30 | 90 | 180>(90)
  const [editCategory, setEditCategory] = useState('')
  const [editCity, setEditCity] = useState('')
  const [editState, setEditState] = useState('')
  const [editActive, setEditActive] = useState(true)
  const [savingMeta, setSavingMeta] = useState(false)

  const notifyRef = useRef(notify)
  useEffect(() => {
    notifyRef.current = notify
  }, [notify])

  const queryString = useMemo(() => {
    const params = new URLSearchParams()
    if (deferredSearch.trim()) params.set('search', deferredSearch.trim())
    if (category !== 'all') params.set('category', category)
    if (region !== 'all') params.set('region', region)
    if (profileId !== 'all') params.set('profileId', profileId)
    if (staleOnly) params.set('staleOnly', '1')
    params.set('sortBy', sortBy)
    return params.toString()
  }, [deferredSearch, category, region, profileId, staleOnly, sortBy])

  const requestKey = `${queryString}|${refreshTick}`
  const loading = loadedKey !== requestKey
  const historyKey = selectedGroupId ? `${selectedGroupId}|${historyDays}` : ''
  const historyLoading = Boolean(selectedGroupId) && loadedHistoryKey !== historyKey

  useEffect(() => {
    let active = true
    const controller = new AbortController()
    api<GroupsIntelligencePayload>(`/groups/intelligence?${queryString}`, {
      signal: controller.signal,
    })
      .then((result) => {
        if (!active) return
        setData(result)
        setError('')
      })
      .catch((cause) => {
        if (!active || isAbortError(cause)) return
        setError(
          cause instanceof Error
            ? cause.message
            : 'Não foi possível carregar os dados da Central de Grupos.',
        )
      })
      .finally(() => {
        if (active) setLoadedKey(requestKey)
      })
    return () => {
      active = false
      controller.abort()
    }
  }, [api, queryString, requestKey])

  useEffect(() => {
    if (!selectedGroupId) return
    let active = true
    const controller = new AbortController()
    api<GroupHistoryPayload>(`/groups/${selectedGroupId}/history?days=${historyDays}`, {
      signal: controller.signal,
    })
      .then((result) => {
        if (!active) return
        setHistoryData(result)
        setEditCategory(result.group.category || '')
        setEditCity(result.group.city || '')
        setEditState(result.group.state || '')
        setEditActive(Boolean(result.group.active))
      })
      .catch((cause) => {
        if (!active || isAbortError(cause)) return
        notifyRef.current(
          cause instanceof Error ? cause.message : 'Erro ao carregar histórico do grupo.',
          'error',
        )
      })
      .finally(() => {
        if (active) setLoadedHistoryKey(historyKey)
      })
    return () => {
      active = false
      controller.abort()
    }
  }, [api, selectedGroupId, historyDays, historyKey])

  const handleExportCsv = useCallback(async () => {
    setExporting(true)
    try {
      const response = await fetch(`${API_BASE}/groups/export.csv?${queryString}`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      })
      if (!response.ok) throw new Error('Não foi possível exportar o CSV de grupos.')
      const blob = await response.blob()
      const objectUrl = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = objectUrl
      link.download = `autoflow-grupos-${new Date().toISOString().slice(0, 10)}.csv`
      document.body.appendChild(link)
      link.click()
      link.remove()
      URL.revokeObjectURL(objectUrl)
      notifyRef.current('CSV da Central de Grupos exportado.', 'success')
    } catch (cause) {
      notifyRef.current(cause instanceof Error ? cause.message : 'Falha ao exportar CSV.', 'error')
    } finally {
      setExporting(false)
    }
  }, [queryString, token])

  const handleSaveMetadata = useCallback(async () => {
    if (!selectedGroupId) return
    setSavingMeta(true)
    try {
      await api(`/groups/${selectedGroupId}/metadata`, {
        method: 'PATCH',
        body: JSON.stringify({
          category: editCategory,
          city: editCity,
          state: editState,
          active: editActive,
        }),
      })
      notifyRef.current('Metadados do grupo atualizados.', 'success')
      setRefreshTick((n) => n + 1)
    } catch (cause) {
      notifyRef.current(
        cause instanceof Error ? cause.message : 'Não foi possível salvar metadados.',
        'error',
      )
    } finally {
      setSavingMeta(false)
    }
  }, [api, selectedGroupId, editCategory, editCity, editState, editActive])

  const summary = data?.summary
  const groups = data?.groups || []

  const toggleMemberSort = () => {
    setSortBy((current) => (current === 'members_desc' ? 'members_asc' : 'members_desc'))
  }

  return (
    <section className="content groups-intelligence-page">
      <PageHeader
        kicker="MARKETPLACE · MONITORAMENTO"
        title="Central de Grupos"
        subtitle="Coleta automática de membros, histórico de crescimento, cobertura por perfil e publicações confirmadas."
        actions={
          <div className="gi-header-actions">
            <button
              type="button"
              className="gi-btn gi-btn--secondary"
              onClick={() => setRefreshTick((n) => n + 1)}
              disabled={loading}
            >
              <RefreshCw size={15} className={loading ? 'af-spin' : ''} />
              Atualizar
            </button>
            <button
              type="button"
              className="gi-btn gi-btn--secondary"
              onClick={() => void handleExportCsv()}
              disabled={exporting || !summary?.totalRegistered}
            >
              <Download size={15} />
              {exporting ? 'Exportando...' : 'Exportar CSV'}
            </button>
            <button type="button" className="gi-btn gi-btn--primary" onClick={onOpenSettings}>
              <Settings size={15} />
              Gerenciar cadastro
            </button>
          </div>
        }
      />

      {error && (
        <EmptyState
          kind="error"
          title="Falha ao carregar Central de Grupos"
          description={error}
          action={
            <button
              type="button"
              className="gi-btn gi-btn--secondary"
              onClick={() => setRefreshTick((n) => n + 1)}
            >
              Tentar novamente
            </button>
          }
        />
      )}

      {summary && (
        <>
          <KpiGrid columns={4} ariaLabel="Indicadores consolidados de grupos">
            <KpiCard
              label="Grupos cadastrados"
              value={formatInt(summary.totalRegistered)}
              sub={`${formatInt(summary.totalActive)} ativos para publicação`}
              icon={<Layers size={17} />}
              tone="info"
            />
            <KpiCard
              label="Com dados coletados"
              value={formatInt(summary.totalWithData)}
              sub={
                summary.totalStale > 0
                  ? `${formatInt(summary.totalStale)} desatualizados (> ${summary.staleThresholdDays}d)`
                  : 'Todos atualizados recentemente'
              }
              icon={<Clock size={17} />}
              tone={summary.totalStale > 0 ? 'warning' : 'ok'}
              onClick={() => setStaleOnly((v) => !v)}
              title="Clique para filtrar grupos com dados desatualizados"
            />
            <KpiCard
              label="Soma bruta de membros"
              value={`${summary.hasApproximateValues ? '≈ ' : ''}${formatCompactCount(summary.grossMembersSum)}`}
              sub="Soma bruta · não representa alcance real ou pessoas únicas"
              icon={<Users size={17} />}
              tone="neutral"
              title={summary.grossMembersDisclaimer}
            />
            <KpiCard
              label="Média por grupo"
              value={
                summary.averageMembersPerGroup > 0
                  ? `${summary.hasApproximateValues ? '≈ ' : ''}${formatInt(summary.averageMembersPerGroup)}`
                  : '—'
              }
              sub={`${formatInt(summary.confirmedPublicationsTotal)} publicações confirmadas`}
              icon={<TrendingUp size={17} />}
              tone="ok"
            />
          </KpiGrid>

          <div className="gi-disclaimer-banner" role="note">
            <AlertTriangle size={15} aria-hidden="true" />
            <span>{summary.grossMembersDisclaimer}</span>
          </div>

          <div className="gi-highlights-grid">
            <SectionCard
              title="Maior crescimento"
              subtitle="Evolução observada nas coletas recentes"
              icon={<TrendingUp size={17} />}
              badge={<StatusBadge tone="ok">{summary.topGrowingGroups.length}</StatusBadge>}
            >
              {summary.topGrowingGroups.length ? (
                <ul className="gi-top-list">
                  {summary.topGrowingGroups.map((item) => (
                    <li key={item.id}>
                      <button
                        type="button"
                        className="gi-top-item"
                        onClick={() => setSelectedGroupId(item.id)}
                      >
                        <div className="gi-top-item__name">
                          <strong>{item.name}</strong>
                          <small>
                            {item.memberCountApproximate ? '≈ ' : ''}
                            {formatInt(item.memberCount)} membros · janela {item.windowDays}d
                          </small>
                        </div>
                        <span className="gi-top-item__delta">
                          +{formatInt(item.delta)}
                          {item.percent !== null && (
                            <small>+{item.percent.toLocaleString('pt-BR')}%</small>
                          )}
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              ) : (
                <EmptyState
                  compact
                  title="Sem crescimento comparativo ainda"
                  description="O ranking aparece automaticamente após duas ou mais coletas em datas distintas."
                />
              )}
            </SectionCard>

            <SectionCard
              title="Cobertura por perfil"
              subtitle="Grupos legitimamente disponíveis por perfil do Brave"
              icon={<Users size={17} />}
              badge={<StatusBadge tone="info">{summary.profileCoverage.length} perfis</StatusBadge>}
            >
              {summary.profileCoverage.length ? (
                <div className="gi-profile-list">
                  {summary.profileCoverage.map((profile) => (
                    <div key={profile.accountId} className="gi-profile-row">
                      <div className="gi-profile-row__head">
                        <div>
                          <strong>{profile.label}</strong>
                          {profile.browserProfile && (
                            <span className="gi-profile-sub"> · {profile.browserProfile}</span>
                          )}
                        </div>
                        <div className="gi-profile-row__stats">
                          <span>{profile.totalGroups} grupos</span>
                          <span>·</span>
                          <span>{profile.availableGroups} disponíveis</span>
                          <span>·</span>
                          <span>{profile.confirmedPublications} pub.</span>
                        </div>
                      </div>
                      <ProgressBar
                        value={profile.totalGroups}
                        max={Math.max(1, summary.totalRegistered)}
                        tone={profile.totalGroups > 0 ? 'ok' : 'neutral'}
                        label={`Cobertura de ${profile.label}`}
                        showText
                      />
                    </div>
                  ))}
                </div>
              ) : (
                <EmptyState
                  compact
                  title="Nenhum perfil conectado"
                  description="A cobertura aparece conforme os perfis navegam na etapa Anunciar em mais locais."
                />
              )}
            </SectionCard>
          </div>
        </>
      )}

      <SectionCard
        title="Monitoramento de grupos"
        subtitle="Ordenação por membros, crescimento 7/30/90 dias, perfis participantes e histórico individual."
        icon={<LineChart size={17} />}
        badge={<StatusBadge tone="neutral">{groups.length} exibidos</StatusBadge>}
      >
        <div className="gi-filter-bar" role="search" aria-label="Filtros da Central de Grupos">
          <label className="gi-search-input">
            <Search size={15} aria-hidden="true" />
            <input
              type="search"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="Buscar por nome, ID ou cidade..."
              aria-label="Buscar grupos"
            />
          </label>

          <select
            value={category}
            onChange={(event) => setCategory(event.target.value)}
            aria-label="Filtrar por categoria"
          >
            <option value="all">Categoria: Todas</option>
            {(summary?.availableCategories || PRESET_CATEGORIES).map((cat) => (
              <option key={cat} value={cat}>
                {cat}
              </option>
            ))}
          </select>

          <select
            value={region}
            onChange={(event) => setRegion(event.target.value)}
            aria-label="Filtrar por região"
          >
            <option value="all">Região: Todas</option>
            {(summary?.availableRegions || []).map((reg) => (
              <option key={reg} value={reg}>
                {reg}
              </option>
            ))}
          </select>

          <select
            value={profileId}
            onChange={(event) => setProfileId(event.target.value)}
            aria-label="Filtrar por perfil participante"
          >
            <option value="all">Perfil: Todos</option>
            {(summary?.profileCoverage || []).map((profile) => (
              <option key={profile.accountId} value={String(profile.accountId)}>
                {profile.label}
              </option>
            ))}
          </select>

          <select
            value={sortBy}
            onChange={(event) => setSortBy(event.target.value as SortOption)}
            aria-label="Ordenar grupos"
          >
            <option value="members_desc">Ordenar: Mais membros</option>
            <option value="members_asc">Ordenar: Menos membros</option>
            <option value="growth_30d_desc">Ordenar: Maior crescimento (30d)</option>
            <option value="publications_desc">Ordenar: Mais publicações</option>
            <option value="updated_desc">Ordenar: Coleta mais recente</option>
            <option value="priority_asc">Ordenar: Prioridade da fila</option>
            <option value="name_asc">Ordenar: Nome (A–Z)</option>
          </select>

          <label className="gi-stale-toggle">
            <input
              type="checkbox"
              checked={staleOnly}
              onChange={(event) => setStaleOnly(event.target.checked)}
            />
            <span>Somente desatualizados</span>
          </label>
        </div>

        {loading && !data ? (
          <EmptyState kind="loading" title="Carregando inteligência de grupos..." />
        ) : groups.length === 0 ? (
          <EmptyState
            kind={summary?.totalRegistered ? 'filtered' : 'empty'}
            title={
              summary?.totalRegistered
                ? 'Nenhum grupo corresponde aos filtros atuais'
                : 'Nenhum grupo monitorado ainda'
            }
            description={
              summary?.totalRegistered
                ? 'Limpe ou ajuste categoria, região, perfil ou busca para visualizar outros grupos.'
                : 'Cadastre grupos em Configurações ou execute uma publicação até a etapa Anunciar em mais locais para iniciar a coleta automática.'
            }
          />
        ) : (
          <DataTableWrap ariaLabel="Tabela de inteligência de grupos">
            <table className="gi-table">
              <thead>
                <tr>
                  <th>Grupo</th>
                  <th>
                    <button
                      type="button"
                      className="gi-sort-btn"
                      onClick={toggleMemberSort}
                      title="Alternar ordenação por quantidade de membros"
                    >
                      Membros
                      <ArrowDownUp size={13} />
                    </button>
                  </th>
                  <th>Crescimento (7d / 30d / 90d)</th>
                  <th>Perfis participantes</th>
                  <th>Publicações</th>
                  <th>Última atualização</th>
                  <th>Ações</th>
                </tr>
              </thead>
              <tbody>
                {groups.map((group) => {
                  const avail = availabilityLabel(group.availabilityStatus)
                  return (
                    <tr key={group.id} className={group.active ? '' : 'gi-row--inactive'}>
                      <td>
                        <div className="gi-group-cell">
                          <div className="gi-group-cell__title">
                            <strong>{group.name}</strong>
                            {group.url && (
                              <a
                                href={group.url}
                                target="_blank"
                                rel="noreferrer"
                                className="gi-ext-link"
                                aria-label={`Abrir ${group.name} no Facebook`}
                                title="Abrir grupo no Facebook"
                              >
                                <ExternalLink size={13} />
                              </a>
                            )}
                          </div>
                          <div className="gi-group-cell__meta">
                            <StatusBadge tone={group.active ? 'ok' : 'neutral'}>
                              {group.active ? 'Ativo' : 'Inativo'}
                            </StatusBadge>
                            <StatusBadge tone="info">{group.category}</StatusBadge>
                            {group.regionLabel && (
                              <StatusBadge tone="neutral">{group.regionLabel}</StatusBadge>
                            )}
                            {group.privacy && <span className="gi-meta-chip">{group.privacy}</span>}
                            {group.groupKey ? (
                              <span className="gi-meta-chip" title="Identificador estável">
                                ID: {group.groupKey}
                              </span>
                            ) : (
                              <StatusBadge
                                tone="warning"
                                title="Grupo sem URL/ID estável — adicione a URL para evitar ambiguidade entre homônimos"
                              >
                                Sem ID estável
                              </StatusBadge>
                            )}
                          </div>
                        </div>
                      </td>
                      <td>
                        <div
                          className="gi-members-cell"
                          title={
                            group.memberCountRaw
                              ? `Texto original: ${group.memberCountRaw}${group.memberCountApproximate ? ' (valor aproximado)' : ''}`
                              : undefined
                          }
                        >
                          {group.memberCount > 0 ? (
                            <>
                              <strong>
                                {group.memberCountApproximate ? '≈ ' : ''}
                                {formatInt(group.memberCount)}
                              </strong>
                              <small>
                                {group.memberCountRaw ||
                                  (group.memberCountApproximate ? 'Aproximado' : 'Exato')}
                              </small>
                            </>
                          ) : (
                            <span className="gi-muted">Não coletado</span>
                          )}
                        </div>
                      </td>
                      <td>
                        <div className="gi-growth-row">
                          <GrowthPill label="7d" metric={group.growth7d} />
                          <GrowthPill label="30d" metric={group.growth30d} />
                          <GrowthPill label="90d" metric={group.growth90d} />
                        </div>
                      </td>
                      <td>
                        <div className="gi-profiles-cell">
                          {group.participatingProfiles.length ? (
                            group.participatingProfiles.map((p) => {
                              const pAvail = availabilityLabel(p.availabilityStatus)
                              return (
                                <StatusBadge
                                  key={p.accountId}
                                  tone={pAvail.tone}
                                  title={`${p.label} · ${pAvail.text} · Visto em ${formatDateTime(p.lastSeenAt)}`}
                                >
                                  {p.label}
                                </StatusBadge>
                              )
                            })
                          ) : (
                            <span className="gi-muted">Nenhum vinculado</span>
                          )}
                        </div>
                      </td>
                      <td>
                        <div className="gi-pubs-cell">
                          <strong>{formatInt(group.confirmedPublications)}</strong>
                          <StatusBadge tone={avail.tone}>{avail.text}</StatusBadge>
                        </div>
                      </td>
                      <td>
                        <div className="gi-updated-cell">
                          <span>{formatDateTime(group.lastCollectedAt)}</span>
                          {group.stale ? (
                            <StatusBadge
                              tone="warning"
                              title={
                                group.staleDays !== null
                                  ? `Última coleta há ${group.staleDays} dia(s)`
                                  : 'Aguardando primeira coleta automática'
                              }
                            >
                              {group.staleDays !== null
                                ? `Desatualizado (${group.staleDays}d)`
                                : 'Sem coleta'}
                            </StatusBadge>
                          ) : (
                            <StatusBadge tone="ok">Atualizado</StatusBadge>
                          )}
                        </div>
                      </td>
                      <td>
                        <button
                          type="button"
                          className="gi-btn gi-btn--secondary gi-chart-trigger"
                          onClick={() => setSelectedGroupId(group.id)}
                        >
                          <LineChart size={14} />
                          Gráfico
                        </button>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </DataTableWrap>
        )}
      </SectionCard>

      {selectedGroupId !== null && (
        <div
          className="gi-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Histórico e crescimento do grupo"
          onClick={(event) => {
            if (event.target === event.currentTarget) setSelectedGroupId(null)
          }}
        >
          <div className="gi-modal">
            <div className="gi-modal__head">
              <div>
                <span className="page-kicker">EVOLUÇÃO INDIVIDUAL DO GRUPO</span>
                <h2>{historyData?.group.name || 'Carregando histórico...'}</h2>
                {historyData?.group.groupKey && (
                  <small className="gi-muted">
                    ID estável: {historyData.group.groupKey}
                    {historyData.group.privacy ? ` · ${historyData.group.privacy}` : ''}
                  </small>
                )}
              </div>
              <div className="gi-modal__head-actions">
                <div className="gi-window-tabs" role="group" aria-label="Janela do gráfico">
                  {([30, 90, 180] as const).map((days) => (
                    <button
                      key={days}
                      type="button"
                      className={historyDays === days ? 'active' : ''}
                      onClick={() => setHistoryDays(days)}
                    >
                      {days}d
                    </button>
                  ))}
                </div>
                <button
                  type="button"
                  className="icon-btn"
                  aria-label="Fechar gráfico do grupo"
                  onClick={() => setSelectedGroupId(null)}
                >
                  <X size={16} />
                </button>
              </div>
            </div>

            {historyLoading || !historyData ? (
              <EmptyState kind="loading" title="Carregando histórico de membros..." compact />
            ) : (
              <div className="gi-modal__body">
                <div className="gi-modal-kpis">
                  <div className="gi-mini-kpi">
                    <span>Membros atuais</span>
                    <strong>
                      {historyData.group.memberCount > 0
                        ? `${historyData.group.memberCountApproximate ? '≈ ' : ''}${formatInt(historyData.group.memberCount)}`
                        : '—'}
                    </strong>
                    <small>{historyData.group.memberCountRaw || 'Sem texto bruto'}</small>
                  </div>
                  {(
                    [
                      ['Crescimento 7d', historyData.growth.d7],
                      ['Crescimento 30d', historyData.growth.d30],
                      ['Crescimento 90d', historyData.growth.d90],
                    ] as const
                  ).map(([title, metric]) => (
                    <div key={title} className="gi-mini-kpi">
                      <span>{title}</span>
                      <strong
                        className={
                          metric.delta === null
                            ? ''
                            : metric.delta > 0
                              ? 'gi-text-up'
                              : metric.delta < 0
                                ? 'gi-text-down'
                                : ''
                        }
                      >
                        {metric.delta === null ? (
                          '—'
                        ) : (
                          <>
                            {metric.delta > 0 ? (
                              <TrendingUp size={14} />
                            ) : metric.delta < 0 ? (
                              <TrendingDown size={14} />
                            ) : null}
                            {metric.delta > 0 ? '+' : ''}
                            {formatInt(metric.delta)}
                          </>
                        )}
                      </strong>
                      <small>
                        {metric.percent !== null
                          ? `${metric.percent >= 0 ? '+' : ''}${metric.percent.toLocaleString('pt-BR')}%`
                          : 'Histórico insuficiente'}
                      </small>
                    </div>
                  ))}
                </div>

                <MemberGrowthChart points={historyData.points} />

                {canManage && (
                  <div className="gi-meta-editor">
                    <h3>Classificação do grupo</h3>
                    <div className="gi-meta-editor__grid">
                      <label>
                        <span>Categoria</span>
                        <input
                          list="gi-category-options"
                          value={editCategory}
                          onChange={(e) => setEditCategory(e.target.value)}
                          placeholder="Veículos"
                        />
                        <datalist id="gi-category-options">
                          {PRESET_CATEGORIES.map((cat) => (
                            <option key={cat} value={cat} />
                          ))}
                        </datalist>
                      </label>
                      <label>
                        <span>Cidade</span>
                        <input
                          value={editCity}
                          onChange={(e) => setEditCity(e.target.value)}
                          placeholder="Criciúma"
                        />
                      </label>
                      <label>
                        <span>UF</span>
                        <input
                          value={editState}
                          maxLength={2}
                          onChange={(e) => setEditState(e.target.value.toUpperCase())}
                          placeholder="SC"
                        />
                      </label>
                      <label className="gi-meta-editor__check">
                        <input
                          type="checkbox"
                          checked={editActive}
                          onChange={(e) => setEditActive(e.target.checked)}
                        />
                        <span>Ativo para publicação</span>
                      </label>
                      <button
                        type="button"
                        className="gi-btn gi-btn--primary"
                        disabled={savingMeta}
                        onClick={() => void handleSaveMetadata()}
                      >
                        {savingMeta ? 'Salvando...' : 'Salvar'}
                      </button>
                    </div>
                  </div>
                )}

                <div className="gi-modal-split">
                  <div>
                    <h3>Últimas coletas ({historyData.points.length})</h3>
                    {historyData.points.length ? (
                      <ul className="gi-log-list">
                        {[...historyData.points]
                          .reverse()
                          .slice(0, 8)
                          .map((pt) => (
                            <li key={pt.id}>
                              <span>{formatDateTime(pt.collectedAt)}</span>
                              <strong>
                                {pt.isApproximate ? '≈ ' : ''}
                                {formatInt(pt.memberCount)}
                              </strong>
                              <small>
                                {pt.memberCountRaw || (pt.isApproximate ? 'aprox.' : 'exato')}
                                {pt.accountLabel ? ` · ${pt.accountLabel}` : ''}
                              </small>
                            </li>
                          ))}
                      </ul>
                    ) : (
                      <p className="gi-muted">Sem registros de coleta.</p>
                    )}
                  </div>
                  <div>
                    <h3>Publicações confirmadas ({historyData.publications.length})</h3>
                    {historyData.publications.length ? (
                      <ul className="gi-log-list">
                        {historyData.publications.slice(0, 8).map((pub) => (
                          <li key={pub.id}>
                            <span>{formatDateTime(pub.confirmedAt)}</span>
                            <strong>{pub.vehicleTitle}</strong>
                            <small>
                              Job #{pub.jobId} · {pub.accountLabel}
                            </small>
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <p className="gi-muted">Nenhuma publicação confirmada neste grupo.</p>
                    )}
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  )
}
