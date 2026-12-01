import { useEffect, useState } from 'react'
import { isAbortError } from './api-client'
import './profile-capacity.css'

type Api = <T = Record<string, unknown>>(path: string, options?: RequestInit) => Promise<T>
type Capacity = {
  dailyLimit: number
  intervalMinutes: number
  organizationDailyLimit: number
  organizationIntervalMinutes: number
  dailyLimitOverride: number | null
  intervalMinutesOverride: number | null
  used: number
  remaining: number
  queuedToday: number
  nextAllowedAt: string | null
}

export function ProfileCapacityEditor({ api, accountId }: { api: Api; accountId: number }) {
  const [capacity, setCapacity] = useState<Capacity | null>(null)
  const [daily, setDaily] = useState('')
  const [minutes, setMinutes] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [message, setMessage] = useState('')

  function apply(result: Capacity) {
    setCapacity(result)
    setDaily(result.dailyLimitOverride === null ? '' : String(result.dailyLimitOverride))
    setMinutes(
      result.intervalMinutesOverride === null ? '' : String(result.intervalMinutesOverride),
    )
  }

  useEffect(() => {
    let active = true
    const controller = new AbortController()
    void api<Capacity>('/social-accounts/' + accountId + '/capacity', {
      signal: controller.signal,
    })
      .then((result) => {
        if (active) {
          setCapacity(result)
          setDaily(result.dailyLimitOverride === null ? '' : String(result.dailyLimitOverride))
          setMinutes(
            result.intervalMinutesOverride === null ? '' : String(result.intervalMinutesOverride),
          )
        }
      })
      .catch((cause) => {
        if (active && !isAbortError(cause))
          setError(cause instanceof Error ? cause.message : 'Falha ao consultar capacidade.')
      })
    return () => {
      active = false
      controller.abort()
    }
  }, [api, accountId])

  async function save(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setLoading(true)
    setError('')
    setMessage('')
    try {
      const next = await api<Capacity>('/social-accounts/' + accountId + '/capacity', {
        method: 'PATCH',
        body: JSON.stringify({
          dailyLimitOverride: daily === '' ? null : Number(daily),
          intervalMinutesOverride: minutes === '' ? null : Number(minutes),
        }),
      })
      apply(next)
      setMessage('Limites operacionais atualizados.')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Não foi possível salvar os limites.')
    } finally {
      setLoading(false)
    }
  }

  if (!capacity)
    return (
      <small className="profile-capacity-loading" role="status">
        {error || 'Carregando limites operacionais…'}
      </small>
    )

  const usagePct =
    capacity.dailyLimit > 0
      ? Math.min(100, Math.round((capacity.used / capacity.dailyLimit) * 100))
      : 0
  const hasOverrides =
    capacity.dailyLimitOverride !== null || capacity.intervalMinutesOverride !== null

  return (
    <form
      className="profile-capacity"
      onSubmit={(event) => void save(event)}
      aria-label="Limites operacionais do perfil"
    >
      <div className="profile-capacity-summary" aria-label="Atividade do perfil hoje">
        <div className="profile-capacity-bar-head">
          <span>
            <strong>
              {capacity.used}/{capacity.dailyLimit}
            </strong>{' '}
            hoje
          </span>
          <span className="profile-capacity-meta">
            {capacity.queuedToday} na fila · intervalo {capacity.intervalMinutes} min
          </span>
        </div>
        <div
          className="profile-capacity-track"
          role="progressbar"
          aria-valuenow={usagePct}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-label={`Uso diário: ${capacity.used} de ${capacity.dailyLimit}`}
        >
          <span
            className={`profile-capacity-fill ${usagePct >= 90 ? 'is-high' : usagePct >= 70 ? 'is-mid' : ''}`}
            style={{ width: `${usagePct}%` }}
          />
        </div>
      </div>

      <details className="profile-capacity-details">
        <summary>
          <span>Configurar limites</span>
          <span className="profile-capacity-tag">
            {hasOverrides ? 'Personalizado' : 'Padrão da empresa'}
          </span>
        </summary>
        <div className="profile-capacity-drawer">
          <div className="profile-capacity-fields">
            <label className="profile-capacity-field">
              Limite diário
              <input
                type="number"
                min="1"
                max={capacity.organizationDailyLimit}
                value={daily}
                placeholder={String(capacity.organizationDailyLimit)}
                onChange={(event) => setDaily(event.target.value)}
                disabled={loading}
              />
              <span className="profile-capacity-hint">
                Padrão: {capacity.organizationDailyLimit}/dia
              </span>
            </label>
            <label className="profile-capacity-field">
              Intervalo (min)
              <input
                type="number"
                min="0"
                max="1440"
                value={minutes}
                placeholder={String(capacity.organizationIntervalMinutes)}
                onChange={(event) => setMinutes(event.target.value)}
                disabled={loading}
              />
              <span className="profile-capacity-hint">
                Padrão: {capacity.organizationIntervalMinutes} min
              </span>
            </label>
          </div>
          <div className="profile-capacity-footer">
            <p className="profile-capacity-note">
              Vazio usa o padrão da empresa (limites internos operacionais).
            </p>
            <button type="submit" className="secondary" disabled={loading}>
              {loading ? 'Salvando...' : 'Salvar limites'}
            </button>
          </div>
        </div>
      </details>

      {capacity.nextAllowedAt && (
        <p className="profile-capacity-next-run">
          Próxima execução possível após {new Date(capacity.nextAllowedAt).toLocaleString('pt-BR')}.
        </p>
      )}
      {error && (
        <p role="alert" className="profile-capacity-error">
          {error}
        </p>
      )}
      {message && (
        <p role="status" className="profile-capacity-success">
          {message}
        </p>
      )}
    </form>
  )
}
