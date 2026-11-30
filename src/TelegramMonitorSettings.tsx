import { useEffect, useState } from 'react'
type Api = <T = Record<string, unknown>>(path: string, options?: RequestInit) => Promise<T>
const categories = [
  ['schedule', 'Agendamentos'],
  ['execution', 'Início de preenchimento'],
  ['published', 'Publicações confirmadas'],
  ['review', 'Revisão e conflitos'],
  ['recovery', 'Recuperações e alterações de perfil'],
  ['profiles', 'Conexão dos perfis'],
  ['limits', 'Limites diários'],
  ['expiry', 'Avisos de vencimento'],
  ['daily', 'Resumo diário às 21h30'],
] as const
export function TelegramMonitorSettings({ api }: { api: Api }) {
  const [selected, setSelected] = useState<string[]>([])
  const [ready, setReady] = useState(false)
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useState('')
  useEffect(() => {
    let active = true
    void api<{ categories: string[] }>('/alerts/telegram-monitor')
      .then((result) => {
        if (active) {
          setSelected(result.categories)
          setReady(true)
        }
      })
      .catch(() => {
        if (active) setMessage('Não foi possível carregar as notificações.')
      })
    return () => {
      active = false
    }
  }, [api])
  async function save() {
    setSaving(true)
    setMessage('')
    try {
      const result = await api<{ categories: string[] }>('/alerts/telegram-monitor', {
        method: 'PATCH',
        body: JSON.stringify({ categories: selected }),
      })
      setSelected(result.categories)
      setMessage('Preferências salvas.')
    } catch {
      setMessage('Não foi possível salvar.')
    } finally {
      setSaving(false)
    }
  }
  return (
    <div className="telegram-monitor-block">
      <p className="telegram-monitor-intro">
        Ative as categorias desejadas ({selected.length}/{categories.length} ativas). Usa o bot e o
        grupo salvos no banco desta empresa. Alertas críticos continuam independentes.
      </p>
      <div className="telegram-monitor-grid">
        {categories.map(([key, label]) => (
          <label className="toggle-label" key={key}>
            <span>{label}</span>
            <input
              type="checkbox"
              checked={selected.includes(key)}
              disabled={!ready || saving}
              onChange={(event) =>
                setSelected((old) =>
                  event.target.checked ? [...old, key] : old.filter((item) => item !== key),
                )
              }
            />
          </label>
        ))}
      </div>
      <div className="telegram-monitor-footer">
        <small>
          Horário de Brasília · resumo após 21h30 · sem reenvio automático de entregas incertas.
        </small>
        <div className="telegram-monitor-actions">
          <button
            type="button"
            className="secondary"
            disabled={!ready || saving}
            onClick={() => void save()}
          >
            Salvar notificações
          </button>
          {message && <small role="status">{message}</small>}
        </div>
      </div>
    </div>
  )
}
