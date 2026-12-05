# Página: Relatórios (`ReportsView`)

- **Grupo de navegação:** `GESTÃO` → `Relatórios`
- **Componente principal:** `src/Views.tsx` (`ReportsView`) + `src/management-metrics.ts` + `src/management-workspaces.css` + `src/ui/management.css`.

## Objetivo operacional

Apresentar desempenho consolidado do estoque e das publicações por período, vendedor e perfil executor, além do histórico de ocorrências operacionais e modo de impressão limpo.

## Hierarquia obrigatória

1. **Cabeçalho compacto:** Título `Relatórios`, alternador `Desempenho` / `Ocorrências` (`aria-pressed`), filtro de período e vendedor, botão de atualização e impressão.
2. **Faixa de contexto (`.report-context`):** Escopo real da amostra e alerta não-destrutivo em falhas parciais (`report-fetch-error`, `Promise.allSettled`).
3. **KPIs de desempenho:** Taxa de sucesso honesta via `formatRate(completed, reportJobTotal)` (`Sem dados` quando total = 0, nunca `0%` falso).
4. **Tabelas e quebras por vendedor / perfil (`DataTableWrap`):** Linhas de `44 px`, barras proporcionais sólidas sem gradientes, `tabular-nums` em totais e taxas.
5. **Impressão (`@media print`):** Preservar layout limpo de relatório sem menu lateral ou controles interativos (única exceção justificada de cores sólidas para papel branco/preto).

## Pontos corrigidos no Design System 1.1

- `.rich-kpis .kpi-icon` e `.ranking-avatar` agora herdam `var(--af-accent-muted)`, `var(--af-accent-border)` e `var(--af-accent-text)` (excluindo `.kpi-icon` da regra `.report-kpis span` muted), eliminando vazamentos verdes em temas não verdes.
- `Distribuição do estoque` (`.status-bars` em `src/Views.tsx`) recebeu `data-status` semântico para alinhar cada barra à cor operacional correspondente (`--af-info`, `--af-success`, `--af-muted`, `--af-danger`, `--af-chart-1`), mantendo coerência com `Visão geral` em todos os 11 temas.
