# Página: Configurações + Área Equipe e contas (`SettingsView` + `TeamView`)

- **Grupo de navegação:** `GESTÃO` → `Configurações`
- **Aliases preservados:** `'Configurações'` (abre a área de parâmetros), `'Equipe e contas'` (abre `Configurações` com a área `Equipe e contas` ativa).
- **Componentes principais:** `src/Views.tsx` (`SettingsView`) + `src/App.tsx` (`TeamView` incorporada via slot, evitando `<form>` aninhado) + `src/ProfileCapacityEditor.tsx` + `src/TelegramMonitorSettings.tsx` + `src/CommanderSettingsPanel.tsx`.

## Objetivo operacional

Centralizar a governança da organização em duas áreas claras de topo:

1. **Parâmetros da organização (`general`):** Navegação fixa por categoria (`company`, `marketplace`, `intelligence`, `notifications`, `appearance`, `security`) com salvamento unificado (`<form onSubmit={save}>`) e sem ocultar inputs obrigatórios (`hidden` proibido no form).
2. **Equipe e contas (`team`):** Resumo (`calculateTeamSummary`), nota de segurança de sessões locais no Brave, gestão de pessoas (ativar/desativar, adicionar vendedor) e perfis de publicação (associar, editar, excluir, pausar/retomar automação, `ProfileCapacityEditor`).

## Regras de permissão, segurança e Design System 1.1

- Ações administrativas (`canManage`) em `Equipe e contas` permanecem estritamente restritas a `role === 'admin'`.
- Tokens e chaves de IA/Telegram permanecem mascarados (`type="password"`, `autoComplete="off"`) sem expor segredos gravados.
- Controles de curadoria de grupos (`group-manager-actions`, importação CSV, desfazer curadoria) preservam todos os handlers existentes.
- **DS 1.1:** `.af-area-tabs button.active`, `.settings-icon` e `.af-account-avatar` consomem tokens identitários do tema ativo (`--af-accent-*`, `--af-primary`, `--af-primary-text`) em vez de `--af-ok-*`; `.account-action-danger` utiliza `--af-danger-*` WCAG AA; `ThemeSelector` sincroniza os 10 temas oficiais e o modo claro auxiliar (`autoflow-light`) com `data-theme`, `color-scheme` e persistência sem FOUC.
