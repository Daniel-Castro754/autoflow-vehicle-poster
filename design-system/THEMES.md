# Sistema de Múltiplos Temas — AutoFlow Design System 1.0

O **AutoFlow Vehicle Poster** oferece um sistema centralizado, persistente e acessível com **10 paletas oficiais** (além do modo claro auxiliar `autoflow-light` para alternância rápida no cabeçalho), todas derivadas da fonte única de verdade [`design-system/tokens.json`](tokens.json).

## 1. Arquitetura e fluxo de geração

```text
design-system/tokens.json  (10 paletas oficiais + autoflow-light + 35 tokens complementares)
        │
        ▼  npm run tokens:build  (scripts/generate-tokens.mjs)
        ├── src/ui/themes.css           (:root[data-theme="<id>"] + cobertura global de tokens)
        ├── src/tokens.generated.css    (tokens-base e escalas de tipografia/espaçamento)
        └── src/design-system.css       (bloco @generated-tokens sincronizado)

Runtime React + Zero-FOUC:
  index.html                 (script síncrono inline aplica data-theme + .theme-dark antes do 1º paint)
  src/ui/themes.ts           (catálogo tipado, categorias, resolução segura e fallback de preferência inválida)
  src/ui/theme-provider.tsx  (ThemeProvider + useTheme() com persistência em localStorage)
  src/ui/ThemeSelector.tsx   (galeria de 10 temas em Configurações > Aparência + Restaurar padrão)
```

## 2. Catálogo das 10 paletas oficiais

| #   | ID (`data-theme`)   | Nome                             | Categoria                   | Modo  | Fundo     | Superfície | Elevada   | Borda     | Primária  | Sucesso   | Texto primário |
| --- | ------------------- | -------------------------------- | --------------------------- | ----- | --------- | ---------- | --------- | --------- | --------- | --------- | -------------- |
| 01  | `autoflow-original` | **AutoFlow Original** _(padrão)_ | Clássico                    | Dark  | `#0B1117` | `#121C24`  | `#1A2832` | `#293740` | `#10C98B` | `#10C98B` | `#F1F5F9`      |
| 02  | `tokyo-night`       | **Tokyo Night**                  | Tecnológicos e corporativos | Dark  | `#1A1B26` | `#24283B`  | `#292E42` | `#414868` | `#7AA2F7` | `#9ECE6A` | `#C0CAF5`      |
| 03  | `nord`              | **Nord**                         | Tecnológicos e corporativos | Dark  | `#2E3440` | `#3B4252`  | `#434C5E` | `#4C566A` | `#88C0D0` | `#A3BE8C` | `#ECEFF4`      |
| 04  | `dracula`           | **Dracula**                      | Tecnológicos e corporativos | Dark  | `#282A36` | `#343746`  | `#3E4154` | `#44475A` | `#BD93F9` | `#50FA7B` | `#F8F8F2`      |
| 05  | `catppuccin-mocha`  | **Catppuccin Mocha**             | Tecnológicos e corporativos | Dark  | `#1E1E2E` | `#242437`  | `#313244` | `#45475A` | `#CBA6F7` | `#A6E3A1` | `#CDD6F4`      |
| 06  | `gruvbox-dark`      | **Gruvbox Dark**                 | Quentes e vibrantes         | Dark  | `#282828` | `#32302F`  | `#3C3836` | `#504945` | `#FABD2F` | `#B8BB26` | `#EBDBB2`      |
| 07  | `rose-pine-dawn`    | **Rosé Pine Dawn**               | Claros                      | Light | `#FAF4ED` | `#FFFAF3`  | `#F2E9E1` | `#DFDAD9` | `#286983` | `#3B7A62` | `#575279`      |
| 08  | `ruby-racing`       | **Ruby Racing**                  | Quentes e vibrantes         | Dark  | `#120E10` | `#1A1417`  | `#241C20` | `#3B2D33` | `#E5484D` | `#46D19A` | `#F8EFF1`      |
| 09  | `orange-ignite`     | **Orange Ignite**                | Quentes e vibrantes         | Dark  | `#14100D` | `#1E1712`  | `#292019` | `#423328` | `#F76B15` | `#46D19A` | `#FAF3EC`      |
| 10  | `hot-pink`          | **Hot Pink**                     | Quentes e vibrantes         | Dark  | `#140E14` | `#1E151E`  | `#291C29` | `#422D42` | `#D6409F` | `#46D19A` | `#FAF0F8`      |

> **Modo claro rápido (`autoflow-light`):** Preservado como fallback coerente quando o usuário clica no alternador rápido Claro/Escuro do cabeçalho a partir de um tema escuro; ao retornar ao modo escuro, o `ThemeProvider` restaura automaticamente o último tema escuro selecionado.

## 3. Regras de contraste WCAG AA e separação semântica

Todas as 10 paletas (mais `autoflow-light`) são auditadas matematicamente por `npm run test:themes` e `npm run test:design-tokens` com exigência mínima de **4.5:1 (WCAG AA)**:

- **Textos:** `text` e `muted` sobre `bg`, `surface` e `surfaceRaised`.
- **Botões primários:** `primaryText` sobre `primary` e `primaryHover`.
  - Nos temas `ruby-racing` (`#E5484D`) e `hot-pink` (`#D6409F`), texto branco puro ficaria abaixo de `4.5:1` (`3.91:1` e `4.12:1`). Adotou-se texto escuro de alto contraste (`#0E0809` -> `5.04:1` e `#0F060D` -> `4.86:1`), preservando exatamente o hex oficial do acento primário.
  - No tema `rose-pine-dawn`, `muted` foi calibrado para `#645F80` (`5.78:1` em `#FFFAF3` e `5.01:1` em `#F2E9E1`) para cumprir WCAG AA em todas as superfícies claras.
- **Separação semântica em temas vibrantes (`ruby-racing`, `orange-ignite`, `hot-pink`):**
  - Estados de **sucesso** (`--af-success`, `--af-ok-bg/border/fg`) utilizam sempre verde inequívoco (`#46D19A` / `#6EE7B7` sobre `#0E2D22`), distinto do acento primário vermelho/laranja/rosa.
  - Estados de **atenção** (âmbar), **erro** (vermelho/coral de erro distinto ou sinalizado com ícone + borda dedicada) e **informação** (azul/ciano) permanecem independentes da cor primária.
- **Badges, sidebar, tooltips e seleção:** todos os 5 badges (`ok`, `info`, `warn`, `danger`, `neutral`), textos da sidebar, `tooltipBg/Fg` e `selectionBg/Fg` atingem `>= 4.5:1`.

## 4. Tokens complementares obrigatórios por tema

Cada paleta em `design-system/tokens.json` define o conjunto completo de tokens semânticos complementares:

- **Superfícies e texto:** `--af-bg`, `--af-surface`, `--af-surface-raised`, `--af-surface-muted`, `--af-border`, `--af-border-strong`, `--af-text`, `--af-muted`, `--af-text-disabled`.
- **Ação primária e interação:** `--af-primary`, `--af-primary-hover`, `--af-primary-active`, `--af-primary-text`, `--af-focus`, `--af-selection-bg`, `--af-selection-fg`.
- **Semântica e gráficos:** `--af-success`, `--af-info`, `--af-warning`, `--af-danger`, `--af-chart-1..4`, além dos pares `--af-{ok|info|warn|danger|neutral}-{bg|border|fg}` e mapeamento `--sa-*`.
- **Controles e camadas:** `--af-input-bg`, `--af-input-border`, `--af-input-disabled-bg`, `--af-tooltip-bg`, `--af-tooltip-fg`, `--af-menu-bg`, `--af-scrollbar-thumb`, `--af-scrollbar-track`, `--af-overlay-bg`, `--af-shadow`, `--af-skeleton-bg`, `--af-skeleton-shimmer`.
- **Sidebar:** `--af-sidebar-bg`, `--af-sidebar-surface`, `--af-sidebar-border`, `--af-sidebar-text`, `--af-sidebar-muted`, `--af-sidebar-hover`, `--af-sidebar-active-bg`, `--af-sidebar-active-text`, `--af-sidebar-accent`.

## 5. Persistência, fallback seguro e zero-FOUC

1. **Chaves de armazenamento (`localStorage`):**
   - `autoflow_theme_id`: ID da paleta ativa (ex.: `tokyo-night`, `rose-pine-dawn`, `autoflow-original`).
   - `autoflow_last_dark_theme`: último tema escuro usado (para restaurar ao voltar do modo claro).
   - `autoflow_last_light_theme`: último tema claro usado (para alternância coerente claro/escuro).
   - `autoflow_theme`: mantida sincronizada (`'dark'` ou `'light'`) para retrocompatibilidade.
2. **Fallback resiliente:** Se `autoflow_theme_id` estiver ausente, corrompido ou contiver um identificador inexistente, `resolveStoredTheme()` recua silenciosamente para `autoflow-original` sem quebrar a interface.
3. **Zero-FOUC:** Um pequeno script síncrono no `<head>` de `index.html` lê `localStorage` antes do carregamento do bundle React, aplicando `data-theme` e `.theme-dark` em `document.documentElement` e evitando flash branco na inicialização.

## 6. Como adicionar um novo tema sem quebrar o sistema

1. Adicione a nova entrada no array `themes` em [`design-system/tokens.json`](tokens.json) contendo todos os tokens obrigatórios (base, sidebar, controles complementares e os 5 badges).
2. Registre os metadados de exibição (nome, categoria, descrição, swatches) em [`src/ui/themes.ts`](../src/ui/themes.ts) e adicione o ID na lista de validação do script inline em [`index.html`](../index.html).
3. Execute `npm run tokens:build` para regerar `src/ui/themes.css`.
4. Execute `npm run tokens:check`, `npm run test:design-tokens`, `npm run test:themes` e `npm run test:e2e` para comprovar contraste WCAG AA e compatibilidade visual em todas as telas.
5. **Nunca** adicione cores hexadecimais hardcoded em componentes de páginas — consuma exclusivamente variáveis `--af-*`.
