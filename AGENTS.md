# AGENTS.md — Governança Obrigatória de Engenharia e Interface (AutoFlow)

Este documento define regras obrigatórias para qualquer agente de IA ou desenvolvedor que modifique o repositório **AutoFlow Vehicle Poster**.

## 1. Leitura obrigatória antes de alterar qualquer interface

Antes de criar, refatorar ou estilizar qualquer página, componente, modal, painel lateral, tabela ou fluxo visual em `src/` ou `index.html`, consulte obrigatoriamente:

1. [`DESIGN.md`](DESIGN.md) — Identidade visual oficial (Design System 1.1), paleta, tipografia local `Inter`, densidade e restrições.
2. [`design-system/MASTER.md`](design-system/MASTER.md) — Arquitetura das 4 categorias de tokens, fonte única de verdade e cascata CSS.
3. [`design-system/tokens.json`](design-system/tokens.json) — Fonte única de verdade para cores, tipografia, espaçamentos, raios, dimensões e as 10 paletas oficiais + modo claro auxiliar.
4. [`design-system/THEMES.md`](design-system/THEMES.md) — Sistema multi-tema (10 paletas oficiais + modo claro), tokens complementares, persistência e contraste WCAG AA.
5. [`design-system/COMPONENTS.md`](design-system/COMPONENTS.md) — Primitivos oficiais em `src/ui/index.tsx` e regras de reuso.
6. [`design-system/LAYOUT.md`](design-system/LAYOUT.md) — Shell global, menu lateral recolhível, cabeçalho, navegação e breakpoints.
7. [`design-system/UX-RULES.md`](design-system/UX-RULES.md) — Acessibilidade WCAG AA, estados honestos, atalhos e densidade.
8. [`design-system/CHECKLIST.md`](design-system/CHECKLIST.md) — Checklist obrigatório antes de abrir qualquer PR de UI.
9. O guia específico da página em [`design-system/pages/`](design-system/pages/).

## 2. Regras inegociáveis de Design System 1.1

- **Fonte única de verdade:** Nunca duplique tokens visuais manualmente em CSS, HTML ou documentação. Altere apenas `design-system/tokens.json` e execute `npm run tokens:build` (que sincroniza `src/tokens.generated.css`, `src/ui/themes.css`, `src/design-system.css`, `src/ui/primitives.css` e `index.html`). Os checks `npm run tokens:check`, `npm run audit:colors`, `npm run test:design-tokens` e `npm run test:themes` validam sincronização, ausência de cores fixas e contraste automaticamente.
- **Separação rigorosa das 4 categorias de tokens:**
  1. **Identidade visual:** `--af-primary`, `--af-primary-hover`, `--af-primary-active`, `--af-primary-text`, `--af-accent-text`, `--af-accent-muted`, `--af-accent-border`, `--af-link`, `--af-link-hover`, `--af-sidebar-accent`, `--af-sidebar-accent-text`. Use `--af-accent-text` para títulos auxiliares (`.page-kicker`, `.eyebrow`), links de destaque e ícones decorativos — **nunca** use `--af-success` como cor decorativa e **nunca** use `--af-primary` diretamente como cor de texto quando o contraste for `< 4.5:1`.
  2. **Superfícies estruturais:** `--af-bg`, `--af-surface`, `--af-surface-raised`, `--af-surface-muted`, `--af-border`, `--af-border-strong`. Nunca pinte grandes superfícies com cores de status nem crie variáveis paralelas com hexadecimais fixos (ex.: `--readiness-*`, `--sa-*`, `--health-*`).
  3. **Legibilidade e interação:** `--af-text`, `--af-muted`, `--af-text-disabled`, `--af-input-bg`, `--af-input-border`, `--af-focus`, `--af-selection-*`, `--af-tooltip-*`, `--af-menu-bg`, `--af-overlay-bg`, `--af-shadow`. Sempre use `--af-primary-text` (nunca `#ffffff` fixo) sobre fundos `--af-primary`. Campos compostos de busca (`.search`, `.queue-search`, `.gi-search-input`) devem ter `--af-input-bg` no contêiner e `<input>` interno transparente.
  4. **Estados operacionais:** `--af-ok-*`, `--af-info-*`, `--af-warn-*`, `--af-danger-*`, `--af-neutral-*`, `--af-success`, `--af-info`, `--af-warning`, `--af-danger`. Em temas vibrantes (`ruby-racing`, `orange-ignite`, `hot-pink`), sucesso permanece inequivocamente verde e erros sempre combinam cor, ícone, borda e rótulo.
- **Zero sistemas concorrentes e tipografia local:** Reutilize e evolua `src/ui/index.tsx`, `src/ui/themes.ts`, `src/ui/theme-provider.tsx` e os estilos semânticos existentes. Não introduza Tailwind CSS, Material UI, Ant Design, Chakra UI ou Next.js. Utilize a fonte local `Inter` (`@fontsource/inter`, SIL OFL 1.1) sem dependências de CDN externas e sem fontes legadas (`Manrope`, `DM Sans`).
- **Estética sóbria:** Proibido usar gradientes decorativos, animações excessivas, cards aninhados desnecessários ou indicadores duplicados.
- **Compatibilidade obrigatória com as 88 combinações (8 páginas × 10 temas oficiais + modo claro):** Nunca introduza cores hexadecimais ou `rgba()` hardcoded fora da lista de exceções justificadas em `scripts/audit-colors.mjs` (arquivos de tokens/gerados, `@media print`, miniaturas de paletas em `ThemeSelector`, cores de carroceria de veículos e logotipos externos).
- **Contraste WCAG AA e acessibilidade:** Todo par texto/fundo, título auxiliar, botão, aba, badge, sidebar e tooltip deve atingir no mínimo `4.5:1` (texto normal) e `3:1` (bordas de foco, gráficos e ícones funcionais) em todos os temas. Nunca remova indicadores `:focus-visible`.

## 3. Preservação operacional rigorosa

Em tarefas de UI/UX ou Design System, **não modifique**:

- Backend (`server/`), banco de dados, migrations, APIs ou contratos JSON.
- Extensão do navegador (`extension/`), motor de preenchimento ou seletores do Marketplace.
- Orquestrador central, políticas de autonomia, agendamento, campanhas, regras de publicação, permissões ou limites operacionais.
- Não transforme a automação existente em operação assistida, nem oculte alertas de segurança, bloqueios ou erros reais.
- Preserve os arquivos de documentação e instruções existentes em `docs/`, `extension/README.md` e `launcher/README.md`.

## 4. Qualidade, isolamento e entrega

- Utilize sempre worktrees isoladas; nunca altere diretamente o checkout ou o banco de produção.
- Execute sempre antes de abrir PR:
  - `npm run tokens:check`
  - `npm run audit:colors`
  - `npm run format:check`
  - `npm run typecheck`
  - `npm run lint`
  - `npm run build`
  - `npm run build:extension`
  - `npm test`
  - `npm run test:e2e` (incluindo a matriz de 88 combinações em `tests/visual/theme-matrix.spec.ts`)
- Nunca realize publicações reais no Facebook durante testes e nunca atualize snapshots visuais automaticamente apenas para forçar passagem no CI.
