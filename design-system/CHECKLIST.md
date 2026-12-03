# Checklist Obrigatório Pré-PR (Design System 1.0)

Toda alteração de interface no AutoFlow deve satisfazer integralmente os itens abaixo antes de abrir ou atualizar um Pull Request.

## Tokens e identidade visual

- [ ] Todos os tokens foram editados apenas em `design-system/tokens.json` e sincronizados via `npm run tokens:build`.
- [ ] `npm run tokens:check` e `npm run test:design-tokens` passaram sem erros.
- [ ] Nenhum novo hex hardcoded substitui tokens semânticos `--af-*`.
- [ ] Nenhum gradiente decorativo, animação excessiva ou card aninhado desnecessário foi introduzido.
- [ ] Tipografia `Inter` com fallback e `tabular-nums` aplicados em métricas e tabelas.

## Tema claro, tema escuro e contraste WCAG AA

- [ ] Tema escuro segue exatamente `#0B1117`, `#121C24`, `#1A2832`, `#293740`, `#10C98B`, `#3B82F6`, `#F5B942` e `#EF626C`.
- [ ] Tema claro mantém paridade completa de legibilidade e hierarquia.
- [ ] Nenhuma pílula/badge clara ou caixa branca vaza sobre superfícies escuras.
- [ ] Todos os pares de texto/badge atingem contraste `>= 4.5:1` (WCAG AA).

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
