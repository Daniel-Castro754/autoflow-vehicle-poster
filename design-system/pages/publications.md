# Página: Publicações + Aba Campanhas (`PublicationsView` + `CampaignsCenterView`)

- **Grupo de navegação:** `PRINCIPAL` → `Publicações`
- **Aliases preservados:** `'Publicações'` (aba padrão), `'Central de Campanhas'` (ativa automaticamente a aba `campaigns`).
- **Componentes principais:** `src/Views.tsx` (`PublicationsView`) + `src/CampaignsCenterView.tsx` + `src/ListingExpiryPanel.tsx` + `src/ImmediateCampaignModal.tsx`.

## Objetivo operacional

Unificar em um único workspace operacional o acompanhamento de perfis executores, a fila/histórico de trabalhos, a validade de anúncios e a **Central de Campanhas** (disparo imediato, distribuição inteligente, ranking de grupos e bloqueios de rotação).

## Abas internas integradas

1. **Acompanhamento (`central`):** Estado ao vivo dos perfis executores, trabalhos ativos e atalhos rápidos (`Ver pendentes`, `Em revisão`, `Revisar erros`, `Todos os trabalhos`).
2. **Fila e histórico (`queue`):** Tabela paginada, ações em lote (pausar, retomar, reprocessar erros, agendar sequência, agendar com IA), reconciliação de conflitos e remoção pós-venda (24h Meta).
3. **Campanhas (`campaigns`):** `CampaignsCenterView` completo integrado sem perda de funcionalidade — KPIs de distribuição, disparo imediato, progresso por perfil, ranking de grupos, histórico de campanhas e pesos/estratégia de rotação.

## Pontos preservados e garantias do Design System 1.1

- Todas as proteções contra duplicidade (`confirmNoPublication`), os 5 `DrawerFocusGuard` de `Views.tsx`, os 3 `table-wrap` acessíveis e o alerta de ausência de perfis locais associados.
- **DS 1.1:** `.camp-tab--active` utiliza `var(--af-primary)` com `var(--af-primary-text)` (eliminando `#ffffff` hardcoded e tokens inexistentes como `--af-warning-fg` / `--af-surface-subtle`); `.automation-summary`, ícones de navegador (`.browser-icon`), miniaturas (`.mini-car`) e `ListingExpiryPanel` consomem apenas tokens `--af-*` em todos os 11 temas.
- A busca de fila (`.queue-search`) mantém superfície unificada (`--af-input-bg` no contêiner e `<input>` interno transparente).
