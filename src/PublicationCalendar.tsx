import { useEffect, useState } from 'react'
import { CalendarDays, ChevronLeft, ChevronRight, RefreshCw } from 'lucide-react'
import { CollapsibleSection, StatusBadge } from './ui'
import { isAbortError } from './api-client'
import './publication-calendar.css'

type Api = <T>(path: string, options?: RequestInit) => Promise<T>
const root = '/publication-channels/'
type Target = { provider: string; destination: string; label: string }
type Entry = Omit<Target, 'label'> & {
  id: number
  status: string
  vehicle: string
  reason: string
  permalink: string
  atMs: number
  remoteId: string
}
type Preview = { snapshot: string; caption: string; photos: string[] }
type Calendar = {
  entries: Entry[]
  month: string
  timezone: string
  metrics: {
    provider: string
    total: number
    confirmed: number
    pending: number
    review: number
    failed: number
    canceled: number
  }[]
  inventory: { id: number; year: number; make: string; model: string; trim: string }[]
  enabled: boolean
  configured: boolean
  webhooks: { total: number; delivered: number; exhausted: number } | null
}
const names: Record<string, string> = {
  marketplace: 'Marketplace',
  facebook_page: 'Página do Facebook',
  instagram: 'Instagram',
  telegram: 'Telegram',
}
const states: Record<string, string> = {
  pending: 'Na fila',
  scheduled: 'Agendado',
  preparing: 'Preparando',
  sending: 'Enviando',
  confirming: 'Aguardando resposta',
  confirmed: 'Confirmado',
  review: 'Revisar',
  failed: 'Falha',
  canceled: 'Cancelado',
  completed: 'Concluído sem confirmação ativa',
  filling: 'Em execução',
  awaiting_confirmation: 'Em revisão',
  error: 'Erro',
  removed: 'Removido',
}
const reasons: Record<string, string> = {
  reauthenticate: 'Renove a autorização da Meta.',
  stock_unavailable: 'Veículo indisponível.',
  stock_changed: 'O estoque mudou.',
  limit_reached: 'Limite diário atingido.',
  schedule_expired: 'O horário expirou.',
  paused: 'Automação pausada.',
  permission_missing: 'Confira a permissão do destino.',
  delivery_unknown: 'Confira o destino antes de qualquer ação.',
  processing: 'Processando as fotos.',
  provider_disabled: 'Canal desativado.',
  provider_rejected: 'O canal recusou a solicitação.',
  unverified_response: 'Sem confirmação do destino.',
  provider_unavailable: 'Canal indisponível.',
}
function message(error: unknown) {
  return error instanceof Error ? error.message : 'Não foi possível atualizar a agenda.'
}
const post = (body: unknown) => ({ method: 'POST', body: JSON.stringify(body) })
function localDay(value: number, timeZone: string) {
  return new Date(value).toLocaleDateString('sv-SE', { timeZone })
}
export function PublicationCalendar({ api }: { api: Api }) {
  const [open, setOpen] = useState(false)
  return (
    <CollapsibleSection
      title="Calendário e canais"
      ariaLabel="Calendário e canais"
      icon={<CalendarDays size={16} />}
      subtitle="Agenda mensal e resultados por destino"
      open={open}
      onToggle={setOpen}
    >
      {open && <CalendarBody api={api} />}
    </CollapsibleSection>
  )
}
function CalendarBody({ api }: { api: Api }) {
  const [data, setData] = useState<Calendar | null>(null)
  const [month, setMonth] = useState('')
  const [day, setDay] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [refresh, setRefresh] = useState(0)
  const [busy, setBusy] = useState(false)
  const [targets, setTargets] = useState<Target[]>([])
  const [targetId, setTarget] = useState('')
  const [vehicle, setVehicle] = useState('')
  const [when, setWhen] = useState('')
  const [preview, setPreview] = useState<Preview | null>(null)
  const [approved, setApproved] = useState(false)
  const [metaWarning, setMetaWarning] = useState('')
  useEffect(() => {
    const controller = new AbortController()
    api<Calendar>(root + 'calendar' + (month ? '?month=' + month : ''), {
      signal: controller.signal,
    })
      .then((result) => {
        if (!controller.signal.aborted) {
          setData(result)
          setError('')
        }
      })
      .catch((err) => {
        if (!isAbortError(err)) setError(message(err))
      })
    return () => controller.abort()
  }, [api, month, refresh])
  const target = targets.find((t) => t.provider + '/' + t.destination === targetId)
  const reset = () => {
    setPreview(null)
    setApproved(false)
  }
  async function run(task: () => Promise<void>) {
    if (busy) return
    setBusy(true)
    setError('')
    setNotice('')
    try {
      await task()
    } catch (err) {
      setError(message(err))
    } finally {
      setBusy(false)
    }
  }
  const loadTargets = () =>
    run(async () => {
      reset()
      setTarget('')
      setTargets([])
      const result = await api<{ targets: Target[]; metaIssue: string }>(root + 'targets')
      setTargets(result.targets)
      setMetaWarning(
        reasons[result.metaIssue] ||
          (!result.targets.length
            ? 'Nenhum destino autorizado. Confira as credenciais no servidor.'
            : ''),
      )
    })
  const refreshCalendar = () => setRefresh((n) => n + 1)
  const action = (entry: Entry, kind: 'cancel' | 'recheck') =>
    run(async () => {
      await api(root + kind, post({ id: entry.id }))
      setNotice(
        kind === 'cancel'
          ? 'Agendamento cancelado.'
          : 'Consulta solicitada. Nenhum novo envio será feito.',
      )
      refreshCalendar()
    })
  const schedule = () =>
    run(async () => {
      if (!target || !vehicle) return
      const selection = {
        vehicleId: Number(vehicle),
        provider: target.provider,
        destination: target.destination,
      }
      if (!preview) {
        setPreview(await api<Preview>(root + 'preview', post(selection)))
        return
      }
      if (!approved || !when) return
      const scheduledAt = new Date(when).getTime()
      const result = await api<{ id: number }>(
        root + 'schedule',
        post({ ...selection, scheduledAt, confirm: true, snapshot: preview.snapshot }),
      )
      const date = localDay(scheduledAt, data!.timezone)
      setMonth(date.slice(0, 7))
      setDay(date)
      setNotice(
        'Agendamento #' + result.id + ' registrado. A confirmação do envio aparecerá na agenda.',
      )
      reset()
      setVehicle('')
      setWhen('')
      refreshCalendar()
    })
  if (!data)
    return (
      <p role="status">
        {error || 'Carregando agenda…'}{' '}
        {error && (
          <button className="secondary" type="button" onClick={refreshCalendar}>
            Tentar novamente
          </button>
        )}
      </p>
    )
  const first = new Date(data.month + '-01T12:00:00Z')
  const firstDay = first.getUTCDay()
  const days = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate()
  const move = (offset: number) => {
    first.setUTCMonth(first.getUTCMonth() + offset)
    setDay('')
    setMonth(first.toISOString().slice(0, 7))
  }
  const fmt = new Intl.DateTimeFormat('pt-BR', {
    timeZone: data.timezone,
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  })
  const byDate = new Map<string, Entry[]>()
  for (const entry of data.entries) {
    const key = localDay(entry.atMs, data.timezone)
    byDate.set(key, [...(byDate.get(key) || []), entry])
  }
  const results = day ? byDate.get(day) || [] : data.entries
  return (
    <div className="channel-calendar">
      <div className="channel-toolbar">
        <button
          className="secondary"
          type="button"
          aria-label="Mês anterior"
          onClick={() => move(-1)}
        >
          <ChevronLeft size={16} />
        </button>
        <strong aria-live="polite">
          {first.toLocaleDateString('pt-BR', { month: 'long', year: 'numeric', timeZone: 'UTC' })}
        </strong>
        <button
          type="button"
          className="secondary"
          aria-label="Próximo mês"
          onClick={() => move(1)}
        >
          <ChevronRight size={16} />
        </button>
        <button
          type="button"
          className="secondary"
          onClick={() => {
            setMonth('')
            setDay('')
            refreshCalendar()
          }}
        >
          Mês atual
        </button>
        <button type="button" className="secondary" onClick={refreshCalendar}>
          <RefreshCw size={14} /> Atualizar agenda
        </button>
      </div>
      <div
        className="channel-calendar-grid"
        role="group"
        aria-label="Dias e quantidade de publicações"
      >
        {['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb'].map((label) => (
          <strong key={label}>{label}</strong>
        ))}
        {Array.from({ length: days }, (_, i) => {
          const date = data.month + '-' + String(i + 1).padStart(2, '0')
          const count = byDate.get(date)?.length || 0
          return (
            <button
              type="button"
              key={date}
              style={i === 0 ? { gridColumnStart: firstDay + 1 } : undefined}
              aria-label={
                i +
                1 +
                ' de ' +
                first.toLocaleString('pt-BR', { month: 'long', timeZone: 'UTC' }) +
                ' · ' +
                count +
                ' publicações'
              }
              aria-pressed={day === date}
              onClick={() => setDay(day === date ? '' : date)}
            >
              {i + 1}
              {count > 0 && <span>{count}</span>}
            </button>
          )
        })}
      </div>
      <p>
        Horários em {data.timezone}. Trabalhos sem agendamento aparecem na data de criação.
        Selecione o dia novamente para ver todo o mês.
      </p>
      <div className="channel-stats" aria-label="Resultados mensais por canal">
        {data.metrics.map((m) => (
          <div key={m.provider}>
            <strong>{names[m.provider]}</strong>
            <span>
              {m.confirmed} de {m.total} confirmadas
            </span>
            <small>
              {m.pending} pendentes · {m.review} em revisão · {m.failed} falhas · {m.canceled}{' '}
              canceladas
            </small>
          </div>
        ))}
      </div>
      <p>
        O Marketplace exige evidência do clique e anúncio ativo identificado. Cada canal tem sua
        própria confirmação.
      </p>
      {notice && <p role="status">{notice}</p>}
      {!results.length && <p>Sem publicações neste período.</p>}
      {results.length > 0 && (
        <ul className="channel-agenda">
          {results.map((e) => (
            <li key={e.provider + e.id}>
              <time dateTime={new Date(e.atMs).toISOString()}>{fmt.format(e.atMs)}</time>
              <div>
                <strong>{e.vehicle}</strong>
                <small>
                  {names[e.provider]} · {e.destination || 'Sem perfil'} · #{e.id}
                </small>
              </div>
              <StatusBadge
                tone={
                  e.status === 'confirmed'
                    ? 'ok'
                    : ['failed', 'error'].includes(e.status)
                      ? 'danger'
                      : ['review', 'awaiting_confirmation'].includes(e.status)
                        ? 'warning'
                        : 'neutral'
                }
              >
                {states[e.status] || e.status}
              </StatusBadge>
              {e.reason && (
                <small>{reasons[e.reason] || 'Verifique o destino e a seleção de fotos.'}</small>
              )}
              {e.permalink && (
                <a href={e.permalink} target="_blank" rel="noreferrer">
                  Ver publicação
                </a>
              )}
              {e.provider !== 'marketplace' && ['scheduled', 'preparing'].includes(e.status) && (
                <button
                  type="button"
                  className="secondary"
                  disabled={busy}
                  onClick={() => action(e, 'cancel')}
                >
                  Cancelar agendamento
                </button>
              )}
              {e.remoteId && e.provider !== 'telegram' && e.status === 'review' && (
                <button
                  type="button"
                  className="secondary"
                  disabled={busy}
                  onClick={() => action(e, 'recheck')}
                >
                  Consultar resultado
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {data.webhooks && (
        <p>
          Notificações entregues {data.webhooks.delivered} de {data.webhooks.total} ·{' '}
          {data.webhooks.exhausted} com tentativas esgotadas.
        </p>
      )}
      {!data.configured ? (
        <p>
          Canais adicionais desativados. Para divulgar em uma página, no Instagram ou no Telegram,
          configure os destinos no servidor.
        </p>
      ) : !data.enabled ? (
        <p>Envio pausado. Confira a política central e a publicação automática.</p>
      ) : (
        <>
          <div className="channel-toolbar">
            <strong>Divulgação complementar</strong>
            <button type="button" className="secondary" disabled={busy} onClick={loadTargets}>
              Consultar destinos autorizados
            </button>
          </div>
          {metaWarning && <p role="status">{metaWarning}</p>}
          {targets.length > 0 && (
            <form
              onSubmit={(event) => {
                event.preventDefault()
                void schedule()
              }}
            >
              <fieldset disabled={busy}>
                <label>
                  Destino
                  <select
                    required
                    value={targetId}
                    onChange={(e) => {
                      reset()
                      setTarget(e.target.value)
                    }}
                  >
                    <option value="">Escolha o destino</option>
                    {targets.map((t) => (
                      <option
                        key={t.provider + '/' + t.destination}
                        value={t.provider + '/' + t.destination}
                      >
                        {names[t.provider]} · {t.label} · {t.destination}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  Veículo
                  <select
                    required
                    value={vehicle}
                    onChange={(e) => {
                      reset()
                      setVehicle(e.target.value)
                    }}
                  >
                    <option value="">Escolha o veículo</option>
                    {data.inventory.map((v) => (
                      <option key={v.id} value={v.id}>
                        #{v.id} · {v.make} {v.model} {v.trim} {v.year}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  Data e hora local ({Intl.DateTimeFormat().resolvedOptions().timeZone})
                  <input
                    type="datetime-local"
                    required
                    value={when}
                    onChange={(e) => {
                      setWhen(e.target.value)
                      setApproved(false)
                    }}
                  />
                </label>
              </fieldset>
              {preview && target && (
                <>
                  <p>{preview.caption}</p>
                  <div className="channel-photos">
                    {preview.photos.map((src, i) => (
                      <img src={src} alt={'Foto ' + (i + 1)} key={src} />
                    ))}
                  </div>
                  <label className="channel-consent">
                    <input
                      type="checkbox"
                      required
                      checked={approved}
                      onChange={(e) => setApproved(e.target.checked)}
                    />
                    Autorizo uma publicação em {names[target.provider]} · {target.label}, com estas
                    fotos e este texto. O Marketplace permanece separado.
                  </label>
                </>
              )}
              <button
                type="submit"
                disabled={busy || Boolean(preview && !approved)}
                className="primary"
              >
                {preview ? 'Autorizar e agendar' : 'Conferir prévia'}
              </button>
            </form>
          )}
        </>
      )}
      {error && <p role="alert">{error}</p>}
    </div>
  )
}
