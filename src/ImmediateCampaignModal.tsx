import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AlertTriangle, Check, Info, Rocket, X } from 'lucide-react'
import { isAbortError, type ToastTone } from './api-client'
import { StatusBadge } from './ui'
import {
  formatBlockReason,
  type CampaignProfileOption,
  type CampaignStrategy,
} from './campaign-helpers'

type CampaignPreviewPayload = {
  preview: {
    roundNumber: number
    strategy: CampaignStrategy
    maxGroupsPerJob: number
    totalVehiclesEvaluated: number
    totalPairsEvaluated: number
    jobsToCreate: number
    jobsToExpedite: number
    jobsSkipped: number
    totalAssignedGroups: number
    grossPotentialMembers: number
    hasApproximateMembers: boolean
    unknownMemberGroupsCount: number
    grossMembersDisclaimer: string
    blockCounts: Record<string, number>
  }
}

type ApiFn = <T = Record<string, unknown>>(
  path: string,
  options?: RequestInit & { silent?: boolean; retry?: boolean },
) => Promise<T>

function createIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `camp_ui_${crypto.randomUUID().replace(/-/g, '')}`
  }
  return `camp_ui_${Date.now()}_${Math.random().toString(36).slice(2, 12)}`
}

export function ImmediateCampaignModal({
  open,
  onClose,
  api,
  notify,
  triggerSource = 'immediate_publish',
  onLaunched,
}: {
  open: boolean
  onClose: () => void
  api: ApiFn
  notify?: ((message: string, tone?: ToastTone) => void) | undefined
  triggerSource?: 'immediate_publish' | 'campaign_center' | undefined
  onLaunched?: ((campaignId: number) => void) | undefined
}) {
  const [profiles, setProfiles] = useState<CampaignProfileOption[]>([])
  const [selectedIds, setSelectedIds] = useState<number[]>([])
  const [strategy, setStrategy] = useState<CampaignStrategy>('balanced_rotation')
  const [maxGroupsPerJob, setMaxGroupsPerJob] = useState<number>(20)
  const [previewState, setPreviewState] = useState<{
    key: string
    data: CampaignPreviewPayload['preview'] | null
  }>({ key: '', data: null })
  const [loadedOpenCount, setLoadedOpenCount] = useState(0)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState('')
  const idempotencyKeyRef = useRef<string>('')
  const notifyRef = useRef(notify)

  useEffect(() => {
    notifyRef.current = notify
  }, [notify])

  useEffect(() => {
    if (!open) return
    idempotencyKeyRef.current = createIdempotencyKey()
    const controller = new AbortController()
    let active = true
    void (async () => {
      try {
        const res = await api<{
          settings: { defaultStrategy: CampaignStrategy; maxGroupsPerJob: number }
          profiles: CampaignProfileOption[]
        }>('/campaigns/overview', { signal: controller.signal })
        if (!active) return
        setError('')
        setProfiles(res.profiles || [])
        const eligible = (res.profiles || []).filter((p) => p.eligibleForLaunch).map((p) => p.id)
        const initialSelection = eligible.length ? eligible : (res.profiles || []).map((p) => p.id)
        setSelectedIds(initialSelection)
        if (res.settings?.defaultStrategy) setStrategy(res.settings.defaultStrategy)
        if (res.settings?.maxGroupsPerJob) setMaxGroupsPerJob(res.settings.maxGroupsPerJob)
      } catch (err) {
        if (active && !isAbortError(err)) {
          setError(err instanceof Error ? err.message : 'Falha ao carregar perfis para campanha.')
        }
      } finally {
        if (active) setLoadedOpenCount((c) => c + 1)
      }
    })()
    return () => {
      active = false
      controller.abort()
    }
  }, [open, api])

  const selectedKey = useMemo(() => [...selectedIds].sort((a, b) => a - b).join(','), [selectedIds])
  const previewRequestKey = `${selectedKey}|${strategy}|${maxGroupsPerJob}`

  useEffect(() => {
    if (!open || !selectedKey) return
    const controller = new AbortController()
    let active = true
    const qs = new URLSearchParams({
      accountIds: selectedKey,
      strategy,
      maxGroupsPerJob: String(maxGroupsPerJob),
      triggerSource,
    })
    void (async () => {
      try {
        const res = await api<CampaignPreviewPayload>(`/campaigns/preview?${qs.toString()}`, {
          signal: controller.signal,
        })
        if (!active) return
        setPreviewState({ key: previewRequestKey, data: res.preview })
        setError('')
      } catch (err) {
        if (active && !isAbortError(err)) {
          setError(err instanceof Error ? err.message : 'Falha ao calcular prévia da campanha.')
        }
      }
    })()
    return () => {
      active = false
      controller.abort()
    }
  }, [open, api, selectedKey, strategy, maxGroupsPerJob, previewRequestKey, triggerSource])

  const loadingInit = open && loadedOpenCount === 0 && profiles.length === 0
  const preview = selectedKey && previewState.key === previewRequestKey ? previewState.data : null
  const loadingPreview = open && Boolean(selectedKey) && previewState.key !== previewRequestKey

  const toggleProfile = useCallback((id: number) => {
    idempotencyKeyRef.current = createIdempotencyKey()
    setSelectedIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    )
  }, [])

  const handleLaunch = useCallback(async () => {
    if (submitting || selectedIds.length === 0) return
    setSubmitting(true)
    setError('')
    try {
      const result = await api<{
        ok: boolean
        idempotent?: boolean
        campaign: {
          id: number
          jobsCreated: number
          jobsExpedited: number
          jobsSkipped: number
          totalAssignedGroups: number
        }
      }>('/campaigns/launch', {
        method: 'POST',
        body: JSON.stringify({
          accountIds: selectedIds,
          strategy,
          maxGroupsPerJob,
          idempotencyKey: idempotencyKeyRef.current,
          triggerSource,
        }),
      })
      const c = result.campaign
      const summary = result.idempotent
        ? `Campanha #${c.id} já havia sido iniciada (clique idempotente preservado).`
        : `Campanha #${c.id} iniciada: ${c.jobsCreated} criados, ${c.jobsExpedited} antecipados, ${c.totalAssignedGroups} grupos atribuídos.`
      notifyRef.current?.(summary, 'success')
      onLaunched?.(c.id)
      onClose()
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Não foi possível disparar a campanha.'
      setError(msg)
      notifyRef.current?.(msg, 'error')
    } finally {
      setSubmitting(false)
    }
  }, [api, maxGroupsPerJob, onClose, onLaunched, selectedIds, strategy, submitting, triggerSource])

  if (!open) return null

  const actionableCount = (preview?.jobsToCreate ?? 0) + (preview?.jobsToExpedite ?? 0)
  const blockEntries = Object.entries(preview?.blockCounts || {})

  return (
    <div
      className="camp-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="camp-launch-title"
      onClick={(event) => {
        if (event.target === event.currentTarget && !submitting) onClose()
      }}
    >
      <div className="camp-modal">
        <div className="camp-modal__head">
          <div>
            <h2 id="camp-launch-title">Publicar veículos disponíveis agora</h2>
            <p>
              Avalia o estoque apto para cada perfil selecionado, distribui grupos sem colisão e
              despacha pelo orquestrador central no modo Full, sem cota diária nem intervalo
              operacional para esta publicação imediata.
            </p>
          </div>
          <button
            type="button"
            className="icon-btn"
            aria-label="Fechar janela de campanha imediata"
            onClick={onClose}
            disabled={submitting}
          >
            <X size={17} />
          </button>
        </div>

        {error && (
          <div className="camp-disclaimer" role="alert">
            <AlertTriangle size={15} />
            <span>{error}</span>
          </div>
        )}

        <div>
          <strong style={{ display: 'block', fontSize: 12.5, marginBottom: 6 }}>
            Perfis participantes ({selectedIds.length}/{profiles.length})
          </strong>
          {loadingInit ? (
            <p style={{ fontSize: 12.5, color: 'var(--af-muted)' }}>Carregando perfis...</p>
          ) : profiles.length === 0 ? (
            <p style={{ fontSize: 12.5, color: 'var(--af-muted)' }}>
              Nenhum perfil do Facebook cadastrado nesta empresa.
            </p>
          ) : (
            <div className="camp-profiles-grid">
              {profiles.map((profile) => {
                const checked = selectedIds.includes(profile.id)
                return (
                  <label
                    key={profile.id}
                    className={`camp-profile-chip ${checked ? 'camp-profile-chip--selected' : ''} ${!profile.eligibleForLaunch ? 'camp-profile-chip--blocked' : ''}`}
                  >
                    <div className="camp-profile-chip__top">
                      <span className="camp-profile-chip__check">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleProfile(profile.id)}
                          disabled={submitting}
                        />
                        <span>{profile.label}</span>
                      </span>
                      <StatusBadge tone={profile.online ? 'ok' : 'neutral'}>
                        {profile.online ? 'Online' : 'Offline'}
                      </StatusBadge>
                    </div>
                    <div className="camp-profile-chip__meta">
                      <span>
                        {triggerSource === 'immediate_publish'
                          ? 'Sem limite de publicações nesta ação'
                          : `Cota: ${profile.queuedToday}/${profile.dailyLimit}`}
                      </span>
                      <span>{profile.eligibleGroupCount} grupos aptos</span>
                    </div>
                    {!profile.eligibleForLaunch && (
                      <span className="camp-profile-chip__warn">{profile.blockMessage}</span>
                    )}
                  </label>
                )
              })}
            </div>
          )}
        </div>

        <div className="camp-controls-row">
          <div className="camp-field">
            <label htmlFor="camp-modal-strategy">Estratégia de distribuição</label>
            <select
              id="camp-modal-strategy"
              value={strategy}
              onChange={(e) => {
                idempotencyKeyRef.current = createIdempotencyKey()
                setStrategy(e.target.value as CampaignStrategy)
              }}
              disabled={submitting}
            >
              <option value="balanced_rotation">
                Rotação equilibrada (recomendada — balanceia membros e rotaciona rodadas)
              </option>
              <option value="top_ranked">Maior pontuação (prioriza topo do ranking)</option>
              <option value="round_robin">Rodízio sequencial entre grupos elegíveis</option>
            </select>
          </div>
          <div className="camp-field">
            <label htmlFor="camp-modal-max-groups">Máx. grupos (1–20)</label>
            <input
              id="camp-modal-max-groups"
              type="number"
              min={1}
              max={20}
              value={maxGroupsPerJob}
              onChange={(e) => {
                idempotencyKeyRef.current = createIdempotencyKey()
                const val = Math.max(1, Math.min(20, Number(e.target.value) || 1))
                setMaxGroupsPerJob(val)
              }}
              disabled={submitting}
            />
          </div>
        </div>

        {preview && (
          <>
            <div className="camp-modal__preview" aria-label="Prévia da campanha">
              <div className="camp-modal__stat">
                <span>Novos trabalhos</span>
                <strong>{preview.jobsToCreate}</strong>
              </div>
              <div className="camp-modal__stat">
                <span>Antecipados</span>
                <strong>{preview.jobsToExpedite}</strong>
              </div>
              <div className="camp-modal__stat">
                <span>Grupos atribuídos</span>
                <strong>{preview.totalAssignedGroups}</strong>
              </div>
              <div className="camp-modal__stat">
                <span>Público potencial bruto</span>
                <strong>
                  {preview.hasApproximateMembers ? '~' : ''}
                  {preview.grossPotentialMembers.toLocaleString('pt-BR')}
                </strong>
              </div>
            </div>

            {blockEntries.length > 0 && (
              <div className="camp-modal__blocks">
                {blockEntries.map(([code, count]) => (
                  <StatusBadge key={code} tone="warning">
                    {formatBlockReason(code)}: {count}
                  </StatusBadge>
                ))}
              </div>
            )}

            <div className="camp-disclaimer">
              <Info size={15} />
              <span>
                {preview.grossMembersDisclaimer}
                {preview.unknownMemberGroupsCount > 0
                  ? ` (${preview.unknownMemberGroupsCount} atribuições com quantidade de membros desconhecida.)`
                  : ''}
              </span>
            </div>
          </>
        )}

        <div className="camp-modal__foot">
          <button type="button" className="secondary" onClick={onClose} disabled={submitting}>
            Cancelar
          </button>
          <button
            type="button"
            className="primary"
            onClick={() => void handleLaunch()}
            disabled={submitting || loadingInit || loadingPreview || selectedIds.length === 0}
          >
            {submitting ? (
              <>Disparando...</>
            ) : actionableCount > 0 ? (
              <>
                <Rocket size={15} />
                Disparar {actionableCount}{' '}
                {actionableCount === 1 ? 'trabalho elegível' : 'trabalhos elegíveis'}
              </>
            ) : (
              <>
                <Check size={15} />
                Confirmar avaliação imediata
              </>
            )}
          </button>
        </div>
      </div>
    </div>
  )
}
