# Página: Central de automação (`AiCenterView`)

- **Grupo de navegação:** `AUTOMAÇÃO` → `Central de automação`
- **Aliases preservados:** `'Central de automação'`, `'Central de IA'`.
- **Componente principal:** `src/AiCenterView.tsx` + `src/operational-workspaces.css` + `src/ui/automation.css`.

## Objetivo operacional

Centralizar o fluxo inteligente de leitura de anúncios, geração/revisão de descrições com aprovação humana explícita, auditoria de estoque e assistente operacional de IA.

## Hierarquia obrigatória

1. **Cabeçalho compacto:** Título `Central de automação`, subtítulo objetivo e 1 botão primário principal no fluxo de execução (`className="primary ai-big-btn"`).
2. **Indicadores honestos:** Saúde do estoque (`audit ? `${audit.healthScore}%` : '—'`), perfis ativos (`audit?.activeAccounts ?? '—'`) e avisos reais de pré-voo (`ai-preflight`, `ai-audit-warning`).
3. **Abas internas (`role="tablist"`):** Fluxo de otimização/piloto, leitura de anúncio cru, auditoria e chat operacional.
4. **Revisão explícita:** Comparação de descrições antes/depois sem gravar automaticamente no estoque sem confirmação.

## Pontos preservados e garantias do Design System 1.1

- Marcadores estruturais verificados por `tests/phase-six-operational-ui.mjs` (`ai-workflow-intro`, `ai-workflow-steps`, `ai-preflight`, `ai-pipeline-steps`, `ai-audit-warning`).
- Links internos para `Veículos`, `Publicações`, `Configurações` (`Equipe e contas`) e `Saúde do sistema`.
- **DS 1.1:** `.ai-hub-tabs button.active` utiliza `var(--af-accent-muted)` / `var(--af-accent-border)` / `var(--af-accent-text)` (removendo vazamento de `--af-ok-*` verde); `.ai-rec-item` e `.small-action` utilizam superfícies e bordas semânticas (`--af-surface-raised`, `--af-warn-*`, `--af-info-*`) legíveis em temas escuros e claros; ícones inline em `src/AiCenterView.tsx` consomem `var(--af-success)`, `var(--af-info)` e `var(--af-warning)` sem hex hardcoded.
