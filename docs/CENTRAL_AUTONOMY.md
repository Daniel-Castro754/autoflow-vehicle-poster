# Central de Autonomia — Fase A

Base de configuração, **sem enforcement**. A migration 39 acrescenta três tabelas e
triggers de revisão de inventário; não migra escolhas locais, não modifica
autopilot, auto_advance, auto_publish, require_confirmation, pausas, trabalhos ou
sessões. A extensão antiga continua operando pelo contrato legado. Nunca trate
enabled ou desiredAutomaticConsumption como uma autorização de execução nesta fase.

## Contrato administrativo

- GET /api/operations/autonomy: revisão, autorização global desejada, modos
  individuais, configurações legadas e supervisão atual (até 250 perfis;
  truncated indica inventário incompleto).
- PATCH /api/operations/autonomy: somente administrador ativo da organização.
  Corpo limitado a 32 KiB, expectedRevision obrigatório, enabled opcional e
  profiles opcional (até 250 entradas com accountId e mode; sem duplicados).
  Pelo menos uma alteração deve ser solicitada. Exemplo ilustrativo:

```json
{ "expectedRevision": 0, "enabled": true, "profiles": [{ "accountId": 12, "mode": "supervised" }] }
```

Use a revisão real do GET; não presuma zero. Modos: disabled, manual,
supervised, full. Todos começam disabled; global começa false. Desabilitar
global preserva modos individuais. Configurar full não ativa autoPublish.
Conta inexistente, estrangeira ou plataforma incompatível rejeita o lote
inteiro. Associação Brave vazia não permite modo diferente de disabled.
Revisão divergente retorna 409. Lote sem alteração real mantém revisão e
não cria evento. Mudanças de identidade, criação e remoção de perfis também
avançam a revisão; alteração de responsável, pasta/nome Brave cadastrado,
organização ou plataforma invalida política daquele perfil. O histórico de
alterações explícitas da política pode portanto apresentar saltos de revisão.

- GET /api/operations/autonomy/audit: últimos 50 eventos de alteração explícita
  por organização, com ator, revisão, estado anterior/posterior e mudanças de
  modo. Não inclui corpo bruto, credenciais, URLs ou conteúdo de anúncios.
- GET /api/extension/autonomy-policy?accountId=12: somente conta acessível
  pela sessão autenticada; leitura do modo desejado daquele perfil e revisão.
  Não retorna outras contas, não aplica nenhuma configuração.

Todos os endpoints retornam Cache-Control: no-store. O contrato de política
retorna enforcement: staged_only e acknowledgedRevision: null. Estado
observado vem do supervisor existente, não comprova login Facebook nem
confirma aplicação da nova política.

## Fase B.1 — negociação em modo de preparação

A extensão atualizada envia metadados opcionais no heartbeat já existente
(POST /api/extension/presence): autonomySync com protocol:1, instanceId
(formato restrito), receivedRevision (inteiro ou null) e localPause. O
servidor retorna a política staged_only do perfil autorizado. A extensão
valida conta, revisão, modo e consistência; somente então pode informar
a revisão recebida no próximo heartbeat. O recibo não é uma autorização
e não modifica autoRun. Startup, alarmes e abertura do popup reutilizam a
presença existente; a sincronização também ocorre com consumo pausado.
Clientes antigos recebem a resposta anterior; metadados inválidos são
ignorados e não impedem a presença.

Motivos locais distintos: none, operator_pause, maintenance_pause,
authentication_required, facebook_not_ready, dispatch_failed,
result_conflict, legacy_unknown. A classificação tem escopo do perfil
selecionado; um bloqueio antigo sem motivo comprovado permanece ambíguo.
Nesta entrega, os flags legados continuam com o mesmo comportamento:
nenhuma pausa é removida pela política. Não é possível inferir o motivo de
uma pausa histórica a partir de um diagnóstico antigo.

O GET administrativo inclui synchronization por perfil: not_reported,
awaiting_revision ou received; receivedRevision, localPause, observedAt
e applied:false. O campo acknowledgedRevision (aplicação efetiva) permanece
null. Observações são limitadas a 1000 contas em memória por processo,
expiram após 5 minutos e não sobrevivem ao restart do servidor. O recibo
do cliente fica em memória do worker e é renegociado após restart.
O relatório representa o último sinal válido, não comprova exclusividade
da instância, autenticação Facebook ou aplicação da política. IDs de
instância não são expostos ao painel. Sem nova migration.

## Fase B.2.1 — barreira transacional no servidor

Migration 40 adiciona central_managed (default 0) em autonomy_policies.
O estado staged_only mantém o comportamento legado, inclusive os clientes
antigos. Uma futura ativação explícita do modo gerenciado incrementará a
revisão; o banco impede voltar silenciosamente ao modo legado. O botão
enabled continua sendo a autorização desejada e, no modo gerenciado,
desligá-lo bloqueia novas reservas sem remover as escolhas individuais.

Nesta entrega **não existe endpoint de ativação de central_managed**.
Não altere esse campo manualmente na instalação real. Os testes usam SQL
somente no banco temporário para simular o modo. O contrato managed_guard
é intermediário, ainda não compatível com a extensão B.1.

No modo gerenciado a reserva exige centralAuthorization com exatamente
protocol:2 e revision atual, e valida a política antes de preparar e
novamente dentro da transação de reserva existente. Exige perfil Facebook
associado, responsável ativo na mesma organização, status conectado,
sem pausa no servidor, modo supervised/full, trabalho pending, sem outros
trabalhos filling ou awaiting_confirmation no perfil. Revisão do cliente
é uma barreira contra comandos antigos, não autenticação ou comprovação
de sessão Facebook, exclusividade de instância ou confirmação de aplicação.
Continuam obrigatórias as demais validações da fila e autorização da conta.

Nesta subetapa, full também é limitado ao preenchimento supervisionado.
A fila e o payload da reserva retornam autoPublish:false, o modo legado
autonomousMode fica false, e publish-check/publish-started rejeitam
publicação automatizada em toda organização gerenciada. A pausa central
não apaga o trabalho, lease ou evidência, nem impede entrega de resultados.
A ação humana direta no Facebook não é controlada pelo servidor. Abertura
manual via extensão não tem protocolo distinto ainda e permanece bloqueada
no modo gerenciado sem autorização. Não há alteração no scheduler nesta entrega.

A próxima subetapa precisa implementar cliente protocolo 2, confirmação
de aplicação vinculada à instância/sessão, tratamento de pausas locais,
modo manual e ativação administrativa segura; nenhum deployment deve
ativar central_managed antes da integração e homologação. O teste de
autonomy-policy usa reserva real em servidor temporário, sem Facebook.

## Fase B.2.2 — cliente gerenciado supervisionado

O worker consulta a fila no startup/alarmes existentes, mesmo sem autoRun
local ativo quando o perfil não tem uma pausa local. Em modo gerenciado,
somente uma resposta atual e consistente com centralPolicy managed_guard,
conta selecionada, modo autorizado e autoPublish:false permite preparar
um novo trabalho. Exige identificação da instância e preserva todos os
bloqueios locais e evidências pendentes. Uma reserva envia
centralAuthorization:{protocol:2,revision}; o servidor exige a revisão
vigente e devolve centralReservation:{protocol:2,revision,mode:'supervised'}.
Sem esse retorno consistente, o cliente conserva a reserva para revisão
e não despacha o preenchimento. Um servidor staged rejeita protocolo 2.

Depois de observar o modo gerenciado, o marcador persistente
centralManagedSeen impede fallback automático ao legado na instalação
da extensão (inclusive após logout ou restart). Ausência de política,
falha de comunicação, resposta inválida ou revisão rejeitada interrompem
novas reservas; a reconexão exige nova consulta. O marcador não é uma
autorização em cache. O popup mantém pausa de emergência, não inicia
consumo gerenciado e não troca automaticamente de conta gerenciada.
Logout preserva estado operacional e evidências neste modo.

A mudança de conta em instalação gerenciada exige um futuro fluxo
administrativo de reassociação. Não limpe storage para contornar isso.
Pausas anteriores, inclusive operator_pause e legacy_unknown, não são
liberadas nesta entrega. O modo full ainda equivale a preenchimento
supervisionado; publicação automática e abertura manual gerenciada
continuam bloqueadas. Recibo de revisão continua informativo, não é
confirmação de aplicação vinculada a sessão. Sem nova migration.
Nenhuma ativação administrativa existe ainda. Não altere central_managed
em produção. Testes locais usam fila simulada e banco temporário.

## Fase B.2.3 — ativação administrativa em duas etapas

GET /api/operations/autonomy apresenta activationReadiness: ready,
blockers, activeWork, compatibleAccountIds. A extensão atualizada
declara protocol:2 no heartbeat quando a identificação local atende
ao formato exigido. Protocolo 1 permanece aceito, mas não é sinal de
compatibilidade gerenciada. A capacidade é autodeclarada, expira em
cinco minutos e exige recibo da revisão atual. Não comprova login,
identidade exclusiva, aplicação ou ausência de bloqueios locais.

POST /api/operations/autonomy/activate (admin ativo, máximo 2 KiB):
corpo exato {expectedRevision,confirm:"activate_managed_stopped"}.
A operação exige revisão vigente, piloto recorrente e auto_publish
legados desligados, nenhuma execução filling ou lease vigente na
organização, inventário limitado e ao menos um perfil Facebook associado
com recibo recente de protocolo 2. A mesma verificação é repetida em
BEGIN IMMEDIATE. Perfis offline ou legados não impedem por si só a
migração: ficam sujeitos à barreira de reserva do servidor.

O cutover grava central_managed=1 e enabled=0, preserva os modos
individuais, incrementa revisão e registra no audit o evento
management_activated (changes com kind, before e after). Não altera
pausas, trabalhos, leases, evidências nem settings legados. Não pode
voltar para o modo legado; repetir a ativação retorna 409. A autorização
posterior exige PATCH explícito com revisão atual. Desativar enabled
bloqueia novas reservas de toda a organização, não cancela trabalhos
já iniciados. O relatório não afirma que a extensão aplicou a política.

As fases anteriores descrevem o estado dos respectivos PRs: a rota de
ativação agora existe, mas a interface administrativa ainda não foi
construída. Não execute a ativação na instalação real antes da conclusão
da homologação integrada e backup. Não altere central_managed por SQL.
Todos os modos gerenciados capazes de consumir permanecem supervisionados;
não há publicação automática, remoção remota de pausa local, confirmação
de aplicação vinculada a sessão ou execução manual gerenciada nesta fase.
Sem nova migration. Testes em banco temporário e navegador simulado.

## Entrega agrupada B.5 / B.6–B.7 (diagnóstico) / C — aplicação e painel

O heartbeat pode enviar autonomyApplication:{instanceId,revision,running}
somente após uma consulta válida à fila gerenciada e atualização local
de autoRun. O worker mantém o relatório em memória por no máximo 60 s;
falha de comunicação, novo ciclo de recuperação, revisão diferente e
mudança de estado invalidam o relatório. Recibo de política não equivale
à aplicação. A pausa local nunca é liberada por esse mecanismo.

O servidor aceita o relatório junto a um recibo protocolo 2 da mesma
requisição e valida conta, organização, sessão autenticada ativa,
instância, revisão vigente, coerência com autoRun, política e pausa.
A leitura administrativa revalida a sessão e a política. A aplicação
reportada expira em 90 s e não sobrevive ao restart do servidor; ausência
de relatório nunca vira confirmação positiva. O último sinal válido não
comprova exclusividade da instância nem login Facebook. Relatórios
não são autorização operacional e não modificam a barreira de reserva.
application contém revision, running e reportedAt; acknowledgedRevision
é nulo quando a aplicação não foi confirmada. IDs de sessão e instância
não são retornados ao painel. O recibo de compatibilidade continua com
TTL de cinco minutos. Nenhuma nova migration.

A tela Saúde e autonomia inclui Central de autonomia para administrador:
pré-requisitos da migração, ativação parada com confirmação explícita,
seleção coletiva e individual, autorização supervisionada/desautorização,
autorização global e pausa global, estado desejado/recebido/reportado,
pausas e trabalhos em revisão. Consulta a cada 20 s e descarta resposta
antiga sobreposta por mutação. Cada alteração usa revisão esperada;
mudança concorrente exige nova consulta. A pausa global impede novas
reservas, não cancela trabalhos ativos. O painel não publica nem modifica
a configuração legada automaticamente. Não há implantação automática.

Ainda pendentes: liberação remota explícita e segura de pausas voluntárias,
reassociação de instalações, abertura manual gerenciada, confirmação
operacional em navegador real, integração com inicialização e Telegram.
A execução gerenciada continua supervisionada mesmo se o modo desejado
for full. A tela deve ser validada visualmente após build, além dos
testes de contrato e wiring. Não ativar a migração na instalação real
antes da homologação integrada e backup verificado.

## Pacote 2 — retomada voluntária e recuperação do host

A pausa voluntária nova (operator_pause) criada no modo legado contém
identificador de geração local. O botão gerenciado cria emergency_pause,
que não é elegível para retomada remota. Pausas históricas sem geração,
manutenção, autenticação, Marketplace indisponível, falha, conflito e
motivos ambíguos não são liberados pelo painel.

POST /api/operations/autonomy/resume recebe exatamente
{expectedRevision,confirm:"release_voluntary_pauses",profiles:[{accountId,pauseId}]}.
Exige admin ativo, gerenciamento e autorização global ligados, revisão
atual e, para cada perfil selecionado, oferta recente (90 s) da pausa
voluntária exata vinculada à conta, instância e sessão ativa. Perfil
precisa estar autorizado, associado, não pausado no servidor e sem
execução, revisão ou reserva vigente. Validação em transação; toda a
solicitação falha se qualquer alvo estiver inválido. A revisão avança
uma vez e o audit registra a solicitação (não a confirmação de entrega).

O comando fica em memória por até 180 s, vinculado ao administrador
solicitante, sua sessão, sessão/instância de destino e nova revisão.
Somente um heartbeat que confirme a nova revisão e a mesma geração
recebe o comando, uma única vez. Revisão alterada, revogação, mudança
da pausa ou bloqueio cancela a entrega. Reiniciar o servidor perde
comandos pendentes: não existe retry automático. Se o retorno se perder,
é necessário revisar e solicitar novamente. O painel mostra solicitação
pendente, não promete execução.

A extensão verifica a resposta da política, a oferta, geração, escopo,
validade, autenticação e evidências locais antes de gravar somente
releasedVoluntaryPause. Esse marcador persistente não apaga a pausa
original e não libera uma pausa posterior ou de outro tipo. Consumo
continua exigindo política atual da fila e reserva transacional. A pausa
de emergência tem revisão explícita local no popup e marcador distinto;
o servidor nunca escreve esse marcador. Não limpar storage para forçar
retomada. A aplicação continua apenas supervisionada.

A Central de autonomia permite selecionar perfis e solicitar retomada
das pausas voluntárias elegíveis, congelando os identificadores na
confirmação. Diagnóstico inclui orientação de supervisão; nenhuma ação
administrativa de retomada é executada automaticamente.

A inicialização Brave consulta snapshot SQLite somente leitura, com
política central e associação válidas, além do opt-in local existente.
Em modo gerenciado, não inicia perfis desautorizados, pausados ou com
trabalhos em execução/revisão. O modo legado mantém o plano de login
existente. O novo modo -Recovery exige gerenciamento central autorizado.
A tarefa opcional só tenta abrir Brave se nenhum processo Brave existir,
sem fechar ou reiniciar processos nem alterar login/pausas. Intervalo
de 5 minutos, cooldown persistente de 20 minutos entre tentativas, prazo
de agendamento de 365 dias, mesma sessão Windows interativa. Manutenção
local ou API indisponível impede tentativa. Fechar Brave voluntariamente
com a tarefa ativa pode causar reabertura: use brave-maintenance.flag
para manutenção. Não instala tarefa nem amplia a lista local de perfis.
A presença da extensão continua sendo o sinal de comunicação; o status
de recuperação fica em brave-recovery-status.json local, sem prova de
login ou janela individual. Não recupera perfil isolado com Brave aberto.
A validação do plano e sintaxe não prova recuperação real no Windows.
Sem migration; a nova consulta do host exige schema 40.

## Pacote 3 — Telegram e homologação

O comando /autonomia consulta apenas dados locais e exige o mesmo
receptor autorizado, destino, remetente e validações de mensagem do
Commander. /supervisao e resumo diário incluem estado global, revisão,
consumo desejado e aplicação reportada, sem DeepSeek ou dados de sessão.

A permissão específica pausar_autonomia_central é desativada por padrão
e selecionável por usuário no painel de Permissões e autorizações.
A mudança de grants exige confirmação novamente. /pausar_autonomia
cria proposta de pausa de todos os consumidores gerenciados; somente o
solicitante pode usar /confirmar_pausa_central CÓDIGO ou
/recusar_pausa_central CÓDIGO durante cinco minutos. O código é aleatório
e guardado por hash em memória limitada; restart perde a proposta.
Não é uma solicitação de trabalho e não usa job_id fictício. Revisão
da política, receptor, destino, permissão e administrador que concedeu
a permissão são revalidados antes da alteração transacional. A última
concessão deve pertencer a administrador ativo e constar no audit de
permissões (retido por 90 dias; depois, revise e reautorize). A confirmação
válida grava enabled=0, incrementa revisão e registra telegram_central_pause
no audit de autonomia com administrador concedente e ID do solicitante.
Nenhum trabalho, pausa local, anúncio ou regra de capacidade é alterado.
Não existe reativação, migração, liberação de pausa ou publicação pelo Telegram.
Não há proposta ou execução via texto livre, IA ou callback de consulta.

### Checklist de implantação e aceite real

- Antes de implantar, suíte completa, lint, typecheck, build e teste
  PowerShell em worktree limpo. Revise PR e confira merge na main.
- Na instalação principal, valide backup online e manifesto (incluindo
  SQLite, uploads e vault), espaço disponível, Git limpo e commit
  instalado. Registre a versão anterior. Não restaure automaticamente.
- Pare o piloto recorrente e autoPublish legados pelo painel, e aguarde
  trabalhos ativos; não exclua revisões ou evidências. Coloque recuperação
  do host em manutenção. Verifique cada instalação Brave e identifique
  extensões e conta associada antes de recarregar. Não limpe storage.
- Atualize código/containers em janela controlada. Verifique health ready,
  schema 40 e backup. A migração não ativa central_managed automaticamente.
  Gere o pacote da extensão e recarregue somente perfis sem trabalho ativo.
  Confira login e compatibilidade protocolo 2 de cada perfil; nenhum
  indicador de presença garante sessão Facebook.
- Abra Saúde e autonomia, confira pré-requisitos e faça o cutover parado
  somente após autorização do operador. Não há retorno para modo legado
  por botão. Primeiro confirme que nenhuma reserva nova ocorre; selecione
  um perfil saudável e autorize apenas o consumo supervisionado. Valide
  aplicação da revisão, preenchimento supervisionado, pausa global e
  preservação de trabalhos. Não clique publicar durante homologação.
- Valide desconexão/reconexão controlada sem trabalho ativo e recuperação
  do worker. Amplie gradualmente aos demais perfis após conferir associação
  e pausas. O opt-in local de startup permanece independente. Valide
  -PlanOnly -Recovery antes de optar pela nova tarefa; ela não recupera
  perfil individual com outro Brave aberto.
- Verifique /autonomia e /supervisao no grupo autorizado. Se desejado,
  conceda a permissão de pausa central explicitamente a um usuário, valide
  proposta, recusa e confirmação com fila parada ou ambiente controlado.
  Retome somente pelo painel. Confirme auditoria e ausência de novos jobs.
- Em caso de falha, mantenha autorização central desligada, preserve logs,
  leases, evidências e backup. Não faça downgrade de schema nem limpe storage.
  Revisão visual, navegador real e testes de recuperação/Telegram real
  continuam sendo etapas humanas. Nenhuma instalação, autorização ou
  publicação foi realizada por este PR.

## Fase Final — Orquestração Central Integral (Protocolo 3 e Migration 41)

Com a conclusão da centralização, o servidor passa a ser a **única fonte de decisão operacional** no modo central (`central_managed = 1`), enquanto a extensão atua como executor subordinado no navegador Brave — preservando a autonomia do sistema sem exigir aprovação humana rotineira por trabalho autorizado.

### 1. Persistência (Migration 41)

Migration aditiva `41` (`server/database/migrations.ts`, mantendo as migrations 1–40 inalteradas e com checksum preservado):

- `central_execution_commands`: persiste cada comando de execução com `command_uid`, `organization_id`, `social_account_id`, `publication_job_id`, `authorized_instance_id`, `authorized_session_id`, `authorized_user_id`, `policy_revision`, `autonomy_mode`, `auto_publish`, `trigger_source`, `reservation_token`, `delivery_state`, `ack_state`, `delivery_attempts`, `expires_at`, `execution_tab_id`, `execution_document` e `execution_document_id`. Três índices parciais únicos garantem no máximo **1 comando ativo** por trabalho, por perfil e por instância executora — inclusive sob concorrência de múltiplos processos de servidor e reinicializações.
- `central_orchestrator_decisions`: histórico persistido (retenção limitada por organização) das decisões e motivos do orquestrador central (`dispatched`, `manual_dispatched`, `command_acknowledged`, `command_rejected`, `execution_started`, `execution_completed`, `recovered_expired_command`, `command_revoked`, `recovered_transient`, `fenced_uncertain`, `fenced_conflict`, `reconciled_confirmed`, `blocked_*`).
- `central_executor_presence`: presença persistida por `(organization_id, social_account_id)` com protocolo, instância, sessão, revisão, aplicação reportada, pausa local e estado do Facebook.

### 2. Orquestrador Central Unificado e Protocolo Servidor–Executor v3

- O scheduler recorrente existente (`autonomous-scheduler.ts`, `autopilot-coordinator.ts`, `accounts.ts`, `autopilot-diagnostics.ts`, `pending-job-reassignment.ts`) foi unificado ao controle central sem criar um segundo agendador concorrente.
- Novos endpoints do Protocolo 3 (`server/routes/extension.ts`):
  - `POST /api/extension/commands/poll`: recebe presença, revisão, pausa local, quarentena e prontidão do Facebook; seleciona transacionalmente (`BEGIN IMMEDIATE`) o próximo trabalho elegível para aquele perfil (respeitando prioridade, agendamento, limite diário, intervalo operacional, veículo não vendido, ausência de conflito/publicação incerta/duplicidade) e entrega um único comando persistido (com reenvio idempotente quando ainda ativo para a mesma instância/sessão).
  - `POST /api/extension/commands/:commandUid/ack`: confirmação ou recusa idempotente (`accepted` / `rejected`), rejeitando instâncias estrangeiras, sessões revogadas, revisões obsoletas ou comandos expirados (`409`).
  - `POST /api/extension/commands/:commandUid/start`: valida o comando ativo, reserva transacionalmente o trabalho em `publication_jobs`, vincula aba e documento `/marketplace/create/vehicle` e devolve `centralReservation` (`protocol: 3`) + `automation.autoPublish`.
- Endpoints administrativos adicionais (`server/routes/autonomy-policy.ts`):
  - `POST /api/operations/autonomy/dispatch`: disparo explícito por administrador ativo para perfis em modo `manual` (`confirm: "dispatch_manual_execution"`).
  - `GET /api/operations/autonomy/history`: consulta decisões, comandos e recuperações recentes.
- Em `central_managed = 1`, qualquer cliente legado ou Protocolo 2 tentando auto-selecionar trabalhos em `/extension/jobs/:id/prepare` é rejeitado (`409`). Antes da ativação (`central_managed = 0`), a compatibilidade legada permanece preservada.

### 3. Diferenciação Efetiva dos Modos de Autonomia

- **`disabled`**: nenhuma nova execução.
- **`manual`**: nunca despacha automaticamente; executa apenas comandos emitidos explicitamente pelo operador em `/api/operations/autonomy/dispatch`, sempre com `autoPublish = false`.
- **`supervised`**: despacho automático pelo orquestrador central, preenchimento automatizado e `autoPublish = false` (`publish-check` e `publish-started` permanecem bloqueados).
- **`full`**: despacho automático + execução integral (`autoPublish = true`) sem confirmação humana rotineira por trabalho. Antes de cada publicação externa crítica (`publish-check` e `publish-started`), `centralPublishGuard` revalida ao vivo organização, perfil, instância, sessão ativa, comando iniciado, token de reserva, aba/documento/`documentId`, revisão vigente da política, `enabled = 1`, `mode = 'full'`, veículo não vendido, ausência de conflito aberto e ausência de duplicidade ativa. Qualquer alteração concorrente bloqueia imediatamente antes do clique final.

### 4. Executor Subordinado na Extensão (`extension/background.js`, `extension/popup.js`)

- Em modo central (`centralManagedSeen = true`), `consumeQueue()` delega exclusivamente para `consumeManagedCommand()` (Protocolo 3), nunca seleciona trabalhos em `GET /api/extension/queue` (`queue.jobs.find`) e bloqueia auto-disparo local no popup.
- Encaminha `commandUid`, `instanceId` e `policyRevision` em `AUTOFLOW_PUBLISH_CHECK` e `AUTOFLOW_PUBLISH_STARTED`.
- Preserva integralmente presença, autenticação, preenchimento, upload de fotos, fila durável `pendingResults`, quarentena de conflitos e pausa local de emergência com revisão separada.

### 5. Recuperação Centralizada e Reconciliação (`publication-policy.ts`, `health-monitor.ts`)

- Classificação explícita distingue falhas comprovadamente transitórias (`api_temporarily_unavailable`, `browser_closed`, `extension_offline`, `form_unavailable`, `marketplace_form_timeout`, `marketplace_navigation_timeout`, `proven_transient_failure`) de falhas que exigem intervenção (`credential_revoked`, `facebook_auth_required`, `facebook_checkpoint_required`, `operator_pause`, `maintenance_pause`, `emergency_pause`, `selector_layout_drift`, `photo_identity_unverified`, `publish_outcome_unknown`, `result_conflict`, `vehicle_data_invalid`).
- Somente falhas comprovadamente transitórias recebem retentativa automática com backoff exponencial + jitter e respeito a `max_retries`.
- Trabalhos travados com publicação incerta (`publish_attempt_at`), conflito aberto ou veículo vendido nunca voltam à fila por expiração de timeout; confirmações tardias confiáveis reconciliam o ledger automaticamente (`reconciled_confirmed`).

### 6. Painel, Perfis Brave e Telegram Commander

- `CentralAutonomyPanel.tsx` controla autorização global, modos individuais e em lote (`disabled`, `manual`, `supervised`, `full`), disparo manual, retomada voluntária e exibe separadamente **Estado desejado** e **Estado efetivo**, protocolo 3, fila/capacidade, próximo horário, última falha, decisões e recuperações.
- `scripts/brave-startup-policy.ps1` e `scripts/start-brave-session.ps1` protegem comandos ativos em `central_execution_commands`, preservam `legacyRecovery` (PR #223) e adicionam recuperação individual segura opcional para perfil comprovadamente offline (`-TargetProfileId` + `-AllowIndividualProfileLaunch`) sem encerrar processos Brave.
- Telegram Commander inclui `/autonomia` (com modos reais e protocolo 3), `/status` enriquecido, novo comando somente leitura `/fila`, mantendo `/pausar_autonomia`, confirmação em duas etapas, auditoria e não-dependência do Telegram.

### 7. Consolidação Final de Confiabilidade (Hardening)

Endurecimentos aplicados antes da homologação em produção:

- **Segurança da migração (`managementReadiness`)**: falha na consulta a `central_execution_commands` nunca é convertida silenciosamente em `activeCommands = 0`; bloqueia a ativação (`ready = false`, `commandStateUnavailable = true`, bloqueador `command_state_unavailable`) no painel e em `POST /api/operations/autonomy/activate`.
- **Confirmação estrita da revisão de política (`pollExecutionCommand`)**: revisões ausentes (`null`) ou inválidas não são substituídas pela revisão vigente. Revisões inválidas ou superiores à revisão vigente retornam `400 invalid_revision`; revisões ausentes/obsoletas retornam `decision: 'awaiting_policy_confirmation'` sem emitir novos comandos até confirmação real. O contrato diferencia explicitamente política **enviada** (`sentRevision`), **recebida** (`receivedRevision`) e **efetivamente aplicada** (`appliedRevision`).
- **Consistência transacional (`completeExecutionCommand`, `bindCommandDocument`, `/fill-result`, `/recover`)**: falhas reais de persistência não são mais silenciadas por `catch {}`. Todas as transições de estado em `/bind-document`, `/publish-not-clicked`, `/fill-result` (todos os fluxos de erro, retry, publicação incerta, publicação confirmada e confirmação pendente) e `POST /api/publications/:id/recover` executam atomicamente em `BEGIN IMMEDIATE ... COMMIT` com rollback completo em erro, impedindo divergência entre `publication_jobs` e `central_execution_commands` e evitando bloqueio permanente de perfis.
- **Recuperação idempotente após perda da resposta de `/start`**:
  - A extensão persiste `pendingCommandStart` antes de chamar `POST /api/extension/commands/:uid/start` e preserva a aba e o checkpoint em falhas de rede/5xx.
  - Em reinicialização do service worker (com ou sem `pendingCommandStart`), a extensão reporta `openMarketplaceTabIds` em `/commands/poll`; se a aba original ainda estiver aberta sem documento vinculado e sem tentativa de publicação, o servidor responde `execution_recovery_required` com `recoveryCommand` e `POST /commands/:uid/start` reconcilia de forma idempotente (`recovered: true`) preservando `leaseToken`, `commandUid`, `tabId` e `attempt_count`. Se a aba original estiver comprovadamente fechada antes de vincular documento e sem evidência de publicação, o servidor reconcilia o comando com backoff e respeito a `max_retries`.
- **Reconciliação automática de comandos órfãos (`reconcileOrphanExecutionCommandsInTx`)**: executada na inicialização do servidor, no scheduler autônomo, no health monitor e antes de cada despacho em `pollExecutionCommand` / `issueManualExecutionCommand`. Reconcilia comandos `started` cujo trabalho já mudou de estado, divergiu de `lease_token` ou expirou de reserva — mantendo **sempre** isolados (`awaiting_confirmation`, `paused = 1`) trabalhos com publicação incerta, conflito aberto ou veículo vendido.
- **Reconciliação rigorosa de resultados tardios e conflitantes (`/fill-result`)**: confirmação tardia exige `published === true`, ausência de erro e ausência de conflito aberto (`openResultConflict`); replay de execução não publicada que informe `publishAttempted: true` gera `409 result_conflict`; `publish_result_unknown` grava `publishNotClicked: false`; evidências anteriores e históricas nunca são sobrescritas.
- **Validação integral do Protocolo 3 (`autonomy-guard.ts`, `extension.ts`, `central-orchestrator.ts`)**: organização, perfil, instância, sessão ativa, comando, trabalho, token de reserva, aba, documento, `documentId`, revisão da política e validade são obrigatórios e verificados de forma consistente em `poll`, `ack`, `start`, `bind-document`, `heartbeat`, `publish-check`, `publish-started`, `publish-not-clicked` e `fill-result`.
- **Diagnóstico operacional em 8 dimensões reais (`autonomy-policy.ts`, `CentralAutonomyPanel.tsx`)**: distingue por evidência `Extensão conectada`, `Autenticação confirmada`, `Perfil disponível`, `Perfil autorizado`, `Perfil elegível para execução`, `Perfil em execução`, `Perfil bloqueado` e `Perfil em recuperação` (com `operationalState` e `policySync`).
- **Recuperação periódica segura de perfis individuais do Brave**: opt-in explícito `"individualProfileRecovery": true` em `brave-startup.json` integrado a `start-brave-session.ps1 -Recovery` e `install-brave-recovery-task.ps1`. Nunca interpreta ausência de heartbeat isoladamente como janela fechada (inspeciona `Local State` `last_active_profiles` e linhas de comando em modo somente leitura, bloqueando como `profile_window_possibly_open`), respeita `central_executor_presence` (`auth_or_security_required`, `local_paused`), pausas, trabalhos ativos, comandos ativos, manutenção e cooldown sem encerrar processos.

### 8. Guia de Migração e Testes

- Para o roteiro completo de implantação em etapas, tratamento dos trabalhos históricos 3 e 4 e contenção segura, consulte [`docs/CENTRAL_AUTONOMY_MIGRATION.md`](./CENTRAL_AUTONOMY_MIGRATION.md).
- Suíte de verificação: `npm run test:central-orchestrator`, `npm run test:autonomy-policy`, `npm run test:extension-consumer`, `npm run test:extension-resilience`, `npm run test:presence`, `npm run test:publish-safety`, `npm run test:queue`, `npm run test:autonomous`, `npm run test:brave-profiles`, `npm run test:telegram-commander`, `npm run typecheck`, `npm run lint`, `npm run build`, `npm run build:extension`, `npm test`, `npm run format:check` e `powershell -NoProfile -ExecutionPolicy Bypass -File .\tests\brave-startup.ps1`.

Migration aditiva com checksum (versão 41): faça backup verificável antes de atualizar o banco real. Não faça downgrade do código com banco migrado nem limpe storage das extensões.
