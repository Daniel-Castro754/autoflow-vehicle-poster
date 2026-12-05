# AutoFlow Design System 1.1 — Documento Mestre

Este documento consolida a arquitetura técnica e de design do **AutoFlow Vehicle Poster**, unificando tokens, fonte única de verdade, cascata CSS limpa, auditoria automatizada de cores e governança para evoluções contínuas sem regressões de tema.

## 1. Princípio da fonte única de verdade (Single Source of Truth)

Todos os tokens visuais residem exclusivamente em [`design-system/tokens.json`](tokens.json) (`v1.1.0`).

```text
design-system/tokens.json  (10 paletas oficiais + autoflow-light + 45 tokens por paleta)
        │
        ▼  npm run tokens:build  (scripts/generate-tokens.mjs)
        ├── src/tokens.generated.css      (folha canônica completa :root e .theme-dark)
        ├── src/ui/themes.css             (11 escopos [data-theme], color-scheme e seletor)
        ├── src/design-system.css         (bloco @generated-tokens sincronizado)
        ├── src/ui/primitives.css         (bloco @generated-tokens de badges sincronizado)
        └── index.html                    (bloco @generated-themes do script zero-FOUC)
```

- **Validação automática obrigatória no CI:**
  - `npm run tokens:check` — bloqueia qualquer divergência entre `tokens.json`, arquivos CSS gerados e `index.html`.
  - `npm run audit:colors` (`scripts/audit-colors.mjs`) — bloqueia cores fixas fora da allowlist justificada, tokens `--af-*` inexistentes, redefinições locais conflitantes (`--readiness-*`, `--sa-*`, `--health-*`), uso decorativo de `--af-success`, texto branco fixo sobre `--af-primary`, fontes legadas (`Manrope`, `DM Sans`) e dependências externas de Google Fonts.
  - `npm run test:design-tokens` e `npm run test:themes` — comprovam contraste WCAG AA (`>= 4.5:1` texto/botões/badges/títulos auxiliares/links/sidebar, `>= 3:1` foco e gráficos) nas 11 paletas.
  - `npm run test:e2e` — executa a matriz integral de **88 combinações (`8 páginas × 10 temas + modo claro`)** validando estilos computados reais no Chromium, mais estados complementares e regressão visual estrita (`threshold: 0.25`, `maxDiffPixelRatio: 0.03`).

## 2. Arquitetura das 4 categorias de tokens

1. **A. Identidade visual:** `--af-primary`, `--af-primary-hover`, `--af-primary-active`, `--af-primary-text`, `--af-accent-text`, `--af-accent-muted`, `--af-accent-border`, `--af-link`, `--af-link-hover`, `--af-sidebar-accent`, `--af-sidebar-accent-text`.
2. **B. Superfícies estruturais:** `--af-bg`, `--af-surface`, `--af-surface-raised`, `--af-surface-muted`, `--af-border`, `--af-border-strong`.
3. **C. Legibilidade e interação:** `--af-text`, `--af-muted`, `--af-text-disabled`, `--af-input-bg`, `--af-input-border`, `--af-input-disabled-bg`, `--af-focus`, `--af-selection-bg/fg`, `--af-tooltip-bg/fg`, `--af-menu-bg`, `--af-scrollbar-thumb/track`, `--af-overlay-bg`, `--af-shadow`, `--af-skeleton-bg/shimmer`, além de `color-scheme` nativo coerente com cada tema.
4. **D. Estados operacionais e gráficos:** `--af-success`, `--af-info`, `--af-warning`, `--af-danger`, pares `--af-{ok|info|warn|danger|neutral}-{bg|border|fg}` e séries `--af-chart-1..4` (separando gráficos neutros de gráficos semânticos).

## 3. Arquitetura da cascata CSS e tipografia local

O projeto utiliza React 19, TypeScript, Vite 8, `lucide-react`, `@fontsource/inter` (SIL OFL 1.1, subconjunto `latin` empacotado localmente) e CSS semântico próprio (sem Tailwind e sem Next.js).

A ordem determinística de importação em `src/main.tsx`:

1. `@fontsource/inter/latin-{400,500,600,700}.css` — tipografia local `Inter` (100% offline e determinística).
2. `src/styles.css` — estilos estruturais base integralmente migrados para tokens `--af-*` (zero hexadecimais fixos).
3. `src/tokens.generated.css` — variáveis base geradas para `:root` e `.theme-dark`.
4. `src/design-system.css` — fundamentos, superfícies, títulos auxiliares (`--af-accent-text`), foco e movimento reduzido.
5. `src/operational-workspaces.css` — áreas operacionais (Visão geral, Veículos, Publicações, Central de automação).
6. `src/management-workspaces.css` — áreas administrativas (Relatórios, Configurações, Equipe e contas).
7. `src/final-polish.css` — drawers, responsividade e exceção documentada de `@media print`.
8. Folhas de módulos específicos (`zip-import.css`, `central-autonomy.css` e folhas importadas por componentes como `InterventionCenter.css`, `listing-variants.css`, `photo-curation.css`, `profile-capacity.css`, `listing-expiry.css`, `commander-settings.css` — todas 100% em `--af-*`).
9. Camada de primitivos e refinamento (`src/ui/primitives.css`, `operations.css`, `automation.css`, `management.css`, `complementary.css`, `groups-intelligence.css`, `campaigns.css`).
10. `src/ui/themes.css` — paletas oficiais `[data-theme="<id>"]`, coerência de campos de busca compostos (`.search`, `.queue-search`, `.gi-search-input`) e seletor de temas.

> **Regra crítica de escopo:** Regras de cabeçalho global devem ser sempre qualificadas como `.app-shell > main > header`, nunca como `header` global.

## 4. Sistema único de componentes e navegação

- Primitivos canônicos vivem exclusivamente em [`src/ui/index.tsx`](../src/ui/index.tsx), apoiados por [`src/DrawerFocusGuard.tsx`](../src/DrawerFocusGuard.tsx) e [`src/HelpTip.tsx`](../src/HelpTip.tsx).
- Navegação canônica em **8 destinos** agrupados em 3 domínios (`Principal`, `Automação`, `Gestão`) preservando integralmente todos os aliases legados e restrições RBAC (`Saúde do sistema` exclusivo para `admin`).

## 5. Exceções justificadas pela auditoria de cores (`scripts/audit-colors.mjs`)

Somente os casos abaixo são autorizados a declarar cores literais:

1. `design-system/tokens.json` (fonte única de verdade).
2. Arquivos gerados (`src/tokens.generated.css`, `src/ui/themes.css` e blocos `@generated-tokens` de `src/design-system.css` e `src/ui/primitives.css`).
3. Blocos `@media print` (`src/final-polish.css`) para impressão clara e econômica de relatórios.
4. Miniaturas e swatches das paletas em `src/ui/ThemeSelector.tsx` / `src/ui/themes.ts`.
5. Cores de carroceria/placeholder de veículos (`src/App.tsx`, `src/AiCenterView.tsx`) e fotografias reais do usuário.
6. Logotipos oficiais externos (ex.: Google Sign-In).
