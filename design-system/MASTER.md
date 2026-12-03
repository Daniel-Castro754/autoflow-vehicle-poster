# AutoFlow Design System 1.0 — Documento Mestre

Este documento consolida a arquitetura técnica e de design do **AutoFlow Vehicle Poster**, unificando tokens, cascata CSS, biblioteca de primitivos e governança para evoluções contínuas sem fragmentação.

## 1. Princípio da fonte única de verdade (Single Source of Truth)

Todos os tokens visuais residem exclusivamente em [`design-system/tokens.json`](tokens.json).

```text
design-system/tokens.json
        │
        ▼  npm run tokens:build (scripts/generate-tokens.mjs)
        ├── src/tokens.generated.css      (folha canônica completa)
        ├── src/ui/themes.css             (10 paletas oficiais [data-theme] + autoflow-light + seletor)
        ├── src/design-system.css         (bloco @generated-tokens sincronizado)
        └── src/ui/primitives.css         (bloco @generated-tokens de badges sincronizado)
```

- **Validação automática:** `npm run tokens:check`, `npm run test:design-tokens` e `npm run test:themes` falham caso haja divergência entre `tokens.json` e qualquer arquivo CSS gerado, ou se algum par de cores em qualquer um dos 10 temas violar WCAG AA (`>= 4.5:1`).
- **Proibição de deriva:** Nenhum componente ou stylesheet de página deve introduzir cores hexadecimais hardcoded para superfícies, bordas, texto ou status quando já existir token `--af-*`. Consulte [`design-system/THEMES.md`](THEMES.md) antes de criar ou estender qualquer tema.

## 2. Arquitetura da cascata CSS

O projeto utiliza React 19, TypeScript, Vite 8, `lucide-react` e CSS semântico próprio (sem Tailwind e sem Next.js). A ordem de importação em `src/main.tsx` define a hierarquia determinística:

1. `src/styles.css` — base legada (mantida para compatibilidade de fluxos antigos enquanto os módulos migram para `--af-*`).
2. `src/tokens.generated.css` — fonte única gerada de `:root` e `.theme-dark`.
3. `src/design-system.css` — fundamentos, superfícies, controles globais, foco e movimento reduzido.
4. `src/operational-workspaces.css` — regras operacionais (Visão geral, Veículos, Publicações, Central de automação).
5. `src/management-workspaces.css` — regras administrativas (Relatórios, Configurações, Equipe e contas).
6. `src/final-polish.css` — acessibilidade de modais/drawers, responsividade e impressão.
7. Folhas específicas de módulos (`zip-import.css`, `central-autonomy.css`).
8. Camada de primitivos e refinamento (`src/ui/primitives.css`, `operations.css`, `automation.css`, `management.css`, `complementary.css`, `groups-intelligence.css`, `campaigns.css`).
9. `src/ui/themes.css` — paletas oficiais `[data-theme="<id>"]`, tokens complementares e ponte semântica multi-tema (importada por último para garantir consistência integral em todas as telas).

> **Regra crítica de escopo:** Regras de cabeçalho global devem ser sempre qualificadas como `.app-shell > main > header`, nunca como `header` global, evitando vazamento para `<header>` internos de páginas ou painéis.

## 3. Sistema único de componentes

A biblioteca canônica vive em [`src/ui/index.tsx`](../src/ui/index.tsx) com apoio de [`src/DrawerFocusGuard.tsx`](../src/DrawerFocusGuard.tsx) e [`src/HelpTip.tsx`](../src/HelpTip.tsx). Novos padrões visuais (ex.: abas unificadas, barra de filtros, paleta de comandos) devem ser adicionados à própria `src/ui/`, nunca como biblioteca paralela.

## 4. Arquitetura de navegação (Design System 1.0)

Reduzimos a navegação lateral de 10 para **8 destinos canônicos** agrupados em 3 domínios claros, integrando áreas correlatas sem remover nenhuma funcionalidade:

- **PRINCIPAL:** `Visão geral`, `Veículos`, `Publicações` (com aba `Campanhas` integrada), `Grupos`.
- **AUTOMAÇÃO:** `Central de automação`, `Saúde do sistema` (exclusivo para `admin`).
- **GESTÃO:** `Relatórios`, `Configurações` (com área `Equipe e contas` integrada).

Todos os identificadores legados (`Central de Campanhas`, `Central de Grupos`, `Central de IA`, `Saúde e autonomia`, `Equipe e contas`) são preservados via resolução determinística de aliases na navegação do frontend, garantindo compatibilidade total com notificações, ações rápidas, guias de remediação do backend e histórico de navegação.

## 5. Preservação operacional e estratégia de entrega

A modernização integral é entregue em **5 PRs incrementais e auditáveis**:

- **PR A:** Auditoria inicial, documentação permanente (`AGENTS.md`, `DESIGN.md`, `design-system/**`) e fonte única de tokens.
- **PR B:** Shell global, nova hierarquia de navegação, tema claro/escuro 1.0, tipografia Inter e atalho `Ctrl+K` / `⌘K`.
- **PR C:** Refinamento das páginas operacionais (`Visão geral`, `Veículos`, `Publicações` + `Campanhas`, `Grupos`, `Central de automação`, `Saúde do sistema`).
- **PR D:** Refinamento das páginas administrativas (`Relatórios`, `Configurações` + `Equipe e contas`, modais, drawers, formulários e login).
- **PR E:** Suíte Playwright determinística (funcional, responsiva, tema claro/escuro, WCAG AA, permissões e regressão visual), integração no CI e auditoria final.
