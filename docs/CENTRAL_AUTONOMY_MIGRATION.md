# Runbook de Migração e Implantação — Centralização da Autonomia (Protocolo 3)

Este procedimento orienta a atualização segura da instalação principal no Windows (`C:\Users\castr\autoflow-vehicle-poster`) do modo legado (`central_managed = 0`) para a **orquestração central integral (Protocolo 3, Migration 41)** sem perda de dados, evidências ou interrupção indevida da automação.

> [!CAUTION]
> **Regras invioláveis durante toda a migração:**
>
> - **Nunca** edite `autonomy_policies.central_managed` diretamente por SQL.
> - **Nunca** apague o banco SQLite (`data/autoflow.db`), limpe `chrome.storage.local` das extensões ou remova evidências/uploads/cofre.
> - **Nunca** faça downgrade do código após aplicar a Migration 41 (o runner de migrations bloqueia versões desconhecidas por integridade de checksum).
> - **Nunca** reabra trabalhos com publicação incerta indiscriminadamente.

---

## Etapa 0 — Pré-requisitos e Auditoria Pré-Implantação

Antes de alterar a instalação principal:

1. **Conferir `main` e ordem de merge dos PRs:**
   - Garantir que todos os PRs da centralização estejam aprovados no CI e integrados na `main` na ordem correta:
     1. Regularização de formatação Prettier no repositório (`chore/format-repository-ci`).
     2. Orquestrador central, Migration 41, Protocolo 3 e guardas (`feat/central-orchestrator-protocol`).
     3. Extensão subordinada (Protocolo 3) e recuperação centralizada (`feat/central-autonomy-modes-and-executor`).
     4. Diagnóstico de perfis, recuperação individual Brave, painel `CentralAutonomyPanel` e Telegram `/fila` (`feat/central-panel-brave-telegram`).
     5. Regressão completa e documentação (`docs/central-autonomy-migration-rollout`).
     6. Consolidação final de confiabilidade e endurecimento (`fix/central-autonomy-final-hardening`): readiness fail-closed, revisão estrita, transações atômicas, recuperação idempotente de `/start`, reconciliação de comandos órfãos, evidências tardias/conflitantes, Protocolo 3 rigoroso, recuperação periódica segura do Brave e diagnóstico em 8 dimensões.
2. **Registrar a versão instalada atualmente** (commit atual em produção, ex.: `git rev-parse HEAD`, e versão do schema SQLite).
3. **Executar backup online verificável** pelo painel (`Saúde e prontidão` → `Criar backup` e `Verificar backup`) ou via script `scripts/backup.mjs`, confirmando a preservação de:
   - `data/autoflow.db` (SQLite)
   - `data/uploads/` (fotos e variantes)
   - `.env`, configurações e credenciais protegidas (cofre / DPAPI).
4. **Revalidar o estado atual do banco de produção (somente leitura):**
   - Conferir `autonomy_policies` (`central_managed`, `enabled`, `revision`).
   - Conferir `organization_settings` (`autopilot_enabled`, `auto_publish`, `auto_advance`).
   - Verificar ausência de trabalhos em `status = 'filling'` ou com `lease_expires_at` vigente.
5. **Ativar manutenção temporária das tarefas de host do Brave:**
   - Criar o marcador `%LOCALAPPDATA%\AutoFlow\brave-maintenance.flag` durante a janela de manutenção para evitar aberturas concorrentes enquanto recarrega as extensões.

---

## Etapa 1 — Tratamento dos Trabalhos Históricos #3 e #4 (Perfil `Mae`)

Na auditoria somente leitura realizada antes da implantação, os trabalhos históricos **#3** e **#4** (conta `#3 Mae`) apresentaram:

| Trabalho | Veículo                            | Status                  | `publish_attempt_at` | `published` | Diagnóstico                                                                                                                                                     |
| -------- | ---------------------------------- | ----------------------- | -------------------- | ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `#3`     | 2022 Volkswagen Nivus (`Pronto`)   | `awaiting_confirmation` | `NULL`               | `false`     | 15/15 campos + 8 fotos preenchidos (`reviewKind = 'manual_review'`), não avançou para a etapa 2                                                                 |
| `#4`     | 2022 Caoa Chery Tiggo 7 (`Pronto`) | `awaiting_confirmation` | `NULL`               | `false`     | 13/15 campos (`missing = ['Localização', 'Câmbio']`, `layoutDriftSuspected = true`, `reviewKind = 'fill_incomplete'`), causas-raiz corrigidas nos PRs #219–#221 |

**Como tratar com segurança (sem SQL direto):**

1. Nenhum dos dois possui registro de tentativa de publicação (`publish_attempt_at = NULL`, `publication_listing_ledger = []`).
2. Como ambos estão em `awaiting_confirmation`, eles mantêm o perfil `#3 (Mae)` bloqueado para novos despachos automáticos até decisão humana.
3. No painel **Publicações**, o operador deve revisar `#3` e `#4` (conferindo em "Seus classificados" no Facebook que não há rascunho/anúncio duplicado) e escolher a ação apropriada pela interface (reagendar/reabrir ou cancelar), **sem editar o banco manualmente**.

---

## Etapa 2 — Atualização do Servidor/Container e Migration 41 (Modo Legado Preservado)

1. Aguardar conclusão de qualquer trabalho `filling` ativo.
2. Atualizar o repositório na instalação principal (`git pull --ff-only origin main`) e reconstruir/reiniciar o container Docker (`docker compose up -d --build`).
3. Validar:
   - `GET http://127.0.0.1:3333/api/health/ready` retorna `200` com `status: "ready"`.
   - Schema SQLite atualizado automaticamente para **versão 41** com todos os checksums das migrations 1–40 preservados.
   - `central_managed` continua **`0`** — a automação legada **não** é interrompida por atualizar o servidor.

---

## Etapa 3 — Build e Atualização da Extensão MV3 (Protocolo 3) por Perfil

1. Gerar o pacote atualizado da extensão:
   ```powershell
   npm.cmd run build:extension
   ```
   (gera `dist\extension` e `dist\autoflow-extension-v0.14.0.zip`).
2. Recarregar a extensão em **cada perfil do Brave** (`brave://extensions`) **apenas quando não houver trabalho `filling` ativo** naquele perfil:
   - **Não** limpar storage nem desinstalar a extensão (preservar `pendingResults`, `instanceId` e pausas).
   - Abrir o popup e confirmar que o perfil está autenticado no AutoFlow.
3. Abrir o painel **Saúde e prontidão → Central de autonomia** e confirmar que os perfis conectados reportam **Protocolo 3** (`Compatibilidade Protocolo 3 reportada`).

---

## Etapa 4 — Cutover Controlado (Ativação Parada) e Homologação Progressiva

> [!IMPORTANT]
> O cutover administrativo (`central_managed = 1`) é **irreversível pelo contrato administrativo** e inicia com `enabled = 0` (globalmente parado). Só execute quando todos os perfis ativos desejados estiverem no Protocolo 3 e o backup estiver verificado.

1. **Pausar automação legada nas Configurações:**
   - Desativar `Piloto automático recorrente` (`autopilot_enabled = 0`) e `Publicação automática` (`auto_publish = 0`) pelo painel de Configurações.
   - Confirmar zero trabalhos em `filling` e zero leases ativos.
2. **Executar o cutover parado pela Central de Autonomia:**
   - Conferir que `activationReadiness.ready === true` (zero bloqueadores, incluindo ausência de `command_state_unavailable`, `active_work` e `compatible_extension_required`).
   - Confirmar no painel a linha `Política: enviada rev. X · recebida rev. X` para ao menos um perfil Protocolo 3 conectado.
   - Clicar em **Preparar controle central (inicialmente parado)** e confirmar (`confirm: "activate_managed_stopped"`).
   - Confirmar que a revisão avançou, `enforcement = managed_guard`, `enabled = false` e nenhuma execução foi disparada.
3. **Homologar modo `manual` (1 perfil saudável):**
   - Definir 1 perfil saudável para modo **Manual** e ligar **Autorização global**.
   - Confirmar que **nada** é despachado automaticamente enquanto o operador não clicar em **Disparar execução manual**.
   - Disparar 1 trabalho de teste pelo painel, confirmar que o servidor emitiu o comando (`POST /api/operations/autonomy/dispatch`), a extensão executou o preenchimento **sem clicar em Publicar** (`autoPublish = false`) e o histórico registrou a decisão.
4. **Homologar modo `supervised` (1 perfil):**
   - Alterar o perfil de homologação para **Supervisionado**.
   - Confirmar que o servidor seleciona e despacha o próximo trabalho pendente elegível automaticamente (sem `queue.jobs.find` na extensão), realiza o preenchimento completo e para antes da publicação final (`autoPublish = false`).
   - Testar **Pausar todos** e confirmar que novas execuções param imediatamente sem apagar fila ou evidências.
5. **Homologar modo `full` (1 perfil autorizado):**
   - Alterar o perfil de homologação para **Autônomo completo (full)** e ligar **Autorização global**.
   - Validar em operação controlada que:
     - O orquestrador despacha automaticamente respeitando prioridade, horário, capacidade e intervalo.
     - A extensão encaminha `commandUid`, `instanceId` e `policyRevision` em `publish-check` e `publish-started`.
     - O servidor revalida política, sessão, veículo não vendido, ausência de conflitos e duplicidade antes de autorizar o clique final.
     - O ledger (`publication_listing_ledger`) registra a publicação confirmada e o intervalo operacional do perfil entra em vigor.
6. **Validar resiliência e integrações:**
   - Testar desconexão/reconexão temporária da API sem trabalho ativo e confirmar retomada automática sem pausa permanente.
   - Validar Telegram Commander no grupo autorizado: `/autonomia`, `/status`, `/fila`, `/supervisao` e (se habilitado) teste de proposta + recusa de `/pausar_autonomia`.
   - Validar plano dos scripts Brave: `start-brave-session.ps1 -PlanOnly` e `start-brave-session.ps1 -PlanOnly -Recovery`.
   - Remover `%LOCALAPPDATA%\AutoFlow\brave-maintenance.flag`.
7. **Expandir gradualmente para os demais perfis** (`Daniel`, `Pai`, `Mae`) definindo o modo adequado (`full`, `supervised`, `manual` ou `disabled`) para cada um no painel.

---

## Etapa 5 — Procedimento de Contenção / Rollback Seguro

Em caso de comportamento inesperado durante ou após o cutover:

1. **Contenção imediata (< 5 segundos):**
   - Clicar em **Pausar todos** na Central de Autonomia (ou usar `/pausar_autonomia` + `/confirmar_pausa_central` no Telegram, se autorizado).
   - Opcionalmente acionar **Pausar localmente (emergência)** no popup da extensão do perfil afetado.
   - Opcionalmente recriar `%LOCALAPPDATA%\AutoFlow\brave-maintenance.flag`.
2. **Preservar evidências para diagnóstico:**
   - Consultar `GET /api/operations/autonomy/history` e o painel de **Decisões recentes / Recuperações**.
   - Exportar o diagnóstico local da extensão (`Exportar diagnóstico` no popup) se necessário.
   - Preservar logs do container (`docker logs autoflow-vehicle-poster`), banco SQLite, uploads e backup pré-migração.

- **Validação de integridade após incidentes / recuperação:**
  - Comandos `started` órfãos (após reinicialização abrupta, queda de comunicação ou expiração de reserva) são reconciliados automaticamente na inicialização do servidor, no health monitor e no scheduler — **nunca** liberando trabalhos com `publish_attempt_at`, conflito aberto ou veículo vendido.
  - Em falhas transitórias de persistência durante `/fill-result`, a transação SQLite realiza rollback completo; a fila durável `pendingResults` na extensão retém o resultado para reenvio automático assim que o banco voltar a responder.
  - Evidências tardias ou contraditórias de execuções anteriores não sobrescrevem conflitos abertos nem o ledger; resultados conflitantes entram em quarentena (`409`) até revisão humana em **Publicações**.
- **O que NÃO fazer:**
  - Não executar `DELETE`/`UPDATE` manual em `publication_jobs`, `autonomy_policies` ou `publication_listing_ledger`.
  - Não voltar o código para versão anterior ao schema 41 apontando para o mesmo banco migrado.
  - Somente restaurar backup completo em janela planejada se houver corrupção comprovada — sempre validando antes com o procedimento isolado (`docs/ISOLATED_BACKUP_RESTORE_DRILL.md`).

---

## Checklist Final de Aceite em Operação Real

- [ ] Servidor decide e distribui execuções via Protocolo 3 (`central_execution_commands`).
- [ ] Extensões não selecionam trabalhos de `GET /api/extension/queue` no modo central.
- [ ] Painel controla globalmente e individualmente todos os perfis (`disabled`, `manual`, `supervised`, `full`).
- [ ] Modo `full` conclui publicações autorizadas de ponta a ponta sem aprovação humana rotineira.
- [ ] Alterações de política, pausas e venda de veículo bloqueiam imediatamente antes de `publish-check`/`publish-started`.
- [ ] Falhas comprovadamente transitórias recuperam automaticamente com backoff + jitter; falhas não-transitórias/incertas ficam isoladas.
- [ ] Reinicializações do servidor e da extensão preservam comandos, leases e evidências sem duplicidade.
- [ ] Fila continua operando após indisponibilidades temporárias recuperáveis.
- [ ] Telegram Commander responde `/autonomia`, `/status`, `/fila`, `/supervisao` e `/pausar_autonomia` com escopo e auditoria.
- [ ] Todos os checks do GitHub Actions CI verdes.
- [ ] `managementReadiness` fail-closed (`command_state_unavailable`), confirmação estrita de revisão (`sent`/`received`/`applied`), transações atômicas, recuperação idempotente de `/start` e reconciliação de comandos órfãos verificados nos testes automatizados.
- [ ] Painel diferencia os 8 estados operacionais reais por perfil (conectada, autenticação confirmada, disponível, autorizado, elegível, em execução, bloqueado, em recuperação).
- [ ] Backup verificado e documentação de migração atualizada.
- [ ] Homologação em navegador real concluída pelo operador.
