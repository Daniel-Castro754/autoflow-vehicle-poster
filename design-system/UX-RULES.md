# Regras de UX, Acessibilidade e Integridade Operacional

Inspirado pelas diretrizes de `vercel-labs/web-interface-guidelines` e `pbakaus/impeccable`, adaptado à operação real de revendas no AutoFlow.

## 1. Clareza operacional e densidade útil

- **Decisão em segundos:** Cada tela deve destacar primeiro o estado real e a próxima ação recomendada; detalhes técnicos e logs extensos ficam recolhidos em `CollapsibleSection`.
- **Menos texto corrido:** Substitua parágrafos explicativos repetitivos por rótulos objetivos, contadores numéricos e `HelpTip` sob demanda.
- **Zero duplicação de KPIs:** Nunca repita o mesmo contador em duas faixas consecutivas na mesma página.
- **Zero aninhamento gratuito:** Evite cards com borda/sombra dentro de outros cards; use divisores sutis (`1px solid var(--af-border)`) ou linhas de tabela.

## 2. Honestidade dos dados e estados de interface

- **Carregamento (`loading`):** Sempre indicar carregamento real sem renderizar números zerados falsos antes da resposta da API.
- **Estado vazio (`empty` / `filtered`):** Diferenciar "nenhum registro cadastrado" de "nenhum resultado para o filtro atual" (com botão de limpar filtros).
- **Erro (`error`):** Exibir aviso claro com `role="alert"`, preservando dados já carregados de endpoints independentes (`Promise.allSettled`) e oferecendo ação de tentar novamente.
- **Status real da API:** O indicador da barra superior reflete exclusivamente a saúde verificada das requisições (`Online · HH:mm`, `Parcial`, `API indisponível`) — nunca texto estático fabricado.
- **Alertas de segurança sempre visíveis:** Pausas de emergência, conflitos de publicação, veículos vendidos aguardando remoção (regra 24h Meta) e falhas de prontidão jamais podem ser ocultados pela estética.

## 3. Acessibilidade (WCAG AA obrigatório)

- **Contraste mínimo:** `>= 4.5:1` para texto normal, títulos auxiliares (`--af-accent-text`), links (`--af-link`), botões primários (`--af-primary-text` sobre `--af-primary`), badges e sidebar (`--af-sidebar-accent-text`) em todas as 11 paletas; `>= 3:1` para ícones funcionais, séries gráficas (`--af-chart-1..4`) e bordas de foco (`--af-focus`).
- **Separação visual de erro em temas quentes (`ruby-racing`):** erros e bloqueios sempre combinam superfície `--af-danger-bg`, borda `--af-danger-border`, texto `--af-danger-fg`, ícone semântico e rótulo explícito, distinguindo-se claramente de botões primários sólidos (`--af-primary`).
- **Navegação por teclado:** Todos os controles interativos alcançáveis por `Tab`, com `:focus-visible` nítido (`var(--af-focus)`). Nunca remover outlines indiscriminadamente.
- **Modais e drawers:** Uso obrigatório de `DrawerFocusGuard` (`role="dialog"`, `aria-modal="true"`, `Escape`, foco inicial e restauração de foco), com fundo `var(--af-surface)` e sobreposição `var(--af-overlay-bg)`.
- **Tabelas:** Sempre envolvidas em `DataTableWrap` (`role="region"`, `aria-label`, `tabIndex={0}`) com cabeçalhos `<th>` semânticos e `tabular-nums` em colunas numéricas.
- **Movimento reduzido e controles nativos:** Toda transição deve respeitar `@media (prefers-reduced-motion: reduce)`, e cada tema aplica `color-scheme: dark | light` coerente para selects, checkboxes e scrollbars nativos.

## 4. Permissões e preservação de fluxos

- `Saúde do sistema` permanece estritamente visível e acessível apenas para `role === 'admin'`.
- Em `Configurações → Equipe e contas`, vendedores podem consultar informações permitidas, enquanto ações de gestão (criar/desativar usuário, associar/editar/excluir/pausar perfil e editar capacidade) permanecem estritamente protegidas por `canManage`.
- Ações destrutivas ou sensíveis (exclusão de perfil, teste de restauração isolada, pausa/retomada de automação, reconciliação de publicação) preservam integralmente suas confirmações explícitas.
