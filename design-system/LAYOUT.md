# Layout e Arquitetura de Navegação — AutoFlow Design System 1.1

> Todos os elementos do shell global (`.brand-mark`, `.sidebar .count`, tooltips recolhidos, `.af-account-avatar`, `.af-cmd-dialog`) consomem tokens semânticos (`--af-sidebar-*`, `--af-tooltip-*`, `--af-accent-*`, `--af-menu-bg`), preservam `:focus-visible` acessível e diferenciam claramente estado ativo, hover e foco por teclado em todas as 11 paletas.

## 1. Grade do App Shell

```text
┌───────────────────┬─────────────────────────────────────────────────────────┐
│ Sidebar           │ Header global (52 px, sticky)                           │
│ 212 px aberta     │ Breadcrumb | Atalho ⌘K | Status API | Tema | Sino | Conta│
│  64 px recolhida  ├─────────────────────────────────────────────────────────┤
│                   │ Área de conteúdo (.content, max-width: 1536 px)         │
│ PRINCIPAL         │ Padding desktop: 20–24 px (mobile: 12–16 px)            │
│ AUTOMAÇÃO         │ Ritmo vertical: 12 px / 16 px / 24 px                   │
│ GESTÃO            │                                                         │
│                   │                                                         │
│ Conta / Sessão    │                                                         │
└───────────────────┴─────────────────────────────────────────────────────────┘
```

### Dimensões normativas

| Elemento               | Especificação                           | Token                                  |
| ---------------------- | --------------------------------------- | -------------------------------------- |
| Menu lateral aberto    | `200–220 px` (padrão `212 px`)          | `--af-sidebar-w`                       |
| Menu lateral recolhido | `64 px` com tooltips no hover/foco      | `--af-sidebar-collapsed-w`             |
| Cabeçalho global       | `48–56 px` (padrão `52 px`)             | `--af-topbar-h`                        |
| Botões desktop         | `32–36 px` (padrão `34 px`, sm `32 px`) | `--af-control-h` / `--af-control-h-sm` |
| Linhas de tabela       | `40–48 px` (padrão `44 px`)             | `--af-table-row-h`                     |
| Largura útil máxima    | `1536 px` centralizada                  | `--af-content-max-w`                   |
| Espaçamentos           | `4, 8, 12, 16, 24, 32 px`               | `--af-space-1..8`                      |

## 2. Nova hierarquia de navegação (8 destinos)

### PRINCIPAL

1. **Visão geral** — Resumo executivo, prioridades acionáveis e estoque recente.
2. **Veículos** — Gestão de estoque, filtros server-paginated, edição, fotos e importações.
3. **Publicações** — Acompanhamento de perfis, fila/histórico, validade de anúncios e **aba integrada `Campanhas` (Central de Campanhas)**.
4. **Grupos** — Inteligência, monitoramento de membros, cobertura por perfil e curadoria de grupos do Marketplace.

### AUTOMAÇÃO

5. **Central de automação** — Leitura de anúncios, geração/revisão de descrições, auditoria e piloto de IA (anteriormente _Central de IA_).
6. **Saúde do sistema** _(somente Administrador)_ — Controle central de autonomia (protocolo 3), prontidão, backups verificados e assistente guiado (anteriormente _Saúde e autonomia_).

### GESTÃO

7. **Relatórios** — Desempenho de publicações, estoque por vendedor/perfil e diagnóstico de ocorrências.
8. **Configurações** — Dados da empresa, Marketplace, IA, notificações, aparência, segurança e **área integrada `Equipe e contas`**.

## 3. Compatibilidade de aliases internos

A navegação mantém resolução retrocompatível de todas as rotas internas e destinos retornados pelo backend:

| Destino legado         | Destino canônico       | Subvisão ativada                |
| ---------------------- | ---------------------- | ------------------------------- |
| `Central de Campanhas` | `Publicações`          | Aba `campaigns` (`Campanhas`)   |
| `Central de Grupos`    | `Grupos`               | —                               |
| `Central de IA`        | `Central de automação` | —                               |
| `Saúde e autonomia`    | `Saúde do sistema`     | — _(mantém restrição `admin`)_  |
| `Equipe e contas`      | `Configurações`        | Área `team` (`Equipe e contas`) |

## 4. Breakpoints responsivos

- **`> 1200 px` (Desktop padrão):** Sidebar `212 px` (recolhível para `64 px`), grades KPI de até 6 colunas, tabelas completas.
- **`901–1200 px` (Notebook/Tablet largo):** Grades KPI ajustam para 3 colunas, toolbars quebram de forma limpa sem corte horizontal.
- **`<= 900 px` (Tablet/Mobile):** Sidebar vira drawer modal acessível (`role="dialog"`, `Escape`, trap de foco), topbar exibe botão de menu, grades KPI passam para 2 colunas.
- **`<= 700 px` / `<= 480 px` (Mobile estreito):** Controles empilham com alvo tátil mínimo seguro, breadcrumb oculta prefixos secundários, tabelas preservam rolagem horizontal acessível via `DataTableWrap`.
