# Página: Visão geral (`OverviewView`)

- **Grupo de navegação:** `PRINCIPAL` → `Visão geral`
- **Componente principal:** `src/Views.tsx` (`OverviewView`) + `src/OverviewPriorities.tsx`

## Objetivo operacional

Fornecer leitura executiva imediata do estoque, ritmo de publicação, pendências reais e atalhos para as filas críticas sem duplicação de indicadores.

## Hierarquia obrigatória

1. **Cabeçalho compacto:** Título `Visão geral`, ações secundárias (`Estoque`, `Abrir fila`) e CTA primário exclusivo para administradores (`Publicar veículos disponíveis agora` → `ImmediateCampaignModal`).
2. **Faixa de resumo de estoque (`.overview-inventory-summary`):** Valor estimado do estoque, progresso percentual publicado (`tabular-nums`) e distribuição resumida de status sem repetir os números já mostrados na grade KPI.
3. **Grade KPI (`.overview-stats`):** Máximo de 4–6 métricas distintas e complementares, cada uma acionável para sua página correspondente.
4. **Ações necessárias (`OverviewPriorities`):** Lista limpa de prioridades verificáveis (atenção, zero fotos, prontos, incidentes ativos) em linhas estruturadas sem caixas aninhadas excessivas.
5. **Estoque recente + Ações rápidas:** Tabela compacta (`44 px` por linha) com status badges semânticos compatíveis com tema escuro e claro, acompanhada de atalhos diretos para `Veículos`, `Publicações`, `Central de automação` e `Saúde do sistema`.
6. **Monitoramento e diagnósticos (`.overview-monitoring`):** Recolhido por padrão (`<details>`), montando `OperationalHealth`, `InterventionCenter` e `SchedulingInsights` apenas sob demanda.

## Pontos corrigidos no Design System 1.0 e 1.1

- Eliminar pílulas de status em cores pastel claras vazando na tabela `Estoque recente` no tema escuro.
- Reduzir ruído visual entre o banner de valor de estoque e a grade KPI, evitando duplicação de contadores.
- Substituir caixas de ícones claras por superfícies elevadas (`var(--af-surface-raised)`).
- **DS 1.1:** `.page-kicker` consome `var(--af-accent-text)` (nunca `--af-success`); `.overview-priority-item.tone-info` consome `var(--af-info-bg)` / `var(--af-info-border)` / `var(--af-info-fg)`; links/botões inline como `Ver todos` (`.module-head button`) consomem `var(--af-link)` / `var(--af-link-hover)` com contraste `>= 4.5:1` nos 11 temas.
