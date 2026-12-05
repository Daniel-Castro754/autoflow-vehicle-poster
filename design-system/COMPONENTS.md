# Catálogo de Componentes — AutoFlow Design System 1.1

Todos os componentes de interface devem reutilizar os primitivos canônicos de [`src/ui/index.tsx`](../src/ui/index.tsx) e as classes semânticas de [`src/ui/primitives.css`](../src/ui/primitives.css). Nunca crie componentes concorrentes nem introduza cores fixas.

## 1. Primitivos de layout e estrutura (`src/ui/index.tsx`)

| Componente           | Uso obrigatório                                                                            | Regras de densidade e estilo                                                                                                                |
| -------------------- | ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `PageHeader`         | Cabeçalho de topo de cada tela (`kicker`, `title`, `subtitle`, `meta`, `actions`)          | Título `24–28 px`, subtítulo opcional em 1 linha (`13–14 px`), no máximo 1 CTA primário à direita.                                          |
| `KpiGrid`            | Grade de indicadores (`columns: 3 \| 4 \| 5 \| 6`, `ariaLabel`)                            | Gap de `12 px` (`--af-space-3`), colapsa responsivamente para 3/2/1 colunas. Evite repetir métricas já presentes em outro bloco da tela.    |
| `KpiCard`            | Cartão compacto de métrica (`label`, `value`, `sub`, `tone`, `icon`, `onClick/href`)       | Padding `12–16 px`, números em `tabular-nums`, borda de `1 px var(--af-border)`, sem gradientes.                                            |
| `SectionCard`        | Contêiner de seção operacional ou administrativa (`title`, `subtitle`, `badge`, `actions`) | Fundo `var(--af-surface)`, borda `1 px var(--af-border)`, raio `var(--af-radius)`. **Evite aninhar `SectionCard` dentro de `SectionCard`.** |
| `CollapsibleSection` | Conteúdo secundário ou técnico recolhível (`<details>`)                                    | Usado para diagnósticos, histórico técnico e painéis avançados fora do foco primário.                                                       |
| `DataTableWrap`      | Envoltório rolável e focável por teclado para tabelas (`role="region"`, `tabIndex={0}`)    | Linhas entre `40–48 px` (`--af-table-row-h: 44px`), cabeçalho fixo com fundo `var(--af-surface-muted)`.                                     |

## 2. Feedback, status e indicadores

| Componente    | Uso obrigatório                                                                    | Regras de contraste e acessibilidade                                                                                                                      |
| ------------- | ---------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `StatusBadge` | Etiquetas de status (`tone: 'ok' \| 'info' \| 'warning' \| 'danger' \| 'neutral'`) | Utiliza estritamente `--af-{kind}-bg/border/fg` tanto no tema claro quanto no escuro (`>= 4.5:1`). Nunca usar pílulas pastel claras sobre fundos escuros. |
| `EmptyState`  | Estados `empty`, `filtered`, `error` e `loading`                                   | `role="alert"` para erros e `role="status"` para demais estados; sempre oferecer ação de recuperação quando aplicável.                                    |
| `ProgressBar` | Progresso mensurável (`value`, `max`, `tone`, `label`, `showText`)                 | Atributos ARIA completos (`role="progressbar"`, `aria-valuenow/min/max`).                                                                                 |

## 3. Controles interativos e acessibilidade

- **Botões (`.primary`, `.secondary`, `.af-btn`, `.readiness-button--*`):**
  - Altura desktop: `34 px` padrão / `32 px` compacto (`32–36 px`), `font-size: 13px`, `font-weight: 600`, raio `var(--af-radius-sm)`.
  - Apenas **1 botão `.primary`** por cabeçalho de página ou modal, sempre combinando `var(--af-primary)` com `var(--af-primary-text)` (nunca `#ffffff` fixo).
  - Estado `:disabled` explícito (`opacity: 0.55`, `cursor: not-allowed`) e `:focus-visible` com anel `2–3 px var(--af-focus)`.
- **Abas e filtros ativos (`.af-area-tabs`, `.ai-hub-tabs`, `.gi-window-tabs`, `.camp-tab--active`):**
  - Abas selecionadas consomem `var(--af-accent-muted)` + `var(--af-accent-border)` + `var(--af-accent-text)` (ou `var(--af-primary)` + `var(--af-primary-text)` em abas de janela compactas). Nunca usar `--af-ok-*` (verde) nem `#ffffff` fixo sobre `--af-primary`.
- **Campos, filtros e pesquisa (`input`, `select`, `textarea`, `.search`, `.queue-search`, `.gi-search-input`):**
  - Altura `34–36 px`, borda `1 px var(--af-input-border)`, fundo `var(--af-input-bg)`, `color-scheme` nativo coerente com o tema e foco nítido (`var(--af-focus)`).
  - Campos compostos de busca com ícone interno devem aplicar `var(--af-input-bg)` no contêiner e `background-color: transparent` no `<input>` interno, formando uma única superfície visual sem retângulos aninhados.
  - Não duplicar filtros equivalentes (ex.: tabs de status + dropdown idêntico na mesma barra).
- **Ícones decorativos e títulos auxiliares (`.page-kicker`, `.eyebrow`, `.kpi-icon`, `.ranking-avatar`, `.settings-icon`, `.af-account-avatar`):**
  - Títulos auxiliares consomem exclusivamente `var(--af-accent-text)` (`>= 4.5:1` em todas as superfícies) e caixas decorativas consomem `var(--af-accent-muted)` + `var(--af-accent-border)` + `var(--af-accent-text)`. Nunca usar `--af-success` como cor decorativa.
- **Modais e painéis laterais (`DrawerFocusGuard`):**
  - Todo drawer/modal dinâmico deve montar `<DrawerFocusGuard label="..." onClose={...} />`, garantindo `role="dialog"`, `aria-modal="true"`, trap de `Tab`/`Shift+Tab`, fechamento por `Escape` e restauração de foco ao gatilho.
- **Ajuda contextual (`HelpTip` e `FieldLabel`):**
  - Preferir dicas curtas sob demanda via `HelpTip` em vez de parágrafos corridos permanentes sobre formulários.
- **Paleta de comandos (`CommandPalette`, introduzida no PR B):**
  - Acionada por `Ctrl+K` / `⌘K` ou pelo botão discreto na barra superior; permite saltar entre as 8 páginas, abrir subáreas (`Campanhas`, `Equipe e contas`) e alternar tema/sidebar pelo teclado.
- **Sistema de temas (`ThemeProvider`, `useTheme`, `ThemeSelector`, introduzidos no PR D):**
  - Catálogo centralizado em [`src/ui/themes.ts`](../src/ui/themes.ts), contexto global em [`src/ui/theme-provider.tsx`](../src/ui/theme-provider.tsx) e seletor categorizado em [`src/ui/ThemeSelector.tsx`](../src/ui/ThemeSelector.tsx) dentro de `Configurações → Aparência`, com miniaturas ao vivo, swatches, badge `Ativo`, aplicação instantânea e botão `Restaurar padrão`. Todo novo componente deve consumir exclusivamente tokens `--af-*` para compatibilidade automática com os 10 temas.
