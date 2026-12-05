# Checklist Obrigatório Pré-PR (Design System 1.1)

Toda alteração de interface no AutoFlow deve satisfazer integralmente os itens abaixo antes de abrir ou atualizar um Pull Request.

## Tokens, tipografia e auditoria automatizada de cores

- [ ] Todos os tokens e temas foram editados apenas em `design-system/tokens.json` e sincronizados via `npm run tokens:build` (CSS gerado + `index.html`).
- [ ] `npm run tokens:check`, `npm run audit:colors`, `npm run test:design-tokens` e `npm run test:themes` passaram sem erros.
- [ ] Nenhum novo hex, `rgb()`, `rgba()`, `hsl()` ou cor nomeada hardcoded foi introduzido fora da lista de exceções justificadas em `scripts/audit-colors.mjs`.
- [ ] Nenhum token `--af-*` inexistente ou variável local paralela com cores fixas (`--readiness-*`, `--sa-*`, `--health-*`) foi criado.
- [ ] Nenhum uso decorativo de `--af-success` (títulos auxiliares, ícones de KPIs neutros, avatares ou abas ativas) e nenhum `#ffffff` fixo sobre `--af-primary`.
- [ ] Tipografia `Inter` local (`@fontsource/inter`, SIL OFL 1.1) sem Google Fonts externo, sem `Manrope`/`DM Sans` e com `tabular-nums` em métricas e tabelas.

## Sistema multi-tema (10 paletas + modo claro) e contraste WCAG AA

- [ ] AutoFlow Original segue exatamente `#0B1117`, `#121C24`, `#1A2832`, `#293740`, `#10C98B`, `#3B82F6`, `#F5B942`, `#EF626C`, `#F1F5F9` e `#A5B6C5`.
- [ ] Todas as **88 combinações (`8 páginas × 10 temas oficiais + autoflow-light`)** mantêm superfícies estruturais, títulos auxiliares (`--af-accent-text`), links (`--af-link`), abas, botões, inputs e modais fiéis ao tema ativo.
- [ ] Campos de busca compostos (`.search`, `.queue-search`, `.gi-search-input`) mantêm uma única superfície visual (`--af-input-bg` no contêiner e `<input>` interno transparente).
- [ ] Temas vibrantes (`ruby-racing`, `orange-ignite`, `hot-pink`) mantêm verde inequívoco exclusivamente para sucesso e atingem `>= 4.5:1` em `accentText`, `link`, botões primários (`primary`, `primaryHover`, `primaryActive`), badges e sidebar.
- [ ] Persistência em `localStorage`, zero-FOUC na inicialização, logout/login, `Restaurar padrão` e fallback seguro de preferência inválida validados.

## Layout, navegação e responsividade

- [ ] Sidebar aberta entre `200–220 px` (`212 px`), recolhível para `64 px` com tooltips temáticos (`--af-tooltip-bg/fg`).
- [ ] Cabeçalho entre `48–56 px` (`52 px`), estritamente qualificado em `.app-shell > main > header`.
- [ ] Validado em desktop (`1440 px`), tablet (`1024 px`) e mobile (`390 px`), sem overflow horizontal.
- [ ] Todos os aliases legados de navegação e permissões `admin`/`seller` continuam funcionando.

## Acessibilidade e estados

- [ ] Foco por teclado (`:focus-visible`) visível em todos os botões, inputs, abas e tabelas (`>= 3:1` em todos os temas).
- [ ] Drawers/modais protegidos por `DrawerFocusGuard` (`Escape` + trap de `Tab`).
- [ ] Estados normal, hover, focus-visible, active, selecionado, desabilitado, carregando, vazio, filtrado, sucesso, atenção e erro verificados.
- [ ] `prefers-reduced-motion: reduce` e `color-scheme` coerente com o tema respeitados.

## Integridade operacional e qualidade

- [ ] Zero alterações em `server/`, `extension/`, migrations, contratos de API, autonomia, agendamento, campanhas ou limites operacionais.
- [ ] `npm run tokens:check`, `npm run audit:colors`, `npm run format:check`, `npm run typecheck`, `npm run lint`, `npm run build`, `npm run build:extension`, `npm test` e `npm audit --audit-level=high` aprovados.
- [ ] Testes Playwright (`npm run test:e2e`, incluindo `tests/visual/theme-matrix.spec.ts`) aprovados em modo estrito (`CI=1`) em banco sintético isolado, sem publicações reais e sem atualização automática de baselines.
