# AutoFlow Design System 1.0

Identidade visual permanente, compacta, profissional e orientada à operação diária de revendas de veículos no **AutoFlow Vehicle Poster**.

## Direção conceitual

| Referência   | Princípio adotado no AutoFlow                                                                             |
| ------------ | --------------------------------------------------------------------------------------------------------- |
| **Linear**   | Alta densidade útil, hierarquia tipográfica clara, superfícies planas e leitura rápida de listas/tabelas. |
| **Supabase** | Superfícies escuras profundas em grafite/azul-ardósia com acento verde esmeralda funcional.               |
| **Vercel**   | Simplicidade estrutural, bordas sutis de `1px`, contraste nítido e ausência de ruído decorativo.          |
| **Raycast**  | Navegação direta por teclado, menu de comandos (`Ctrl+K` / `⌘K`), atalhos previsíveis e menus compactos.  |

## Paleta oficial (fonte única: `design-system/tokens.json`)

### Tema escuro (referência primária)

| Papel               | Token CSS             | Hex       | Contraste principal                     |
| ------------------- | --------------------- | --------- | --------------------------------------- |
| Fundo global        | `--af-bg`             | `#0B1117` | Texto `#EEF4F8`: `17.10:1`              |
| Superfície primária | `--af-surface`        | `#121C24` | Texto `#EEF4F8`: `15.55:1`              |
| Superfície elevada  | `--af-surface-raised` | `#1A2832` | Texto `#EEF4F8`: `13.59:1`              |
| Bordas              | `--af-border`         | `#293740` | Divisão estrutural sutil (`1px`)        |
| Primária / Sucesso  | `--af-primary`        | `#10C98B` | Texto `#051A13`: `8.38:1`               |
| Informação          | `--af-info`           | `#3B82F6` | Badge `#93C5FD` em `#11253D`: `8.59:1`  |
| Atenção             | `--af-warning`        | `#F5B942` | Badge `#FCD374` em `#2F2410`: `10.65:1` |
| Erro / Risco        | `--af-danger`         | `#EF626C` | Badge `#FDA4AF` em `#35171D`: `8.60:1`  |

### Tema claro (paridade total)

- **Fundo:** `#F6F8FA` · **Superfície:** `#FFFFFF` · **Superfície suave:** `#EEF2F5` · **Bordas:** `#D8E1E8`
- **Texto:** `#0F1B24` (`17.46:1`) · **Texto secundário:** `#4E606E` (`6.52:1`)
- **Primária:** `#0B875B` com texto `#FFFFFF` (`4.53:1`, hover `#086F4A` `6.21:1`)
- **Semântica:** Informação `#2563EB`, Atenção `#B47209`, Erro `#C93842`

### Sistema de 10 temas oficiais (detalhes em [`design-system/THEMES.md`](design-system/THEMES.md))

Mantendo **AutoFlow Original** como identidade padrão, o usuário pode selecionar instantaneamente em **Configurações → Aparência** entre 10 paletas oficiais organizadas em 4 categorias:

- **Clássico:** AutoFlow Original (`autoflow-original`, padrão)
- **Tecnológicos e corporativos:** Tokyo Night (`tokyo-night`), Nord (`nord`), Dracula (`dracula`), Catppuccin Mocha (`catppuccin-mocha`)
- **Quentes e vibrantes:** Gruvbox Dark (`gruvbox-dark`), Ruby Racing (`ruby-racing`), Orange Ignite (`orange-ignite`), Hot Pink (`hot-pink`)
- **Claros:** Rosé Pine Dawn (`rose-pine-dawn`) + modo claro rápido auxiliar (`autoflow-light`)

Todas as paletas compartilham o mesmo conjunto de tokens semânticos (`--af-*`), preservam verde inequívoco para estados de sucesso nos temas vibrantes e passam em verificação automática WCAG AA (`>= 4.5:1`).

## Tipografia e métricas de interface

- **Fonte principal:** `Inter` com fallback nativo `-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif`.
- **Números tabulares:** `font-variant-numeric: tabular-nums` obrigatório em preços, quilometragem, contadores, percentuais e horários.
- **Escala tipográfica:** Títulos de página `24–28 px` (`clamp(24px, 1.8vw, 26px)`), texto padrão `13–14 px`, rótulos/metadados `11–12 px`.
- **Espaçamentos (escala fixa):** `4, 8, 12, 16, 24, 32 px`.
- **Dimensões estruturais:**
  - Menu lateral: `212 px` aberto (`200–220 px`), recolhível para `64 px`.
  - Cabeçalho global: `52 px` (`48–56 px`).
  - Botões desktop: `34 px` padrão / `32 px` compacto (`32–36 px`), preservando foco e acessibilidade.
  - Linhas de tabela: `44 px` (`40–48 px`).

## Restrições estéticas

- **Não usar** gradientes decorativos em fundos, botões, barras laterais ou telas de login.
- **Não usar** animações contínuas ou chamativas; respeitar `prefers-reduced-motion: reduce`.
- **Não aninhar** cards dentro de cards sem necessidade funcional real.
- **Não duplicar** o mesmo indicador em múltiplas faixas da mesma tela.

## Mapa da documentação

- [`design-system/MASTER.md`](design-system/MASTER.md) — Arquitetura, pipeline de tokens e governança.
- [`design-system/THEMES.md`](design-system/THEMES.md) — Catálogo oficial de 10 temas, tokens complementares e persistência.
- [`design-system/tokens.json`](design-system/tokens.json) — Fonte única de verdade.
- [`design-system/COMPONENTS.md`](design-system/COMPONENTS.md) — Catálogo de componentes e estados.
- [`design-system/LAYOUT.md`](design-system/LAYOUT.md) — Shell, navegação e responsividade.
- [`design-system/UX-RULES.md`](design-system/UX-RULES.md) — Regras de interação, acessibilidade e segurança visual.
- [`design-system/CHECKLIST.md`](design-system/CHECKLIST.md) — Verificação pré-PR.
- [`design-system/pages/`](design-system/pages/) — Especificação por tela.
- [`design-system/references/`](design-system/references/) — Auditoria inicial e matriz de ferramentas externas.
