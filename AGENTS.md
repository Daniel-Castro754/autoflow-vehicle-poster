# AGENTS.md — Governança Obrigatória de Engenharia e Interface (AutoFlow)

Este documento define regras obrigatórias para qualquer agente de IA ou desenvolvedor que modifique o repositório **AutoFlow Vehicle Poster**.

## 1. Leitura obrigatória antes de alterar qualquer interface

Antes de criar, refatorar ou estilizar qualquer página, componente, modal, painel lateral, tabela ou fluxo visual em `src/` ou `index.html`, consulte obrigatoriamente:

1. [`DESIGN.md`](DESIGN.md) — Identidade visual oficial, paleta, tipografia, densidade e restrições.
2. [`design-system/MASTER.md`](design-system/MASTER.md) — Arquitetura de tokens, fonte única de verdade e cascata CSS.
3. [`design-system/tokens.json`](design-system/tokens.json) — Fonte única de verdade para cores, tipografia, espaçamentos, raios e dimensões.
4. [`design-system/COMPONENTS.md`](design-system/COMPONENTS.md) — Primitivos oficiais em `src/ui/index.tsx` e regras de reuso.
5. [`design-system/LAYOUT.md`](design-system/LAYOUT.md) — Shell global, menu lateral recolhível, cabeçalho, navegação e breakpoints.
6. [`design-system/UX-RULES.md`](design-system/UX-RULES.md) — Acessibilidade WCAG AA, estados honestos, atalhos e densidade.
7. [`design-system/CHECKLIST.md`](design-system/CHECKLIST.md) — Checklist obrigatório antes de abrir qualquer PR de UI.
8. O guia específico da página em [`design-system/pages/`](design-system/pages/).

## 2. Regras inegociáveis de Design System

- **Fonte única de verdade:** Nunca duplique tokens visuais manualmente em CSS ou documentação. Altere apenas `design-system/tokens.json` e execute `npm run tokens:build`. O check `npm run tokens:check` (e `npm run test:design-tokens`) valida sincronização automática no CI.
- **Zero sistemas concorrentes:** Reutilize e evolua `src/ui/index.tsx` e os estilos semânticos existentes (`src/tokens.generated.css`, `src/design-system.css`, `src/ui/primitives.css`). Não introduza Tailwind CSS, Material UI, Ant Design, Chakra UI ou bibliotecas de componentes concorrentes.
- **Estética sóbria:** Proibido usar gradientes decorativos, animações excessivas, cards aninhados desnecessários ou indicadores duplicados.
- **Tema claro e escuro obrigatórios:** Todo novo componente ou ajuste visual deve manter paridade completa entre tema escuro (`#0B1117` / `#121C24` / `#1A2832`) e tema claro (`#F6F8FA` / `#FFFFFF`), sem badges ou superfícies claras vazando no tema escuro.
- **Contraste WCAG AA:** Todo par texto/fundo deve atingir no mínimo `4.5:1` (texto normal) e `3:1` (componentes/bordas de foco).

## 3. Preservação operacional rigorosa

Em tarefas de UI/UX ou Design System, **não modifique**:

- Backend (`server/`), banco de dados, migrations, APIs ou contratos JSON.
- Extensão do navegador (`extension/`), motor de preenchimento ou seletores do Marketplace.
- Orquestrador central, políticas de autonomia, agendamento, regras de publicação, permissões ou limites operacionais.
- Não transforme a automação existente em operação assistida, nem oculte alertas de segurança, bloqueios ou erros reais.
- Preserve os arquivos de documentação e instruções existentes em `docs/`, `extension/README.md` e `launcher/README.md`.

## 4. Qualidade, isolamento e entrega

- Utilize sempre worktrees isoladas; nunca altere diretamente o checkout ou o banco de produção.
- Execute sempre antes de abrir PR:
  - `npm run tokens:check`
  - `npm run format:check`
  - `npm run typecheck`
  - `npm run lint`
  - `npm run build`
  - `npm run build:extension`
  - `npm test`
  - `npm run test:e2e` (quando houver testes visuais/Playwright configurados)
- Nunca realize publicações reais no Facebook durante testes e nunca atualize snapshots visuais automaticamente apenas para forçar passagem no CI.
