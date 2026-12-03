# Checklist Obrigatório Pré-PR (Design System 1.0)

Toda alteração de interface no AutoFlow deve satisfazer integralmente os itens abaixo antes de abrir ou atualizar um Pull Request.

## Tokens e identidade visual

- [ ] Todos os tokens e temas foram editados apenas em `design-system/tokens.json` e sincronizados via `npm run tokens:build`.
- [ ] `npm run tokens:check`, `npm run test:design-tokens` e `npm run test:themes` passaram sem erros.
- [ ] Nenhum novo hex hardcoded substitui tokens semânticos `--af-*`.
- [ ] Nenhum gradiente decorativo, animação excessiva ou card aninhado desnecessário foi introduzido.
- [ ] Tipografia `Inter` com fallback e `tabular-nums` aplicados em métricas e tabelas.

## Sistema multi-tema (10 paletas), modo claro e contraste WCAG AA

- [ ] AutoFlow Original segue exatamente `#0B1117`, `#121C24`, `#1A2832`, `#293740`, `#10C98B`, `#3B82F6`, `#F5B942`, `#EF626C`, `#F1F5F9` e `#A5B6C5`.
- [ ] Todas as 10 paletas oficiais + modo claro mantêm paridade completa em login, sidebar, cabeçalho, tabelas, formulários, modais, drawers e toasts.
- [ ] Temas vibrantes (`ruby-racing`, `orange-ignite`, `hot-pink`) mantêm verde inequívoco para estados de sucesso, separado da cor primária.
- [ ] Nenhuma pílula/badge clara ou caixa branca vaza sobre superfícies escuras.
- [ ] Todos os pares de texto, botões primários, badges, sidebar e tooltips atingem contraste `>= 4.5:1` (WCAG AA) nos 10 temas.
- [ ] Persistência em `localStorage`, zero-FOUC na inicialização, `Restaurar padrão` e fallback seguro de preferência inválida validados.

## Layout, navegação e responsividade

- [ ] Sidebar aberta entre `200–220 px` (`212 px`), recolhível para `64 px` com tooltips.
- [ ] Cabeçalho entre `48–56 px` (`52 px`), estritamente qualificado em `.app-shell > main > header`.
- [ ] Botões desktop entre `32–36 px` e linhas de tabela entre `40–48 px`.
- [ ] Validado em desktop (`1440 px`), tablet (`900–1024 px`) e mobile (`390 px`), sem overflow horizontal indesejado.
- [ ] Todos os aliases legados de navegação e permissões `admin`/`seller` continuam funcionando.

## Acessibilidade e estados

- [ ] Foco por teclado (`:focus-visible`) visível em todos os botões, inputs, abas e tabelas.
- [ ] Drawers/modais protegidos por `DrawerFocusGuard` (`Escape` + trap de `Tab`).
- [ ] Estados de carregamento, vazio, filtrado e erro verificados.
- [ ] `prefers-reduced-motion: reduce` respeitado.

## Integridade operacional e qualidade

- [ ] Zero alterações em `server/`, `extension/`, migrations, contratos de API ou limites operacionais.
- [ ] `npm run format:check`, `npm run typecheck`, `npm run lint`, `npm run build`, `npm run build:extension` e `npm test` executados e aprovados.
- [ ] Testes Playwright (`npm run test:e2e`) aprovados em banco sintético isolado, sem publicações reais e sem atualização automática de baselines.
