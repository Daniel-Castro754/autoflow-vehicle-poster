# AutoFlow Design System 1.1

Identidade visual permanente, compacta, profissional e orientada à operação diária de revendas de veículos no **AutoFlow Vehicle Poster**, com cobertura integral nas 10 paletas oficiais e no modo claro auxiliar.

## Direção conceitual

| Referência   | Princípio adotado no AutoFlow                                                                             |
| ------------ | --------------------------------------------------------------------------------------------------------- |
| **Linear**   | Alta densidade útil, hierarquia tipográfica clara, superfícies planas e leitura rápida de listas/tabelas. |
| **Supabase** | Superfícies escuras profundas em grafite/azul-ardósia com acento verde esmeralda funcional.               |
| **Vercel**   | Simplicidade estrutural, bordas sutis de `1px`, contraste nítido e ausência de ruído decorativo.          |
| **Raycast**  | Navegação direta por teclado, menu de comandos (`Ctrl+K` / `⌘K`), atalhos previsíveis e menus compactos.  |
| **Radix**    | Separação rigorosa entre superfícies neutras, identidade acessível (`accentText`) e semântica de status.  |

## Arquitetura das 4 categorias de tokens (fonte única: `design-system/tokens.json`)

1. **Identidade visual:** `--af-primary`, `--af-primary-hover`, `--af-primary-active`, `--af-primary-text`, `--af-accent-text`, `--af-accent-muted`, `--af-accent-border`, `--af-link`, `--af-link-hover`, `--af-sidebar-accent`, `--af-sidebar-accent-text`.
2. **Superfícies estruturais:** `--af-bg`, `--af-surface`, `--af-surface-raised`, `--af-surface-muted`, `--af-border`, `--af-border-strong`.
3. **Legibilidade e interação:** `--af-text`, `--af-muted`, `--af-text-disabled`, `--af-input-bg`, `--af-input-border`, `--af-input-disabled-bg`, `--af-focus`, `--af-selection-bg/fg`, `--af-tooltip-bg/fg`, `--af-menu-bg`, `--af-overlay-bg`, `--af-shadow`.
4. **Estados operacionais e gráficos:** `--af-success`, `--af-info`, `--af-warning`, `--af-danger`, pares `--af-{ok|info|warn|danger|neutral}-{bg|border|fg}` e séries `--af-chart-1..4`.

## Paleta padrão — AutoFlow Original (`autoflow-original`)

| Papel                   | Token CSS             | Hex       | Contraste verificado                    |
| ----------------------- | --------------------- | --------- | --------------------------------------- |
| Fundo global            | `--af-bg`             | `#0B1117` | Texto `#F1F5F9`: `17.36:1`              |
| Superfície primária     | `--af-surface`        | `#121C24` | Texto `#F1F5F9`: `15.79:1`              |
| Superfície elevada      | `--af-surface-raised` | `#1A2832` | Texto `#F1F5F9`: `13.80:1`              |
| Bordas                  | `--af-border`         | `#293740` | Divisão estrutural sutil (`1px`)        |
| Primária                | `--af-primary`        | `#10C98B` | Texto `#051A13`: `8.38:1`               |
| Identidade textual/link | `--af-accent-text`    | `#2ADAA0` | Sobre `#1A2832` (`elevated`): `8.03:1`  |
| Sucesso operacional     | `--af-success`        | `#10C98B` | Badge `#6EE7B7` em `#0D2921`: `11.15:1` |
| Informação              | `--af-info`           | `#3B82F6` | Badge `#93C5FD` em `#11253D`: `8.59:1`  |
| Atenção                 | `--af-warning`        | `#F5B942` | Badge `#FCD374` em `#2F2410`: `10.65:1` |
| Erro / Risco            | `--af-danger`         | `#EF626C` | Badge `#FDA4AF` em `#35171D`: `8.60:1`  |

### Modo claro auxiliar (`autoflow-light`)

- **Fundo:** `#F6F8FA` · **Superfície:** `#FFFFFF` · **Superfície suave:** `#EEF2F5` · **Bordas:** `#D8E1E8`
- **Texto:** `#0F1B24` (`17.46:1`) · **Texto secundário:** `#4E606E` (`6.52:1`)
- **Primária:** `#0B875B` com texto `#FFFFFF` (`4.53:1`, hover `#086F4A` `6.21:1`)
- **Identidade textual/link:** `--af-accent-text` / `--af-link` `#08704B` (`>= 5.36:1` em todas as superfícies)
- **Foco acessível:** `--af-focus` `#0B875B` (`4.57:1` em `#FFFFFF`)

### Sistema de 10 temas oficiais (detalhes em [`design-system/THEMES.md`](design-system/THEMES.md))

Mantendo **AutoFlow Original** como identidade padrão, o usuário seleciona instantaneamente em **Configurações → Aparência** entre 10 paletas oficiais organizadas em 4 categorias:

- **Clássico:** AutoFlow Original (`autoflow-original`, padrão)
- **Tecnológicos e corporativos:** Tokyo Night (`tokyo-night`), Nord (`nord`), Dracula (`dracula`), Catppuccin Mocha (`catppuccin-mocha`)
- **Quentes e vibrantes:** Gruvbox Dark (`gruvbox-dark`), Ruby Racing (`ruby-racing`), Orange Ignite (`orange-ignite`), Hot Pink (`hot-pink`)
- **Claros:** Rosé Pine Dawn (`rose-pine-dawn`) + modo claro rápido auxiliar (`autoflow-light`)

Todas as paletas são validadas em **88 combinações reais (`8 páginas × 10 temas + modo claro`)** via Playwright com verificação de estilos computados e contraste WCAG AA (`>= 4.5:1` texto, `>= 3:1` foco e gráficos).

## Tipografia local e métricas de interface

- **Fonte principal local:** `Inter` empacotada localmente via `@fontsource/inter` (subconjunto `latin`, pesos `400`, `500`, `600`, `700`, licença SIL OFL 1.1), sem dependência externa de Google Fonts — garantindo fidelidade offline e determinismo visual no CI.
- **Proibição de fontes legadas:** `Manrope`, `DM Sans` e fallbacks serifados foram eliminados e são bloqueados por `npm run audit:colors`.
- **Números tabulares:** `font-variant-numeric: tabular-nums` obrigatório em preços, quilometragem, contadores, percentuais e horários.
- **Escala tipográfica:** Títulos de página `24–28 px`, texto padrão `13–14 px`, rótulos/metadados `11–12 px`.
- **Espaçamentos (escala fixa):** `4, 8, 12, 16, 24, 32 px`.
- **Dimensões estruturais:** Menu lateral `212 px` aberto (`64 px` recolhido), cabeçalho global `52 px`, botões desktop `34 px` / `32 px`, linhas de tabela `44 px`.

## Restrições estéticas

- **Não usar** gradientes decorativos em fundos, botões, barras laterais ou telas de login (exceção técnica: `conic-gradient` funcional do anel de cobertura de fotos).
- **Não usar** `--af-success` em elementos decorativos (títulos auxiliares, ícones de KPIs neutros, avatares ou abas ativas).
- **Não usar** animações contínuas ou chamativas; respeitar `prefers-reduced-motion: reduce`.
- **Não aninhar** cards dentro de cards sem necessidade funcional real.

## Mapa da documentação

- [`design-system/MASTER.md`](design-system/MASTER.md) — Arquitetura, pipeline de tokens, auditoria de cores e governança.
- [`design-system/THEMES.md`](design-system/THEMES.md) — Catálogo oficial de 10 temas + modo claro, tokens complementares e persistência.
- [`design-system/tokens.json`](design-system/tokens.json) — Fonte única de verdade (`v1.1.0`).
- [`design-system/COMPONENTS.md`](design-system/COMPONENTS.md) — Catálogo de componentes, controles e estados.
- [`design-system/LAYOUT.md`](design-system/LAYOUT.md) — Shell, navegação e responsividade.
- [`design-system/UX-RULES.md`](design-system/UX-RULES.md) — Regras de interação, acessibilidade e segurança visual.
- [`design-system/CHECKLIST.md`](design-system/CHECKLIST.md) — Verificação pré-PR.
- [`design-system/pages/`](design-system/pages/) — Especificação por tela.
- [`design-system/references/`](design-system/references/) — Auditoria inicial e matriz de ferramentas externas.
