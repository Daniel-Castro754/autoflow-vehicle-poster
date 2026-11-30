import { useEffect, useState } from 'react'
import { Database } from 'lucide-react'
import { CollapsibleSection, StatusBadge } from './ui'

type Api = <T = Record<string, unknown>>(path: string, options?: RequestInit) => Promise<T>
type Tool = {
  name: string
  description: string
  readOnly: boolean
  sources: string[]
  parameters: {
    required: string[]
    properties: Record<string, { type: string; description: string; enum?: string[] }>
  }
}

export function CommanderQueryCatalog({ api }: { api: Api }) {
  const [tools, setTools] = useState<Tool[]>([])
  const [error, setError] = useState('')
  useEffect(() => {
    let active = true
    void api<{ tools: Tool[] }>('/ai/query-tools')
      .then((r) => {
        if (active) setTools(r.tools)
      })
      .catch(() => {
        if (active) setError('Não foi possível carregar o catálogo.')
      })
    return () => {
      active = false
    }
  }, [api])
  return (
    <CollapsibleSection
      title="AI Commander — catálogo de consultas"
      subtitle="Consultas estruturadas somente leitura disponíveis para o agente (sem alterações no sistema)"
      icon={<Database size={16} />}
      meta={<StatusBadge tone="neutral">{tools.length} ferramentas</StatusBadge>}
    >
      {error && <p role="status">{error}</p>}
      <div
        className="ai-catalog-table-wrap"
        role="region"
        aria-label="Ferramentas de consulta"
        tabIndex={0}
      >
        <table>
          <thead>
            <tr>
              <th>Ferramenta</th>
              <th>Finalidade</th>
              <th>Parâmetros</th>
            </tr>
          </thead>
          <tbody>
            {tools.map((t) => (
              <tr key={t.name}>
                <td>
                  <code>{t.name}</code>
                </td>
                <td>{t.description}</td>
                <td>
                  {Object.keys(t.parameters.properties)
                    .map((k) => k + (t.parameters.required.includes(k) ? ' (obrigatório)' : ''))
                    .join(', ') || 'Nenhum'}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </CollapsibleSection>
  )
}
