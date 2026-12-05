# Página: Saúde do sistema (`ReadinessDashboard` + `CentralAutonomyPanel`)

- **Grupo de navegação:** `AUTOMAÇÃO` → `Saúde do sistema` _(visível e acessível somente para `admin`)_
- **Aliases preservados:** `'Saúde do sistema'`, `'Saúde e autonomia'`.
- **Componentes principais:** `src/ReadinessDashboard.tsx`, `src/CentralAutonomyPanel.tsx`, `src/central-autonomy-view-model.ts`, `src/central-autonomy.css`.

## Objetivo operacional

Exibir em painel compacto e orientado à decisão o estado da autonomia centralizada (protocolo 3), controle por perfil executor, prontidão operacional, backups verificados com teste de restauração isolada e assistente de correção guiada.

## Ordem estrutural obrigatória (preservada por `tests/readiness-buttons-design.mjs`)

1. Cabeçalho (`sa-header`) com status geral e atualização.
2. `CentralAutonomyPanel`:
   - Indicadores operacionais
   - Controle central (com `expectedRevision`, ativação, pausa global, retomada voluntária)
   - Perfis executores (seleção em lote, modo, despacho manual, estado de sincronização)
   - Pendências prioritárias
   - `{children}`: Integrações, segurança e recuperação (backups + `TESTAR_RESTAURACAO_ISOLADA`) e Assistente de correção guiada
   - Histórico e detalhes técnicos (recolhível)

## Pontos corrigidos no Design System 1.0 e 1.1

- **DS 1.1:** Eliminados todos os overrides hardcoded escuros/esverdeados (`#18241f`, `#0e1714`, `#177758`, `#238762`, `#ffffff`) de `.readiness-panel`, `.readiness-button--primary`, `.readiness-card`, `.health-*` e `src/central-autonomy.css`.
- Todos os aliases locais (`--readiness-*`, `--sa-*`, `--health-*`) agora apontam diretamente para tokens semânticos `--af-*`, garantindo fidelidade total aos 10 temas oficiais e ao modo claro auxiliar (`autoflow-light`) com contraste WCAG AA (`>= 4.5:1`) em todos os cards, botões, indicadores e badges, preservando intacto todo o ciclo de polling e proteções de `expectedRevision`.
