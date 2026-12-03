# Auditoria Inicial do Frontend e Cascata CSS (Design System 1.0)

Data da auditoria: 02/12/2026 · Base: `origin/main` (`7aa6e4f`, pós-PR #245).

## 1. Inventário técnico

- **Stack preservada:** React `19.2.8`, TypeScript `6.0.3`, Vite `8.3.4`, `lucide-react` `1.31.0`, CSS semântico próprio (sem Tailwind e sem Next.js).
- **Biblioteca de primitivos existente:** `src/ui/index.tsx` (9 componentes canônicos: `PageHeader`, `KpiGrid`, `KpiCard`, `SectionCard`, `CollapsibleSection`, `StatusBadge`, `EmptyState`, `ProgressBar`, `DataTableWrap`), apoiada por `src/DrawerFocusGuard.tsx` e `src/HelpTip.tsx`.
- **Folhas CSS auditadas (20 arquivos, ~14.900 linhas totais):**

| Arquivo                          | Linhas | Vars CSS | Gradientes | `@keyframes` | `font-family` | Observação                                                                                         |
| -------------------------------- | -----: | -------: | ---------: | -----------: | ------------: | -------------------------------------------------------------------------------------------------- |
| `src/styles.css`                 |  5.841 |       24 |          6 |            3 |             1 | Base legada; importa `DM Sans`/`Manrope`, gradientes em login/badges, pílulas claras em dark mode. |
| `src/ui/primitives.css`          |  1.225 |       50 |          0 |            1 |             1 | Primitivos UI 2.0; duplicava variáveis de espaço, sidebar (`224px`) e badges.                      |
| `src/ui/management.css`          |    869 |        0 |          0 |            0 |             0 | Ajustes de gestão.                                                                                 |
| `src/central-autonomy.css`       |    859 |       30 |          0 |            0 |             0 | Painel Saúde/Autonomia; `--sa-*` alinháveis aos novos tokens escuros.                              |
| `src/operational-workspaces.css` |    694 |        0 |          0 |            0 |             0 | Workspaces operacionais (IA, Veículos, Publicações).                                               |
| `src/ui/groups-intelligence.css` |    680 |        0 |          2 |            0 |             0 | 2 gradientes decorativos em barras/destaques a remover no PR C.                                    |
| `src/management-workspaces.css`  |    671 |        0 |          0 |            0 |             0 | Relatórios, Configurações e Equipe.                                                                |
| `src/ui/operations.css`          |    634 |        0 |          0 |            0 |             0 | Refinamentos operacionais.                                                                         |
| `src/final-polish.css`           |    520 |        0 |          0 |            0 |             0 | Breakpoints, drawers e impressão.                                                                  |
| `src/design-system.css`          |    513 |       35 |          0 |            0 |             0 | Paleta anterior (`#0d1519` / `#172228` / `#25b98b`), substituída pela fonte única `tokens.json`.   |
| `src/ui/complementary.css`       |    417 |        0 |          2 |            0 |             0 | 2 gradientes decorativos na tela de Login a remover no PR D.                                       |
| `src/listing-expiry.css`         |    400 |        0 |          0 |            0 |             0 | Painel de validade de anúncios.                                                                    |
| `src/ui/campaigns.css`           |    363 |        0 |          0 |            0 |             0 | Central de Campanhas.                                                                              |
| `src/profile-capacity.css`       |    286 |        0 |          0 |            0 |             0 | Editor de limites operacionais por perfil.                                                         |
| `src/ui/automation.css`          |    255 |        0 |          0 |            0 |             0 | Central de automação/IA.                                                                           |
| `src/commander-settings.css`     |    186 |        0 |          0 |            0 |             0 | Configurações do Commander/Telegram.                                                               |
| `src/InterventionCenter.css`     |    185 |        0 |          0 |            0 |             0 | Central de intervenções.                                                                           |
| `src/zip-import.css`             |    123 |        0 |          0 |            0 |             0 | Modal de importação ZIP/pasta.                                                                     |
| `src/photo-curation.css`         |    112 |        0 |          0 |            0 |             0 | Curadoria de fotos.                                                                                |
| `src/listing-variants.css`       |     90 |        0 |          0 |            0 |             0 | Variantes de anúncio.                                                                              |

## 2. Problemas identificados na inspeção visual (screenshots baseline)

1. **Vazamento de cores claras no tema escuro:** Pílulas de status (`Pronto`, `Atenção`, `Rascunho`, `Publicado`) em `Visão geral` e `Veículos`, caixas de miniatura de veículo, avatares `AA` e checkboxes nativos apareciam claros/brancos sobre superfícies escuras.
2. **Duplicação de tokens em 3 folhas:** `design-system.css`, `ui/primitives.css` e `central-autonomy.css` declaravam paletas e escalas de forma separada, sem fonte única validada em JSON.
3. **Tipografia e dimensões divergentes da especificação 1.0:** Uso de `DM Sans`/`Manrope` em vez de `Inter`; sidebar em `224 px` (alvo `200–220 px`); botões em `40 px` em várias telas (alvo desktop `32–36 px`); escala de espaço sem `32 px`.
4. **Duplicação de indicadores e filtros:**
   - Em `Visão geral`, a barra superior de estoque repetia contadores de status e perfis online imediatamente acima dos 6 KPIs, e `Ações necessárias` criava cards aninhados redundantes.
   - Em `Veículos`, o `<select>` de status ao lado da busca duplicava exatamente os chips de filtro de status na linha acima.
5. **Fragmentação de navegação (10 itens na barra lateral):** `Central de Campanhas` e `Equipe e contas` competiam no nível principal com `Publicações` e `Configurações`.
6. **Gradientes decorativos residuais:** 10 ocorrências de `linear-gradient`/`radial-gradient` em `styles.css`, `ui/complementary.css` e `ui/groups-intelligence.css`.

## 3. Testes de interface existentes (preservados e mapeados)

- `tests/ui-foundation.mjs` — escopo do header, primitivos `src/ui/index.tsx`, shell global e contraste WCAG AA dos tokens `--af-*`.
- `tests/phase-six-design.mjs` — tokens base de `design-system.css` e componentes da `Visão geral`.
- `tests/phase-six-operational-ui.mjs` — fluxos de `AiCenterView`, `Vehicles` e `PublicationsView`.
- `tests/phase-six-management-ui.mjs` — `ReportsView`, `SettingsView` (6 seções + form unificado), `TeamView`, `ProfileCapacityEditor` e curadoria de grupos.
- `tests/phase-six-final-polish.mjs` — contagem de `DrawerFocusGuard` (`App: 1`, `Vehicles: 4`, `Views: 5`), `table-wrap` (`Views: 3`, `Vehicles: 1`), menu mobile, impressão e contraste.
- `tests/readiness-buttons-design.mjs` — ordem das 8 seções de `Saúde do sistema`, polling, confirmações de backup e contraste `--sa-*`.
- `tests/request-storm-regression.mjs` — prevenção de loops de requisições em `App.tsx` e `Vehicles.tsx`.
