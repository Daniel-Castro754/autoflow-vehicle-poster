# Sistema de Múltiplos Temas — AutoFlow Design System 1.1

O **AutoFlow Vehicle Poster** oferece um sistema centralizado, persistente e acessível com **10 paletas oficiais** mais o modo claro auxiliar (`autoflow-light`), integralmente sincronizados a partir da fonte única de verdade [`design-system/tokens.json`](tokens.json) (`v1.1.0`).

## 1. Arquitetura e fluxo de geração

```text
design-system/tokens.json  (10 paletas oficiais + autoflow-light + 45 tokens por paleta)
        │
        ▼  npm run tokens:build  (scripts/generate-tokens.mjs)
        ├── src/ui/themes.css           (:root[data-theme="<id>"], color-scheme e cobertura global)
        ├── src/tokens.generated.css    (tokens-base e escalas de tipografia/espaçamento)
        ├── src/design-system.css       (bloco @generated-tokens sincronizado)
        ├── src/ui/primitives.css       (bloco @generated-tokens de badges sincronizado)
        └── index.html                  (bloco @generated-themes zero-FOUC sincronizado)

Runtime React + Zero-FOUC:
  index.html                 (script síncrono inline aplica data-theme + .theme-dark antes do 1º paint)
  src/ui/themes.ts           (catálogo tipado, categorias, resolução segura e fallback)
  src/ui/theme-provider.tsx  (ThemeProvider + useTheme() com persistência em localStorage)
  src/ui/ThemeSelector.tsx   (galeria de 10 temas em Configurações > Aparência + Restaurar padrão)
```

## 2. Catálogo exato das 10 paletas oficiais + modo claro auxiliar

Todos os valores abaixo correspondem exatamente a [`design-system/tokens.json`](tokens.json) (`v1.1.0`):

| #   | ID (`data-theme`)   | Nome                             | Categoria                   | Modo  | Fundo     | Superfície | Elevada   | Borda     | Primária  | Destaque (`accentText`) | Sucesso   | Texto     |
| --- | ------------------- | -------------------------------- | --------------------------- | ----- | --------- | ---------- | --------- | --------- | --------- | ----------------------- | --------- | --------- |
| 01  | `autoflow-original` | **AutoFlow Original** _(padrão)_ | Clássico                    | Dark  | `#0B1117` | `#121C24`  | `#1A2832` | `#293740` | `#10C98B` | `#2ADAA0`               | `#10C98B` | `#F1F5F9` |
| 02  | `tokyo-night`       | **Tokyo Night**                  | Tecnológicos e corporativos | Dark  | `#1A1B26` | `#24283B`  | `#292E42` | `#414868` | `#7AA2F7` | `#8CB4FF`               | `#9ECE6A` | `#C0CAF5` |
| 03  | `nord`              | **Nord**                         | Tecnológicos e corporativos | Dark  | `#2E3440` | `#3B4252`  | `#434C5E` | `#4C566A` | `#88C0D0` | `#9BD2E0`               | `#A3BE8C` | `#ECEFF4` |
| 04  | `dracula`           | **Dracula**                      | Tecnológicos e corporativos | Dark  | `#282A36` | `#343746`  | `#44475A` | `#4D5167` | `#BD93F9` | `#D2B3FF`               | `#50FA7B` | `#F8F8F2` |
| 05  | `catppuccin-mocha`  | **Catppuccin Mocha**             | Tecnológicos e corporativos | Dark  | `#1E1E2E` | `#181825`  | `#313244` | `#45475A` | `#CBA6F7` | `#D7B9FB`               | `#A6E3A1` | `#CDD6F4` |
| 06  | `gruvbox-dark`      | **Gruvbox Dark**                 | Quentes e vibrantes         | Dark  | `#1D2021` | `#282828`  | `#32302F` | `#504945` | `#FABD2F` | `#FABD2F`               | `#B8BB26` | `#EBDBB2` |
| 07  | `ruby-racing`       | **Ruby Racing**                  | Quentes e vibrantes         | Dark  | `#121113` | `#1A191B`  | `#232225` | `#3B282C` | `#E5484D` | `#FF7B80`               | `#46D19A` | `#F8EFF1` |
| 08  | `orange-ignite`     | **Orange Ignite**                | Quentes e vibrantes         | Dark  | `#141210` | `#1C1A18`  | `#262320` | `#3F3228` | `#F76B15` | `#FF9248`               | `#46D19A` | `#FAF3EC` |
| 09  | `hot-pink`          | **Hot Pink**                     | Quentes e vibrantes         | Dark  | `#171117` | `#211821`  | `#2D202D` | `#4A2D46` | `#D6409F` | `#FA79CA`               | `#46D19A` | `#FAF0F8` |
| 10  | `rose-pine-dawn`    | **Rosé Pine Dawn**               | Claros                      | Light | `#FAF4ED` | `#FFFAF3`  | `#F2E9E1` | `#DFDAD9` | `#286983` | `#235E76`               | `#286983` | `#575279` |
| —   | `autoflow-light`    | **AutoFlow Claro** _(auxiliar)_  | Claro rápido                | Light | `#F6F8FA` | `#FFFFFF`  | `#FFFFFF` | `#D8E1E8` | `#0B875B` | `#08704B`               | `#0A7A53` | `#0F1B24` |

## 3. Regras de contraste WCAG AA e separação semântica (Design System 1.1)

Todas as 11 paletas passam em auditoria matemática automática (`npm run test:themes`) e em auditoria de estilos computados ao vivo nas **88 combinações (`tests/visual/theme-matrix.spec.ts`)**:

- **Identidade textual acessível (`--af-accent-text`, `--af-link`, `--af-link-hover`):**
  - Em `ruby-racing` (`#E5484D`) e `hot-pink` (`#D6409F`), a cor primária sobre `surface`/`elevated` ficava abaixo de `4.5:1` (`4.48:1` / `4.04:1` e `4.18:1` / `3.76:1`); o mesmo ocorria em `nord` (`4.31:1` em `elevated`), `dracula` (`3.79:1` em `elevated`) e `autoflow-light` (`4.03:1` em `surfaceMuted`).
  - O Design System 1.1 introduziu `--af-accent-text`, `--af-accent-muted`, `--af-accent-border`, `--af-link` e `--af-link-hover`, preservando a identidade fiel de cada tema com contraste **`>= 5.07:1`** em todas as 5 superfícies (`bg`, `surface`, `elevated`, `surfaceMuted`, `accentMuted`).
- **Botões primários e abas ativas:**
  - Sempre consomem `--af-primary-text` sobre `--af-primary`, `--af-primary-hover` e `--af-primary-active` (`>= 4.5:1` em todos os 3 estados — incluindo calibração de `primaryActive` em `ruby-racing` `#DC4146` e `hot-pink` `#D13D9A`). Texto `#ffffff` fixo sobre `--af-primary` é proibido e bloqueado por `npm run audit:colors`.
- **Sidebar e marca (`.brand-mark`, `.sidebar .count`):**
  - Consomem `--af-sidebar-accent-text` sobre `--af-sidebar-accent` (`>= 4.84:1` em todas as 11 paletas, inclusive `hot-pink`, `rose-pine-dawn` e `autoflow-light`).
- **Separação semântica em temas vibrantes (`ruby-racing`, `orange-ignite`, `hot-pink`):**
  - Sucesso (`--af-success`, `--af-ok-*`) permanece inequivocamente verde e restrito a estados operacionais de sucesso — nunca decorativo.
  - Em `ruby-racing`, ações primárias (`--af-primary` + `--af-primary-text`) diferenciam-se claramente de erros (`--af-danger-bg` + `--af-danger-border` + `--af-danger-fg` + ícone e rótulo explícitos).
- **Componentes não textuais (`>= 3:1`):**
  - Anel de foco (`--af-focus`, calibrado para `#0B875B` em `autoflow-light` -> `4.57:1`) e séries `--af-chart-1..4` (incluindo `chart3` em `rose-pine-dawn` e `autoflow-light`) atingem `>= 3.0:1` em todas as superfícies.

## 4. Tokens obrigatórios por tema

- **Identidade visual:** `--af-primary`, `--af-primary-hover`, `--af-primary-active`, `--af-primary-text`, `--af-accent-text`, `--af-accent-muted`, `--af-accent-border`, `--af-link`, `--af-link-hover`, `--af-sidebar-accent`, `--af-sidebar-accent-text`.
- **Superfícies e bordas:** `--af-bg`, `--af-surface`, `--af-surface-raised`, `--af-surface-muted`, `--af-border`, `--af-border-strong`.
- **Legibilidade e interação:** `--af-text`, `--af-muted`, `--af-text-disabled`, `--af-focus`, `--af-selection-bg/fg`, `--af-input-bg`, `--af-input-border`, `--af-input-disabled-bg`, `--af-tooltip-bg/fg`, `--af-menu-bg`, `--af-scrollbar-thumb/track`, `--af-overlay-bg`, `--af-shadow`, `--af-skeleton-bg/shimmer`, `color-scheme`.
- **Estados semânticos e gráficos:** `--af-success`, `--af-info`, `--af-warning`, `--af-danger`, `--af-chart-1..4`, `--af-{ok|info|warn|danger|neutral}-{bg|border|fg}` (com aliases `--sa-*` e `--readiness-*` vinculados diretamente a `--af-*`, sem tabelas paralelas).
- **Sidebar:** `--af-sidebar-bg`, `--af-sidebar-surface`, `--af-sidebar-border`, `--af-sidebar-text`, `--af-sidebar-muted`, `--af-sidebar-hover`, `--af-sidebar-active-bg`, `--af-sidebar-active-text`, `--af-sidebar-accent`, `--af-sidebar-accent-text`.

## 5. Persistência, fallback seguro e zero-FOUC

1. **Chaves de armazenamento (`localStorage`):** `autoflow_theme_id`, `autoflow_last_dark_theme`, `autoflow_last_light_theme`, `autoflow_theme` (sem tabelas no banco de dados).
2. **Fallback resiliente:** preferências ausentes ou corrompidas recuam com segurança para `autoflow-original`.
3. **Zero-FOUC sincronizado:** o script inline em `index.html` recebe automaticamente a lista de temas válidos via `npm run tokens:build` (`/* @generated-themes:start */ ... /* @generated-themes:end */`).

## 6. Como adicionar um novo tema sem quebrar o sistema

1. Adicione a entrada em [`design-system/tokens.json`](tokens.json) com todos os tokens obrigatórios.
2. Registre os metadados de exibição em [`src/ui/themes.ts`](../src/ui/themes.ts).
3. Execute `npm run tokens:build` (atualiza CSS gerado e `index.html`).
4. Execute `npm run tokens:check`, `npm run audit:colors`, `npm run test:design-tokens`, `npm run test:themes` e `npm run test:e2e`.
