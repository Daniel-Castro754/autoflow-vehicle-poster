# Página: Veículos (`VehiclesView`)

- **Grupo de navegação:** `PRINCIPAL` → `Veículos`
- **Componente principal:** `src/Vehicles.tsx`

## Objetivo operacional

Gerenciar o estoque completo paginado no servidor (`/vehicles/paged`), filtrar rapidamente por status e busca, corrigir pendências, gerenciar fotos/variantes e enviar lotes para publicação.

## Hierarquia obrigatória

1. **Cabeçalho compacto:** Ações de importação (`Importar CSV ou ZIP`, `Importar pasta`, `Importar fotos`) como botões secundários (`34 px`) e `+ Adicionar veículo` como único CTA primário.
2. **Grade KPI (6 cartões compactos):** Estoque total, Prontos, Publicados, Atenção, Sem fotos e Vendidos com `tabular-nums`.
3. **Barra única de filtros e visualização:** Abas/chips de status (`Todos`, `Prontos`, `Publicados`, `Atenção`, `Rascunhos`, `Vendidos`), campo de busca e alternador `Tabela` / `Cards` — sem repetir dropdown redundante de status na mesma barra.
4. **Tabela de estoque (`DataTableWrap`):** Linhas de `44 px`, seleção em lote preservada (`toggleAll`), miniaturas e avatares compatíveis com tema escuro, status badges semânticos WCAG AA e menu contextual portal.
5. **Drawers protegidos (`DrawerFocusGuard`):** 4 drawers preservados (ZIP/pasta, edição completa + `PhotoCurationPanel` + `ListingVariantsPanel`, fila unitária e fila em lote).

## Pontos corrigidos no Design System 1.0

- Corrigir pílulas de status pastel, miniaturas brancas, avatares brancos e checkboxes claros no tema escuro.
- Garantir estabilidade de efeitos e paginação server-side sem regressão de loop de requisições (`tests/request-storm-regression.mjs`).
