# Página: Grupos (`GroupsIntelligenceView`)

- **Grupo de navegação:** `PRINCIPAL` → `Grupos`
- **Aliases preservados:** `'Grupos'`, `'Central de Grupos'`.
- **Componente principal:** `src/GroupsIntelligenceView.tsx` + `src/ui/groups-intelligence.css`.

## Objetivo operacional

Monitorar o alcance e crescimento dos grupos do Facebook Marketplace coletados organicamente pela extensão, cobertura por perfil participante, status de disponibilidade e exportação/curadoria.

## Hierarquia obrigatória

1. **Cabeçalho (`PageHeader`):** Título `Grupos`, atualização manual, exportação CSV e atalho para curadoria em `Configurações`.
2. **KPIs de cobertura (`KpiGrid`):** Grupos ativos, com coleta, soma bruta de membros (preservando aviso de valores aproximados), desatualizados e publicações confirmadas.
3. **Filtros compactos:** Busca por nome/região, janela de crescimento (`7d`, `30d`, `90d`), categoria, status e perfil participante.
4. **Tabela analítica (`DataTableWrap`) + painel lateral de detalhes:** Linhas de `44 px`, barras de crescimento sem gradientes decorativos, selos de privacidade/disponibilidade WCAG AA.

## Pontos corrigidos no Design System 1.0 e 1.1

- Remover os 2 gradientes decorativos presentes em `src/ui/groups-intelligence.css`, substituindo por cores sólidas dos tokens `--af-*`.
- Alinhar altura de botões (`34 px`) e contraste de badges no tema escuro.
- **DS 1.1:** `.gi-window-tabs button.active` utiliza `var(--af-primary)` com `var(--af-primary-text)` (eliminando `#ffffff` hardcoded); `.gi-search-input` mantém superfície única (`--af-input-bg` no contêiner e `<input>` interno transparente) e barras de cobertura/crescimento consomem `--af-chart-*` com contraste `>= 3:1` em todos os 11 temas.
